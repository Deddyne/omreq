// Separate serial probe. No instrumentation runs inside the throughput loop.
import assert from 'node:assert/strict';
import { createClient, getRuntimeInfo } from '../../packages/omreq/dist/index.mjs';
import { loadNative } from '../../packages/omreq/dist/native.js';
import { controlHeaders, output, startServer } from './local.mjs';
import { distribution, verifyRun } from './metrics.mjs';

const samples = Number(process.env.PHASE_SAMPLES ?? 500);
if (!Number.isSafeInteger(samples) || samples < 10 || samples > 100000)
  throw Error('PHASE_SAMPLES must be 10–100000');
const proto = loadNative().NativeClient.prototype;
const original = proto.request;
const now = () => performance.now() * 1000;
let current;
const server = await startServer();
try {
  proto.request = function (...args) {
    const marks = current;
    if (!marks) return original.apply(this, args);
    marks.entry = now();
    const operation = original.apply(this, args);
    marks.submitted = now();
    void operation.then(
      () => {
        marks.ready = now();
      },
      () => {},
    );
    return operation;
  };
  const rows = [];
  for (const protocol of ['h1', 'h2'])
    for (const mode of ['default', 'equal']) {
      const h2 = protocol === 'h2';
      const c = createClient({
        ...(h2 ? { ca: server.info.ca } : {}),
        ...(mode === 'equal'
          ? {
              headersMode: 'replace',
              headers: Object.entries(controlHeaders(h2)).filter(([k]) => k !== 'connection'),
            }
          : {}),
      });
      try {
        for (const size of [2, 4096, 131072]) {
          const url =
            (h2 ? server.info.tls : server.info.plain) +
            (size === 2 ? '/small' : `/binary?len=${size}`);
          for (let i = 0; i < 50; i++) await (await c.get(url)).bytes();
          await server.stats();
          const values = { prepare: [], submit: [], wait: [], response: [], read: [], total: [] };
          for (let i = 0; i < samples; i++) {
            const times = {};
            current = times;
            const t0 = now();
            const r = await c.get(url);
            const t1 = now();
            const bytes = await r.bytes();
            const t2 = now();
            current = undefined;
            assert.equal(bytes.byteLength, size);
            assert.equal(r.status, 200);
            assert(
              times.entry >= t0 &&
                times.submitted >= times.entry &&
                times.ready >= times.submitted &&
                t1 >= times.ready,
            );
            values.prepare.push(times.entry - t0);
            values.submit.push(times.submitted - times.entry);
            values.wait.push(times.ready - times.submitted);
            values.response.push(t1 - times.ready);
            values.read.push(t2 - t1);
            values.total.push(t2 - t0);
          }
          verifyRun(await server.stats(), protocol, mode, samples);
          rows.push({
            protocol,
            mode,
            size,
            us: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, distribution(v)])),
          });
        }
      } finally {
        await c.close();
      }
    }
  output({
    recordedAt: new Date().toISOString(),
    runtime: getRuntimeInfo(),
    platform: process.platform,
    arch: process.arch,
    samples,
    rows,
  });
} finally {
  proto.request = original;
  await server.close();
}
