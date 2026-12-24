// Offline after building omreq. Only a disposable loopback origin is contacted.
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { launchReferenceChrome } from '../../fixtures/chrome.mjs';
import { fixture } from '../../fixtures/server.mjs';
import { createClient, getRuntimeInfo } from '../../packages/omreq/dist/index.mjs';
import { createPageFetch } from './page-fetch.mjs';
import { exercise, meetsExpectation, redirectCases } from './redirect-cases.mjs';

const cases = redirectCases();
const captures = {};
const id = randomUUID();
const result = Promise.withResolvers();
const connections = new WeakMap();
let nextConnection = 0;
async function serve(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1/');
  if (url.pathname === `/${id}/page`) {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
    res.end(`<!doctype html><title>Local redirect tests</title>
      <script type="module">
      ${exercise.toString()}
      const report=await exercise(${JSON.stringify(cases)},location.origin+'/${id}/chrome',fetch);
      await fetch('/${id}/report',{method:'POST',body:JSON.stringify(report)});
      </script>`);
    return;
  }
  const parts = [];
  for await (const chunk of req) parts.push(chunk);
  const body = Buffer.concat(parts);
  if (url.pathname === `/${id}/report` && req.method === 'POST') {
    try {
      result.resolve(JSON.parse(body.toString()));
    } catch (e) {
      result.reject(e);
    }
    res.end('OK');
    return;
  }
  const [, prefix, engine, index, step] = url.pathname.split('/');
  const c = cases[index];
  if (
    prefix !== id ||
    !['direct', 'adapter', 'chrome'].includes(engine) ||
    !c ||
    !/^\d+$/.test(step)
  ) {
    res.writeHead(404);
    res.end();
    return;
  }
  const fields = {};
  for (const name of ['content-type', 'content-encoding', 'content-language', 'content-location'])
    if (req.headers[name]) fields[name] = req.headers[name];
  const connection = req.stream?.session ?? req.socket;
  if (!connections.has(connection)) connections.set(connection, ++nextConnection);
  const entry = {
    method: req.method,
    body: body.toString('hex'),
    fields,
    origin: req.headers.origin === base ? 'page' : req.headers.origin ? 'other' : 'none',
    referer: req.headers.referer === pageURL ? 'page' : req.headers.referer ? 'other' : 'none',
    connection: connections.get(connection),
    protocol: req.httpVersion,
  };
  captures[engine] ??= [];
  captures[engine][index] ??= [];
  captures[engine][index].push(entry);
  res.setHeader('cache-control', 'no-store');
  if (c.group === 'empty' || Number(step) < c.count) {
    const location =
      c.group === 'empty' ? '' : (c.location ?? `/${id}/${engine}/${index}/${Number(step) + 1}`);
    res.writeHead(c.status, { 'content-length': 0, location });
    res.end();
  } else {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 2 });
    res.end('ok');
  }
}
const server = await fixture({
  tls: true,
  http2Only: true,
  route(req, res) {
    void serve(req, res).catch((error) => {
      result.reject(error);
      res.destroy();
    });
    return true;
  },
});
const { url: base, ca } = server;
const spki = createHash('sha256')
  .update(new X509Certificate(ca).publicKey.export({ format: 'der', type: 'spki' }))
  .digest('base64');
const pageURL = `${base}/${id}/page`;
const direct = createClient({ ca });
const adapter = createPageFetch({ pageURL, ca });
let browser;
let timer;

function view(item, context) {
  // Report exact errors, but compare a policy rejection with a Fetch TypeError.
  const { outcome, requests } = item;
  const error = outcome.error;
  return {
    outcome: [
      'TypeError',
      'ERR_REDIRECT_URL',
      'ERR_REDIRECT_LIMIT',
      'ERR_REDIRECT_DISALLOWED',
    ].includes(error)
      ? 'rejected'
      : outcome,
    requests: requests.map(({ method, body, fields, origin, referer }) =>
      context ? { method, body, fields, origin, referer } : { method, body, fields },
    ),
  };
}

try {
  browser = await launchReferenceChrome({ headless: false, spki });
  timer = setTimeout(() => result.reject(Error('Local redirect run timed out')), 60000);
  void result.promise.catch(() => {});
  await browser.navigate(pageURL);
  const outcomes = { chrome: await result.promise };
  clearTimeout(timer);
  outcomes.direct = await exercise(cases, `${base}/${id}/direct`, direct.request.bind(direct));
  outcomes.adapter = await exercise(cases, `${base}/${id}/adapter`, adapter.fetch);
  const rows = cases.map((scenario, index) => {
    const row = { scenario };
    for (const engine of ['chrome', 'direct', 'adapter']) {
      const requests = captures[engine]?.[index] ?? [];
      const outcome = outcomes[engine][index];
      if (!outcome || !requests.length)
        throw Error(`Incomplete ${engine} sample ${index} ${JSON.stringify(outcome)}`);
      if (requests.some((r) => !['2', '2.0'].includes(r.protocol))) throw Error('Expected HTTP/2');
      row[engine] = { outcome, requests };
    }
    row.directMatch = isDeepStrictEqual(view(row.chrome, false), view(row.direct, false));
    row.adapterMatch = isDeepStrictEqual(view(row.chrome, true), view(row.adapter, true));
    row.chromeMeetsWpt = meetsExpectation(scenario, row.chrome);
    row.adapterMeetsWpt = meetsExpectation(scenario, row.adapter);
    return row;
  });
  const counts = {};
  for (const row of rows) {
    counts[row.scenario.group] ??= {
      total: 0,
      direct: 0,
      adapter: 0,
      chromeVsWpt: 0,
      adapterVsWpt: 0,
    };
    const group = counts[row.scenario.group];
    group.total++;
    group.direct += Number(row.directMatch);
    group.adapter += Number(row.adapterMatch);
    group.chromeVsWpt += Number(row.chromeMeetsWpt);
    group.adapterVsWpt += Number(row.adapterMeetsWpt);
  }
  const { runtime, runtimeVersion, packageVersion, platform, arch, native } = getRuntimeInfo();
  const metadata = {
    wptRevision: '9d0d0984abf180c02278efbafcf68a5be0b24a98',
    runtime,
    runtimeVersion,
    packageVersion,
    platform,
    arch,
    bridgeAbi: native?.bridgeAbi,
    chrome: browser.version.product,
    browser: browser.identity,
    at: new Date().toISOString(),
  };
  const file = `artifacts/experiments/redirects-${runtime}.json`;
  await mkdir('artifacts/experiments', { recursive: true });
  await writeFile(file, `${JSON.stringify({ metadata, counts, rows }, null, 2)}\n`);
  console.table(counts);
  console.log(metadata, file);
  // The low-level API has a different redirect cap and exposes manual 3xx.
  // All other differences, missing submissions and failed references fail the lab.
  if (
    rows.some(
      (row) =>
        !row.adapterMatch ||
        (!row.directMatch &&
          row.scenario.group !== 'count' &&
          row.scenario.redirect !== 'manual') ||
        (!row.chromeMeetsWpt && row.scenario.group !== 'empty'),
    )
  )
    process.exitCode = 1;
} finally {
  clearTimeout(timer);
  await Promise.allSettled([direct.close(), adapter.close(), browser?.close()]);
  await server.close();
}
