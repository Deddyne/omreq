import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { fixture } from '../fixtures/server.mjs';
import {
  checkProfile,
  createClient,
  defineProfile,
  isOmreqError,
  parseProfile,
  ResponseHeaders,
} from '../packages/omreq/dist/index.mjs';
import { latestChrome, readProfileText } from '../scripts/profile-catalog.mjs';
import { nativePackage } from './native-package.mjs';

test('audit: streamed decompression error releases native operation without hanging dispose()', async () => {
  // Exceed INLINE_BYTES (64 KiB) so the response streams through a NativeOperation.
  const corruptPayload = Buffer.concat([
    zlib.gzipSync(Buffer.alloc(128 * 1024, 0x41)),
    Buffer.from('corrupt-trailing-garbage-'.repeat(4000)),
  ]);
  const bombPayload = zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x42));
  assert(corruptPayload.byteLength > 65536);

  const server = http.createServer((req, res) => {
    if (req.url === '/corrupt-stream') {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      // Send a valid chunk first, then corrupt bytes and keep the socket open
      // so any missing native cancel() would hang waiting on consumerIdleMs.
      res.write(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff]));
      res.write(Buffer.alloc(70_000, 0xde));
      return;
    }
    if (req.url === '/bomb-stream') {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      // Pad with several gzip members so compressed bytes exceed INLINE_BYTES.
      for (let i = 0; i < 40; i++) res.write(bombPayload);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-encoding': 'gzip' });
    res.end(zlib.gzipSync(Buffer.alloc(1024 * 1024, 0x43)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const client = createClient({
    timeouts: { consumerIdleMs: null, bodyIdleMs: 30_000 },
  });
  try {
    // 1. Corrupt streamed gzip: must reject with ERR_DECODE and dispose() immediately.
    const r1 = await client.get(`${url}/corrupt-stream`);
    await assert.rejects(
      async () => {
        for await (const _chunk of r1.body) {
          // consume until decode error
        }
      },
      { code: 'ERR_DECODE' },
    );
    const t1 = performance.now();
    await r1.dispose();
    assert(performance.now() - t1 < 1000, 'dispose() hung after streamed ERR_DECODE');
    assert.equal(client.getStats().activeOperations, 0);

    // 2. Streamed decompression bomb over maxResponseBytes: must cancel and settle immediately.
    const r2 = await client.get(`${url}/bomb-stream`, { maxResponseBytes: 32_768 });
    await assert.rejects(
      async () => {
        for await (const _chunk of r2.body) {
          // consume until limit error
        }
      },
      { code: 'ERR_RESOURCE_LIMIT' },
    );
    const t2 = performance.now();
    await r2.dispose();
    assert(performance.now() - t2 < 1000, 'dispose() hung after streamed ERR_RESOURCE_LIMIT');
    assert.equal(client.getStats().activeOperations, 0);

    // 3. Explicit dispose() during buffered decoded iteration immediately yields ERR_BODY_DISPOSED.
    const r3 = await client.get(`${url}/large-valid`);
    const iter = r3.body[Symbol.asyncIterator]();
    const first = await iter.next();
    assert.equal(first.done, false);
    await r3.dispose();
    await assert.rejects(iter.next(), { code: 'ERR_BODY_DISPOSED' });
    assert.equal(client.getStats().activeOperations, 0);
  } finally {
    await client.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('audit: ResponseHeaders rejects malformed raw strings instead of looping forever', () => {
  for (const bad of ['content-type: text/plain', 'a\0b', 'a\0b\0c']) {
    const headers = new ResponseHeaders(bad);
    assert.throws(() => headers.get('a'), { code: 'ERR_INVALID_ARGUMENT' });
  }
  const ok = new ResponseHeaders('content-type\0text/plain\0');
  assert.equal(ok.get('content-type'), 'text/plain');
});

test('audit: checkProfile and parseProfile wrap errors as OmreqError and enforce safe integer bounds', async () => {
  const base = JSON.parse(readProfileText(latestChrome()));
  // Deeply nested JSON under 256 KiB must fail with ERR_PROFILE_INVALID, not RangeError.
  const deep = '['.repeat(50_000) + ']'.repeat(50_000);
  assert.throws(
    () => parseProfile(deep),
    (err) => isOmreqError(err) && err.code === 'ERR_PROFILE_INVALID',
  );

  // Unsafe 64-bit integer (> Number.MAX_SAFE_INTEGER) is rejected eagerly.
  const unsafeInt = structuredClone(base);
  unsafeInt.transport.http3.settings[1].value = Number.MAX_SAFE_INTEGER + 2;
  assert.throws(
    () => defineProfile(unsafeInt),
    (err) => isOmreqError(err) && err.code === 'ERR_PROFILE_INVALID',
  );

  // checkProfile wraps native errors as OmreqError.
  const badWindow = structuredClone(base);
  badWindow.transport.http2 = { initialWindowSize: 0 };
  await assert.rejects(
    checkProfile(badWindow),
    (err) => isOmreqError(err) && err.code === 'ERR_PROFILE_INVALID',
  );
});

test('audit: header removal, URL/searchParams, options validation, charset, schema issues, and env proxy', async () => {
  const s = await fixture({
    route(req, res) {
      if (req.url === '/charset') {
        res.writeHead(200, { 'content-type': 'text/plain; x-charset=latin1; charset=utf-8' });
        res.end(Buffer.from('привет', 'utf8'));
        return true;
      }
      if (req.url === '/bad-json-schema') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"id":"not-a-number"}');
        return true;
      }
      return false;
    },
  });
  const c = createClient({
    baseUrl: s.url,
    headers: { 'X-Drop': 'from-client' },
  });
  try {
    // Case-insensitive null removal overrides earlier differently-cased key in same object.
    const res1 = await c.get('/echo', {
      headers: { 'X-Drop': 're-set', 'x-drop': null },
    });
    const echo1 = await res1.json();
    assert.equal(echo1.headers['x-drop'], undefined);

    // Non-string/non-URL input rejected even when baseUrl is configured.
    await assert.rejects(c.get(undefined), { code: 'ERR_INVALID_ARGUMENT' });
    await assert.rejects(c.get(null), { code: 'ERR_INVALID_ARGUMENT' });
    await assert.rejects(c.get('/echo', null), { code: 'ERR_INVALID_ARGUMENT' });

    // searchParams preserves query keys starting with '?'.
    const res2 = await c.get('/echo?a=1&?b=2', { searchParams: [['b', '9']] });
    const echo2 = await res2.json();
    assert.equal(echo2.url, '/echo?a=1&?b=2&b=9');
    const res3 = await c.get('/echo?a=1&?b=2', { searchParams: [['?b', '9']] });
    const echo3 = await res3.json();
    assert.equal(echo3.url, '/echo?a=1&%3Fb=9');

    // GET with oversized body rejects with ERR_INVALID_ARGUMENT (not ERR_RESOURCE_LIMIT).
    const smallBudget = createClient({ maxRetainedRequestBodyBytes: 16 });
    try {
      await assert.rejects(smallBudget.get(`${s.url}/echo`, { body: 'x'.repeat(1024) }), {
        code: 'ERR_INVALID_ARGUMENT',
      });
    } finally {
      await smallBudget.close();
    }

    // Falsy signal and missing removeEventListener rejected cleanly.
    await assert.rejects(c.get('/echo', { signal: null }), { code: 'ERR_INVALID_ARGUMENT' });
    await assert.rejects(c.get('/echo', { signal: { aborted: false, addEventListener() {} } }), {
      code: 'ERR_INVALID_ARGUMENT',
    });

    // Duplicate content-type headers with FormData rejected.
    const form = new FormData();
    form.append('a', '1');
    await assert.rejects(
      c.post('/echo', {
        body: form,
        headers: { 'content-type': ['multipart/form-data', 'text/plain'] },
      }),
      { code: 'ERR_INVALID_ARGUMENT' },
    );

    // bytes(null) and text(null) reject with ERR_INVALID_ARGUMENT (not raw TypeError).
    const resNullOpts = await c.get('/echo');
    await assert.rejects(resNullOpts.bytes(null), { code: 'ERR_INVALID_ARGUMENT' });
    await assert.rejects(resNullOpts.text(null), { code: 'ERR_INVALID_ARGUMENT' });
    await resNullOpts.dispose();

    // Charset regex requires parameter boundary (ignores x-charset=latin1).
    const resCharset = await c.get('/charset');
    assert.equal(await resCharset.text(), 'привет');

    // json(schema) attaches issues as error.cause.
    const issues = [{ message: 'expected number', path: ['id'] }];
    const schema = {
      '~standard': {
        version: 1,
        vendor: 'audit-test',
        validate: () => ({ issues }),
      },
    };
    const resSchema = await c.get('/bad-json-schema');
    await assert.rejects(resSchema.json(schema), (err) => {
      assert(isOmreqError(err));
      assert.equal(err.code, 'ERR_SCHEMA_VALIDATION');
      assert.deepEqual(err.cause, issues);
      return true;
    });

    // resolveMap handles '__proto__' without silently dropping it via Object.prototype setter.
    const protoClient = createClient({
      resolve: Object.defineProperty({}, '__proto__', {
        value: '127.0.0.1',
        enumerable: true,
      }),
    });
    await protoClient.close();

    // Max timeout 2147483647 must not overflow Rust's timeout limit via Math.ceil float rounding.
    for (let i = 0; i < 20; i++) {
      const r = await c.get('/echo', { timeouts: { queueMs: 2147483647, totalMs: 2147483647 } });
      await r.bytes();
    }
  } finally {
    await c.close();
    await s.close();
  }
});

test('audit: AbortSignal aborting during client initialization emits no unhandledRejection', async () => {
  const s = await fixture();
  const c = createClient();
  let unhandled = null;
  const onUnhandled = (err) => {
    unhandled = err;
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const controller = new AbortController();
    // Abort on the next microtask while request() is in flight across #initialize().
    queueMicrotask(() => controller.abort('mid-init'));
    await assert.rejects(c.get(`${s.url}/echo`, { signal: controller.signal }), {
      code: 'ERR_ABORTED',
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(unhandled, null);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await c.close();
    await s.close();
  }
});

test('audit: forged huge Content-Length does not OOM readAll', async () => {
  const server = net.createServer((socket) => {
    socket.once('data', () => {
      socket.end(
        'HTTP/1.1 200 OK\r\nContent-Length: 9007199254740991\r\nConnection: close\r\n\r\nhello',
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const c = createClient();
  try {
    const r = await c.get(`http://127.0.0.1:${server.address().port}/forged`);
    await assert.rejects(r.bytes({ maxBytes: Number.MAX_SAFE_INTEGER }), (err) =>
      isOmreqError(err),
    );
  } finally {
    await c.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('audit: proxy env falls back to lowercase when uppercase is empty', async () => {
  const savedUpper = process.env.HTTP_PROXY;
  const savedLower = process.env.http_proxy;
  const savedReqMethod = process.env.REQUEST_METHOD;
  const savedNoProxy = process.env.NO_PROXY;
  const savedLowerNoProxy = process.env.no_proxy;
  let seenUrl = '';
  const proxy = http.createServer((req, res) => {
    seenUrl = req.url ?? '';
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('via-lowercase-proxy');
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const { port } = proxy.address();
  try {
    delete process.env.REQUEST_METHOD;
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;
    process.env.HTTP_PROXY = '   ';
    process.env.http_proxy = `http://127.0.0.1:${port}`;
    const c = createClient({ proxy: 'env' });
    try {
      const r = await c.get('http://example.invalid/fallback');
      assert.equal(await r.text(), 'via-lowercase-proxy');
      assert.equal(seenUrl, 'http://example.invalid/fallback');
    } finally {
      await c.close();
    }
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
    if (savedUpper === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = savedUpper;
    if (savedLower === undefined) delete process.env.http_proxy;
    else process.env.http_proxy = savedLower;
    if (savedReqMethod === undefined) delete process.env.REQUEST_METHOD;
    else process.env.REQUEST_METHOD = savedReqMethod;
    if (savedNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = savedNoProxy;
    if (savedLowerNoProxy === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = savedLowerNoProxy;
  }
});

if (!process.versions.bun) {
  test('audit: native settle channel isolates concurrent worker_threads environments safely', async () => {
    const s = await fixture();
    const require = createRequire(new URL('../packages/omreq/package.json', import.meta.url));
    const addonPath = require.resolve(nativePackage);
    const profileJson = readProfileText(latestChrome());
    const workerCode = `
      const { workerData, parentPort } = require('node:worker_threads');
      const addon = require(workerData.addonPath);
      (async () => {
        const client = new addon.NativeClient(workerData.profileJson, JSON.stringify({
          maxActiveOperations: 8, maxQueuedOperations: 8, maxActivePerOrigin: 8,
          maxConnections: 8, maxConnectionsPerOrigin: 8,
          maxAggregateBufferedResponseBytes: 1048576, connectMs: 2000,
          ca: null, trustStore: null, cookies: false, proxies: [], resolve: {}, http3: false
        }));
        try {
          const reqs = Array.from({ length: 10 }, (_, i) =>
            client.request(i + 1, workerData.url, JSON.stringify({
              url: workerData.url, method: 'GET', headers: [], headerOverrides: [],
              streaming: false, replayable: false, queueMs: 2000, hopQueueMs: 2000,
              headersMs: 2000, uploadIdleMs: 2000, bodyIdleMs: 2000,
              consumerIdleMs: 2000, totalMs: 5000, redirect: 'follow', maxRedirects: 3,
              allowInsecureRedirects: false, sensitiveHeaders: [], maxResponseBytes: null
            }), null)
          );
          const results = await Promise.all(reqs);
          for (const r of results) if (r[0] !== 200) throw Error('Bad status ' + r[0]);
        } finally {
          await client.close();
        }
        parentPort.postMessage('ok');
      })().catch((err) => { parentPort.postMessage({ error: String(err) }); });
    `;
    try {
      const runWorker = () =>
        new Promise((resolve, reject) => {
          const w = new Worker(workerCode, {
            eval: true,
            workerData: { addonPath, profileJson, url: `${s.url}/echo` },
          });
          w.once('message', (msg) =>
            msg === 'ok' ? resolve() : reject(Error(msg?.error ?? 'worker failed')),
          );
          w.once('error', reject);
          w.once('exit', (code) => {
            if (code !== 0) reject(Error(`worker exited ${code}`));
          });
        });
      // Run 4 concurrent workers + a second wave after the first workers finalize their envs.
      await Promise.all([runWorker(), runWorker(), runWorker(), runWorker()]);
      await Promise.all([runWorker(), runWorker()]);
    } finally {
      await s.close();
    }
  });
}
