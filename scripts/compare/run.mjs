// Warm, sequential samples on an isolated local origin. See README.md.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { createClient, getRuntimeInfo } from '../../packages/omreq/dist/index.mjs';
import { controlHeaders, dependency, output, withTrustedServer } from './local.mjs';
import { distribution, verifyRun } from './metrics.mjs';

const quick = process.argv.includes('--quick');
function number(name, fallback, max) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0 || value > max)
    throw Error(`Expected ${name} between 1 and ${max}`);
  return value;
}
const concurrency = number('CONCURRENCY', 20, 256);
const rounds = number('SAMPLES', quick ? 2 : 5, 100);
const durationMs = number('DURATION_MS', quick ? 100 : 1200, 60000);
const warmMs = number('WARM_MS', quick ? 50 : 300, 30000);
const packages = {};
for (const [name, dir] of [
  ['lkrequest-js', process.env.LKREQUEST_JS_PATH],
  ['wreq-js', process.env.WREQ_JS_PATH],
]) {
  if (dir) packages[name] = dependency(name, dir);
}
const names = ['omreq', ...Object.keys(packages)];
const versions = {
  omreq: JSON.parse(
    readFileSync(new URL('../../packages/omreq/package.json', import.meta.url), 'utf8'),
  ).version,
};
for (const [k, v] of Object.entries(packages)) versions[k] = v.version;
const report = {
  recordedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  os: os.release(),
  cpu: os.cpus()[0].model,
  versions,
  concurrency,
  rounds,
  durationMs,
  warmMs,
  rows: [],
};
await withTrustedServer(async (server) => {
  const { info } = server;

  async function open(name, h2, equal) {
    const headers = controlHeaders(h2),
      ca = h2 ? info.ca : undefined;
    if (name === 'omreq') {
      const client = createClient({
        ...(ca ? { ca } : {}),
        ...(equal
          ? {
              headersMode: 'replace',
              headers: Object.entries(headers).filter(([k]) => k !== 'connection'),
            }
          : {}),
      });
      return { fetch: (url) => client.get(url), close: () => client.close() };
    }
    const api = await import(packages[name].url);
    if (name === 'lkrequest-js') {
      const owner = new api.Client({
        preset: 'chrome_159',
        ...(equal ? { defaultHeaders: headers } : {}),
        ...(ca ? { tls: { ca } } : {}),
      });
      const s = owner.session();
      return { fetch: (url) => s.request(url), close: () => s.close() };
    }
    const s = await api.createSession({
      ...(ca ? { trustStore: 'defaultPaths' } : {}),
      ...(equal ? { disableDefaultHeaders: true, defaultHeaders: headers } : {}),
    });
    return {
      fetch: (url) => s.fetch(url, equal ? { disableDefaultHeaders: true } : undefined),
      close: () => s.close(),
    };
  }

  async function sample(group, ms) {
    const latency = [];
    const { client, url, size, name } = group;
    const rssMiB = () => process.memoryUsage().rss / 1048576;
    let peak = rssMiB();
    const interval = setInterval(() => {
      peak = Math.max(peak, rssMiB());
    }, 100);
    const start = performance.now();
    try {
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          do {
            const t = performance.now();
            const response = await client.fetch(url);
            const body =
              name === 'wreq-js'
                ? new Uint8Array(await response.arrayBuffer())
                : await response.bytes();
            if (
              response.status !== 200 ||
              body.byteLength !== size ||
              body[0] !== (size === 2 ? 79 : 98) ||
              body[size - 1] !== (size === 2 ? 75 : 98)
            )
              throw Error(`Incorrect ${name} response`);
            latency.push(performance.now() - t);
          } while (performance.now() - start < ms);
        }),
      );
    } finally {
      clearInterval(interval);
    }
    const elapsed = performance.now() - start;
    const counts = await server.stats();
    verifyRun(counts, group.protocol, group.mode, latency.length);
    return {
      requests: latency.length,
      rps: Math.round((latency.length * 1000) / elapsed),
      latencyMs: distribution(latency),
      rssMiB: Number(Math.max(peak, rssMiB()).toFixed(1)),
      headerNames: counts.headerNames,
    };
  }

  for (const protocol of ['h1', 'h2'])
    for (const mode of ['default', 'equal']) {
      const h2 = protocol === 'h2';
      const clients = [];
      try {
        for (const name of names)
          clients.push({ name, client: await open(name, h2, mode === 'equal') });
        for (const size of [2, 4096]) {
          const url = (h2 ? info.tls : info.plain) + (size === 2 ? '/small' : '/binary?len=4096');
          const groups = clients.map(({ name, client }) => ({
            protocol,
            mode,
            size,
            url,
            name,
            client,
            runs: [],
          }));
          for (const g of groups) await sample(g, warmMs);
          for (let i = 0; i < rounds; i++)
            for (let j = 0; j < groups.length; j++) {
              // Rotate the order to spread thermal and scheduler effects.
              const group = groups[(i + j) % groups.length];
              group.runs.push(await sample(group, durationMs));
            }
          for (const { name, runs } of groups) {
            assert.equal(runs.length, rounds);
            const row = {
              protocol,
              mode,
              size,
              name,
              rps: distribution(runs.map((r) => r.rps)),
              perRunP95Ms: distribution(runs.map((r) => r.latencyMs.p95)),
              processRssMiB: distribution(runs.map((r) => r.rssMiB)),
              runs,
            };
            report.rows.push(row);
            console.error(protocol, mode, size, name, row.rps.median, 'req/s');
          }
        }
      } finally {
        await Promise.all(clients.map((c) => c.client.close()));
      }
    }
  report.runtime = getRuntimeInfo();
  output(report);
});
