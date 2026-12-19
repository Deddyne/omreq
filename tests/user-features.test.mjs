import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';

const execFileAsync = promisify(execFile);

import { http2WireFixture } from '../fixtures/http2-wire.mjs';
import { clientDatagrams, summarizeHttp3 } from '../fixtures/http3-compare.mjs';
import { http3WireFixture } from '../fixtures/http3-wire.mjs';
import { fixture } from '../fixtures/server.mjs';
import { omreqBunPlugin } from '../packages/omreq/dist/bun-plugin.mjs';
import { createClient, defineProfile, getProfile } from '../packages/omreq/dist/index.mjs';
import { currentTarget } from '../scripts/native-target.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const omreqEntryUrl = new URL('../packages/omreq/dist/index.mjs', import.meta.url).href;

const plainPayload = Buffer.from('omreq-compressed-response-payload-'.repeat(64));

function compressionRoute(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/z') return false;
  const coding = url.searchParams.get('coding') ?? 'gzip';
  const body =
    coding === 'gzip'
      ? zlib.gzipSync(plainPayload)
      : coding === 'br'
        ? zlib.brotliCompressSync(plainPayload)
        : coding === 'zstd' && typeof zlib.zstdCompressSync === 'function'
          ? zlib.zstdCompressSync(plainPayload)
          : zlib.deflateSync(plainPayload);
  res.writeHead(200, {
    'content-type': 'text/plain; charset=utf-8',
    'content-encoding': coding,
    'content-length': String(body.length),
  });
  res.end(body);
  return true;
}

test('Item 1: explicit decompress:true decodes even when accept-encoding is set explicitly', async () => {
  const s = await fixture({ route: compressionRoute });
  const defaultClient = createClient();
  const alwaysDecompress = createClient({ decompress: true });
  const explicitAeDecompress = createClient({
    decompress: true,
    headers: [['accept-encoding', 'gzip, deflate, br, zstd']],
  });
  try {
    // Request-level decompress: true overrides explicit accept-encoding.
    const reqExplicit = await defaultClient.get(`${s.url}/z?coding=gzip`, {
      headers: [['accept-encoding', 'gzip, deflate, br, zstd']],
      decompress: true,
    });
    assert.equal(reqExplicit.decoded, true);
    assert.deepEqual(Buffer.from(await reqExplicit.bytes()), plainPayload);

    // Client-level decompress: true also honours per-request explicit accept-encoding.
    const clientExplicit = await alwaysDecompress.get(`${s.url}/z?coding=br`, {
      headers: [['accept-encoding', 'gzip, deflate, br, zstd']],
    });
    assert.equal(clientExplicit.decoded, true);
    assert.deepEqual(Buffer.from(await clientExplicit.bytes()), plainPayload);

    // Client-level decompress: true + client-level accept-encoding.
    const bothClient = await explicitAeDecompress.get(`${s.url}/z?coding=gzip`);
    assert.equal(bothClient.decoded, true);
    assert.deepEqual(Buffer.from(await bothClient.bytes()), plainPayload);

    // Request-level decompress: false still disables decoding when client has decompress: true.
    const optedOut = await alwaysDecompress.get(`${s.url}/z?coding=gzip`, {
      headers: [['accept-encoding', 'gzip']],
      decompress: false,
    });
    assert.equal(optedOut.decoded, false);
    assert.equal(optedOut.headers.get('content-encoding'), 'gzip');
    assert.deepEqual(Buffer.from(await optedOut.bytes()), zlib.gzipSync(plainPayload));

    // Omitted decompress on both client and request still keeps raw bytes when accept-encoding is overridden.
    const implicitRaw = await defaultClient.get(`${s.url}/z?coding=gzip`, {
      headers: [['accept-encoding', 'gzip']],
    });
    assert.equal(implicitRaw.decoded, false);
    assert.deepEqual(Buffer.from(await implicitRaw.bytes()), zlib.gzipSync(plainPayload));
  } finally {
    await Promise.all([
      defaultClient.close(),
      alwaysDecompress.close(),
      explicitAeDecompress.close(),
    ]);
    await s.close();
  }
});

test('Item 2: headersMode:replace sets exact H2 and H3 wire order without losing bundled-verified', async () => {
  const h2 = await http2WireFixture();
  const client = createClient({ ca: h2.ca, http3: false });
  const replacedClient = createClient({
    ca: h2.ca,
    http3: false,
    headersMode: 'replace',
    headers: [
      ['sec-ch-ua-platform', '"Windows"'],
      ['user-agent', 'CustomClient/1'],
      ['accept', 'application/json'],
    ],
  });
  try {
    assert.equal(client.getInfo().verification, 'bundled-verified');
    assert.equal(replacedClient.getInfo().verification, 'bundled-verified');

    const exactFetchHeaders = [
      ['sec-ch-ua-platform', '"Windows"'],
      ['user-agent', 'Mozilla/5.0 Chrome/159.0.0.0'],
      ['accept', '*/*'],
      ['sec-ch-ua', '"Google Chrome";v="159"'],
      ['content-type', 'application/json'],
      ['sec-ch-ua-mobile', '?0'],
      ['origin', 'https://example.test'],
      ['sec-fetch-site', 'same-origin'],
      ['sec-fetch-mode', 'cors'],
      ['sec-fetch-dest', 'empty'],
      ['referer', 'https://example.test/app'],
      ['accept-encoding', 'gzip, deflate, br, zstd'],
      ['accept-language', 'en-US,en;q=0.9'],
      ['priority', 'u=1, i'],
    ];

    const res = await client.post(`${h2.url}/api`, {
      headersMode: 'replace',
      headers: exactFetchHeaders,
      json: { hello: 'world' },
      decompress: true,
    });
    await res.bytes();
    assert.equal(res.httpVersion, '2');

    const captured = h2.requests.find((r) => r.path === '/api');
    assert(captured, 'expected H2 /api capture');
    const names = [];
    for (let i = 0; i < captured.headers.length; i += 2) {
      if (!captured.headers[i].startsWith(':')) names.push(captured.headers[i]);
    }
    // No leaked navigation headers (upgrade-insecure-requests / sec-fetch-user).
    assert(!names.includes('upgrade-insecure-requests'));
    assert(!names.includes('sec-fetch-user'));
    // Exact wire order of the caller's headers (content-length is added by transport).
    assert.deepEqual(
      names.filter((n) => n !== 'content-length'),
      exactFetchHeaders.map(([k]) => k),
    );

    // Client-level headersMode: 'replace' replaces profile.headers while still allowing per-request merge.
    const r2 = await replacedClient.get(`${h2.url}/client-replaced`, {
      headers: [['x-extra', '1']],
    });
    await r2.bytes();
    const captured2 = h2.requests.find((r) => r.path === '/client-replaced');
    const names2 = [];
    for (let i = 0; i < captured2.headers.length; i += 2) {
      if (!captured2.headers[i].startsWith(':')) names2.push(captured2.headers[i]);
    }
    assert.deepEqual(names2, ['sec-ch-ua-platform', 'user-agent', 'accept', 'x-extra']);

    // Validation rejects bad headersMode.
    assert.throws(() => createClient({ headersMode: 'invalid' }), { code: 'ERR_INVALID_ARGUMENT' });
    await assert.rejects(client.get(`${h2.url}/bad`, { headersMode: 'invalid' }), {
      code: 'ERR_INVALID_ARGUMENT',
    });
  } finally {
    await Promise.all([client.close(), replacedClient.close()]);
    await h2.close();
  }

  // Also verify exact wire order on HTTP/3.
  const h3 = await http3WireFixture();
  const base = structuredClone(getProfile('chrome'));
  const h3Profile = defineProfile({
    ...base,
    id: 'local/h3-order-test',
    transport: { ...base.transport, httpVersion: '3' },
  });
  const h3Client = createClient({
    profile: h3Profile,
    ca: h3.ca,
    resolve: { localhost: '127.0.0.1' },
  });
  try {
    const order = [
      ['sec-fetch-mode', 'cors'],
      ['referer', 'https://localhost/'],
      ['accept-encoding', 'gzip, deflate, br, zstd'],
      ['accept-language', 'en-US,en;q=0.9'],
      ['priority', 'u=1, i'],
    ];
    const r3 = await h3Client.get(`${h3.url}/h3-order`, {
      headersMode: 'replace',
      headers: order,
      decompress: true,
    });
    await r3.bytes();
    assert.equal(r3.httpVersion, '3');
    await h3.waitFor((e) => e.event === 'fin' && e.kind === 'request');
    const [req3] = summarizeHttp3(
      { events: h3.events, datagrams: clientDatagrams(h3.datagrams) },
      0,
      ['/h3-order'],
    ).requests;
    const wireNames = req3.fields.filter((f) => !f.name.startsWith(':')).map((f) => f.name);
    assert.deepEqual(
      wireNames,
      order.map(([k]) => k),
    );
  } finally {
    await h3Client.close();
    await h3.close();
  }
});

test('Item 5: bundled Chrome profiles preserve Chrome HTTP/1 header order and casing for POST/CORS/Cookie/Referer', async () => {
  const h1 = await http2WireFixture({ protocol: 'http/1.1' });
  const client = createClient({ ca: h1.ca, http3: false });
  try {
    await client.cookies.setCookie('sid=xyz; Path=/', h1.url);
    const res = await client.post(`${h1.url}/h1-post`, {
      headersMode: 'replace',
      headers: [
        // Deliberately scrambled input order to prove HTTP/1 profile headerOrder restores Chrome order and casing.
        ['referer', `${h1.url}/page`],
        ['accept-language', 'en-US,en;q=0.9'],
        ['accept-encoding', 'gzip, deflate, br, zstd'],
        ['sec-fetch-storage-access', 'none'],
        ['sec-fetch-dest', 'empty'],
        ['sec-fetch-mode', 'cors'],
        ['sec-fetch-site', 'same-origin'],
        ['sec-purpose', 'prefetch'],
        ['accept', '*/*'],
        ['origin', h1.url],
        ['user-agent', 'Mozilla/5.0'],
        ['content-type', 'application/json'],
        ['sec-ch-ua-platform-version', '"19.0.0"'],
        ['sec-ch-ua-platform', '"Windows"'],
        ['sec-ch-ua-mobile', '?0'],
        ['sec-ch-ua', '"Google Chrome";v="159"'],
        ['cache-control', 'no-cache'],
      ],
      json: { ok: true },
      decompress: true,
    });
    await res.bytes();
    assert.equal(res.httpVersion, '1.1');
    const req = h1.requests.find((r) => r.path === '/h1-post');
    assert(req, 'expected H1 /h1-post capture');
    const names = [];
    for (let i = 0; i < req.headers.length; i += 2) names.push(req.headers[i]);
    assert.deepEqual(names, [
      'Host',
      'Connection',
      'Content-Length',
      'Cache-Control',
      'sec-ch-ua',
      'sec-ch-ua-mobile',
      'sec-ch-ua-platform',
      'sec-ch-ua-platform-version',
      'Content-Type',
      'User-Agent',
      'Origin',
      'Accept',
      'Sec-Purpose',
      'Sec-Fetch-Site',
      'Sec-Fetch-Mode',
      'Sec-Fetch-Dest',
      'Sec-Fetch-Storage-Access',
      'Referer',
      'Accept-Encoding',
      'Accept-Language',
      'Cookie',
    ]);
  } finally {
    await client.close();
    await h1.close();
  }
});

test('Item 7: CookieStore exportAll/importCookies round-trip and automatic cookie sits before priority on H2 and H3', async () => {
  const h2 = await http2WireFixture();
  const source = createClient({ ca: h2.ca, http3: false });
  const target = createClient({ ca: h2.ca, http3: false });
  const noCookies = createClient({ cookies: false });
  try {
    await source.cookies.setCookie(
      'session=abc; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600',
      'https://app.example.test/',
    );
    await source.cookies.setCookie(
      '__Host-csrf=tok; Path=/; Secure; SameSite=Strict',
      'https://app.example.test/',
    );
    await source.cookies.setCookie(
      'prefs=dark; Domain=example.test; Path=/; Max-Age=7200',
      'https://sub.example.test/',
    );
    await source.cookies.setCookie('local=1; Path=/', h2.url);

    const snapshot = await source.cookies.exportAll();
    assert.equal(snapshot.length, 4);
    assert(Object.isFrozen(snapshot));
    assert(Object.isFrozen(snapshot[0]));

    await target.cookies.importCookies(snapshot);
    assert.deepEqual(await target.cookies.exportAll(), snapshot);
    const forApp = await target.cookies.getCookies('https://app.example.test/');
    assert.deepEqual(
      forApp.map((c) => `${c.name}=${c.value}`),
      ['session=abc', '__Host-csrf=tok', 'prefs=dark'],
    );

    // Expired cookies in snapshot are skipped without throwing.
    await target.cookies.importCookies([{ ...snapshot[0], name: 'expired', expiresAt: 1 }]);
    assert.equal((await target.cookies.exportAll()).length, 4);

    // Invalid records fail atomically with ERR_INVALID_COOKIE.
    await assert.rejects(
      target.cookies.importCookies([
        { ...snapshot[0], name: 'valid_but_aborted' },
        { ...snapshot[0], name: '__Host-invalid', hostOnly: false },
      ]),
      { code: 'ERR_INVALID_COOKIE' },
    );
    assert.equal((await target.cookies.exportAll()).length, 4);

    // Disabled jar rejects exportAll / importCookies.
    await assert.rejects(noCookies.cookies.exportAll(), { code: 'ERR_INVALID_ARGUMENT' });
    await assert.rejects(noCookies.cookies.importCookies([]), { code: 'ERR_INVALID_ARGUMENT' });

    // Automatic jar cookie sits after accept-language and before priority on HTTP/2.
    const r = await target.get(`${h2.url}/cookie-order`);
    await r.bytes();
    const req = h2.requests.find((x) => x.path === '/cookie-order');
    const names = [];
    for (let i = 0; i < req.headers.length; i += 2) {
      if (!req.headers[i].startsWith(':')) names.push(req.headers[i]);
    }
    const langIdx = names.indexOf('accept-language');
    const cookieIdx = names.indexOf('cookie');
    const priorityIdx = names.indexOf('priority');
    assert(
      langIdx >= 0 && cookieIdx === langIdx + 1 && priorityIdx === cookieIdx + 1,
      `unexpected H2 order: ${names.join(', ')}`,
    );
  } finally {
    await Promise.all([source.close(), target.close(), noCookies.close()]);
    await h2.close();
  }

  // Also verify automatic jar cookie sits between accept-language and priority on HTTP/3.
  const h3 = await http3WireFixture();
  const base = structuredClone(getProfile('chrome'));
  const h3Client = createClient({
    profile: defineProfile({
      ...base,
      id: 'local/h3-cookie-order',
      transport: { ...base.transport, httpVersion: '3' },
    }),
    ca: h3.ca,
    resolve: { localhost: '127.0.0.1' },
  });
  try {
    await h3Client.cookies.setCookie('h3sid=42; Path=/; Secure', h3.url);
    const r3 = await h3Client.get(`${h3.url}/h3-cookie`);
    await r3.bytes();
    await h3.waitFor((e) => e.event === 'fin' && e.kind === 'request');
    const [req3] = summarizeHttp3(
      { events: h3.events, datagrams: clientDatagrams(h3.datagrams) },
      0,
      ['/h3-cookie'],
    ).requests;
    const wireNames = req3.fields.filter((f) => !f.name.startsWith(':')).map((f) => f.name);
    const langIdx = wireNames.indexOf('accept-language');
    const cookieIdx = wireNames.indexOf('cookie');
    const priorityIdx = wireNames.indexOf('priority');
    assert(
      langIdx >= 0 && cookieIdx === langIdx + 1 && priorityIdx === cookieIdx + 1,
      `unexpected H3 order: ${wireNames.join(', ')}`,
    );
  } finally {
    await h3Client.close();
    await h3.close();
  }
});

test('Item 8: idleConnectionTimeoutMs, http2KeepAlive* options, and evictIdleConnections()', async () => {
  // Option validation.
  assert.throws(() => createClient({ idleConnectionTimeoutMs: 0 }), {
    code: 'ERR_INVALID_ARGUMENT',
  });
  assert.throws(() => createClient({ http2KeepAliveIntervalMs: -1 }), {
    code: 'ERR_INVALID_ARGUMENT',
  });
  assert.throws(() => createClient({ http2KeepAliveTimeoutMs: 0 }), {
    code: 'ERR_INVALID_ARGUMENT',
  });
  assert.throws(() => createClient({ http2KeepAliveWhileIdle: 'yes' }), {
    code: 'ERR_INVALID_ARGUMENT',
  });

  const s = await fixture();
  const client = createClient({
    http3: false,
    idleConnectionTimeoutMs: null,
    http2KeepAliveIntervalMs: 10_000,
    http2KeepAliveTimeoutMs: 5_000,
    http2KeepAliveWhileIdle: true,
  });
  const lazy = createClient();
  try {
    // evictIdleConnections before first request is a no-op and does not load native.
    await lazy.evictIdleConnections();
    assert.equal(lazy.getInfo().nativeReady, false);

    // Reuse keep-alive socket across two requests.
    await (await client.get(`${s.url}/echo`)).bytes();
    await (await client.get(`${s.url}/echo`)).bytes();
    assert.equal(s.stats.connections, 1);
    assert.equal(client.getStats().connections, 1);

    // Evict idle connections: TCP socket closes and the next request dials a fresh one.
    await client.evictIdleConnections();
    assert.equal(client.getStats().connections, 0);
    await (await client.get(`${s.url}/echo`)).bytes();
    assert.equal(s.stats.connections, 2);

    // Short idleConnectionTimeoutMs expires idle sockets automatically.
    const shortIdle = createClient({ http3: false, idleConnectionTimeoutMs: 120 });
    try {
      await (await shortIdle.get(`${s.url}/echo`)).bytes();
      assert.equal(shortIdle.getStats().connections, 1);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(shortIdle.getStats().connections, 0);
    } finally {
      await shortIdle.close();
    }
  } finally {
    await lazy.close();
    await client.close();
    await assert.rejects(client.evictIdleConnections(), { code: 'ERR_CLIENT_CLOSED' });
    await s.close();
  }

  // Also verify evictIdleConnections closes idle HTTP/3 connections.
  const h3 = await http3WireFixture();
  const base = structuredClone(getProfile('chrome'));
  const h3Client = createClient({
    profile: defineProfile({
      ...base,
      id: 'local/h3-evict',
      transport: { ...base.transport, httpVersion: '3' },
    }),
    ca: h3.ca,
    resolve: { localhost: '127.0.0.1' },
  });
  try {
    await (await h3Client.get(`${h3.url}/probe`)).bytes();
    assert.equal(h3Client.getStats().http3Connections, 1);
    await h3Client.evictIdleConnections();
    assert.equal(h3Client.getStats().http3Connections, 0);
    // Subsequent request seamlessly establishes a fresh HTTP/3 connection.
    const next = await h3Client.get(`${h3.url}/probe2`);
    await next.bytes();
    assert.equal(next.httpVersion, '3');
    assert.equal(h3Client.getStats().http3Connections, 1);
  } finally {
    await h3Client.close();
    await h3.close();
  }
});

test('Item 9: createClient works concurrently inside worker_threads', async () => {
  const s = await fixture();
  const workerCode = `
    import { workerData, parentPort } from 'node:worker_threads';
    import { createClient } from ${JSON.stringify(omreqEntryUrl)};
    const client = createClient({ http3: false });
    try {
      const results = await Promise.all(
        Array.from({ length: 4 }, async (_, i) => {
          const r = await client.get(workerData.url + '?w=' + workerData.id + '&i=' + i);
          return (await r.json()).method;
        }),
      );
      parentPort.postMessage({ ok: true, results });
    } catch (error) {
      parentPort.postMessage({ ok: false, error: String(error) });
    } finally {
      await client.close();
    }
  `;
  try {
    const runWorker = (id) =>
      new Promise((resolve, reject) => {
        const w = new Worker(new URL(`data:text/javascript,${encodeURIComponent(workerCode)}`), {
          workerData: { id, url: `${s.url}/echo` },
        });
        w.once('message', (msg) =>
          msg?.ok ? resolve(msg.results) : reject(Error(msg?.error ?? 'worker failed')),
        );
        w.once('error', reject);
        w.once('exit', (code) => {
          if (code !== 0) reject(Error(`worker exited ${code}`));
        });
      });
    const wave1 = await Promise.all([runWorker(1), runWorker(2), runWorker(3), runWorker(4)]);
    for (const results of wave1) assert.deepEqual(results, ['GET', 'GET', 'GET', 'GET']);
    const wave2 = await Promise.all([runWorker(5), runWorker(6)]);
    for (const results of wave2) assert.deepEqual(results, ['GET', 'GET', 'GET', 'GET']);
  } finally {
    await s.close();
  }
});

test('Item 10: error messages no longer mention prototype', async () => {
  assert.throws(
    () => createClient({ maxInputChunkBytes: 2 * 1024 * 1024 }),
    (err) => {
      assert.equal(err.code, 'ERR_INVALID_ARGUMENT');
      assert(!/prototype/i.test(err.message), `unexpected message: ${err.message}`);
      return true;
    },
  );
  const many = Array.from({ length: 201 }, (_, i) => [`x-h-${i}`, 'v']);
  assert.throws(
    () => createClient({ headers: many }),
    (err) => {
      assert.equal(err.code, 'ERR_INVALID_ARGUMENT');
      assert.equal(err.message, 'Request headers exceed the limit');
      return true;
    },
  );
});

test('Item 3: omreq/bun-plugin validates options and stubs non-target native packages', () => {
  assert.throws(() => omreqBunPlugin({ target: 'freebsd-x64' }), { code: 'ERR_INVALID_ARGUMENT' });
  assert.throws(() => omreqBunPlugin({ nativePath: '' }), { code: 'ERR_INVALID_ARGUMENT' });
  const resolvers = [];
  const loaders = [];
  omreqBunPlugin({ target: 'win32-x64', nativePath: './custom.node' }).setup({
    onResolve(opts, cb) {
      resolvers.push({ opts, cb });
    },
    onLoad(opts, cb) {
      loaders.push({ opts, cb });
    },
  });
  assert.equal(resolvers.length, 1);
  assert.equal(loaders.length, 1);
  const winResolved = resolvers[0].cb({
    path: '@omreq/win32-x64-msvc',
    importer: 'native.js',
    resolveDir: '.',
  });
  assert(winResolved.path.endsWith('custom.node'));
  const macResolved = resolvers[0].cb({
    path: '@omreq/darwin-arm64',
    importer: 'native.js',
    resolveDir: '.',
  });
  assert.equal(macResolved.namespace, 'omreq-unused-native');
  const loaded = loaders[0].cb({ path: '@omreq/darwin-arm64' });
  assert.equal(loaded.loader, 'js');
  assert(loaded.contents.includes('MODULE_NOT_FOUND'));

  // Auto-detects target from Bun.build({ compile: { target: 'bun-linux-x64' } }).
  const autoResolvers = [];
  omreqBunPlugin().setup({
    config: { target: 'bun', compile: { target: 'bun-linux-x64' } },
    onResolve(opts, cb) {
      autoResolvers.push({ opts, cb });
    },
    onLoad() {},
  });
  assert.equal(
    autoResolvers[0].cb({ path: '@omreq/linux-x64-gnu', importer: 'native.js', resolveDir: '.' }),
    undefined,
  );
  assert.equal(
    autoResolvers[0].cb({ path: '@omreq/win32-x64-msvc', importer: 'native.js', resolveDir: '.' })
      .namespace,
    'omreq-unused-native',
  );
});

if (process.versions.bun) {
  test('Item 3 (Bun): bun build --compile, --compile --aot, and omreq/bun-plugin produce working standalone executables', {
    timeout: 60000,
  }, async () => {
    const s = await fixture();
    const dir = mkdtempSync(join(tmpdir(), 'omreq-bun-compile-'));
    const target = currentTarget();
    try {
      mkdirSync(join(dir, 'node_modules', '@omreq'), { recursive: true });
      symlinkSync(join(root, 'packages', 'omreq'), join(dir, 'node_modules', 'omreq'), 'junction');
      symlinkSync(join(root, target.dir), join(dir, 'node_modules', target.package), 'junction');
      const pkgRequire = createRequire(join(root, 'packages', 'omreq', 'package.json'));
      symlinkSync(
        dirname(pkgRequire.resolve('jsonc-parser/package.json')),
        join(dir, 'node_modules', 'jsonc-parser'),
        'junction',
      );
      const appPath = join(dir, 'app.ts');
      writeFileSync(
        appPath,
        `import { createClient, getRuntimeInfo } from 'omreq';
const url = process.argv[2];
const client = createClient({ http3: false });
try {
  const res = await client.get(url);
  const data = (await res.json()) as { method: string };
  console.log(JSON.stringify({ status: res.status, method: data.method, nativeReady: getRuntimeInfo().nativeReady }));
} finally {
  await client.close();
}
`,
      );
      const ext = process.platform === 'win32' ? '.exe' : '';
      const outStandard = join(dir, `app-std${ext}`);
      const outPlugin = join(dir, `app-plugin${ext}`);
      const bunBin = process.execPath;

      await execFileAsync(bunBin, ['build', '--compile', `--outfile=${outStandard}`, appPath], {
        cwd: dir,
      });

      const pluginBuild = await Bun.build({
        entrypoints: [appPath],
        compile: { outfile: outPlugin },
        plugins: [omreqBunPlugin()],
      });
      assert.equal(pluginBuild.success, true, JSON.stringify(pluginBuild.logs));

      // Also verify --aot when this Bun version supports it (Bun 1.5+).
      const help = execFileSync(bunBin, ['build', '--help'], { encoding: 'utf8' });
      const outputs = [outStandard, outPlugin];
      if (help.includes('--aot')) {
        const outAot = join(dir, `app-aot${ext}`);
        await execFileAsync(
          bunBin,
          ['build', '--compile', '--aot', `--outfile=${outAot}`, appPath],
          {
            cwd: dir,
          },
        );
        outputs.push(outAot);
      }

      // Remove node_modules before executing to prove omreq.node is genuinely embedded.
      rmSync(join(dir, 'node_modules'), { recursive: true, force: true });
      for (const bin of outputs) {
        const { stdout } = await execFileAsync(bin, [`${s.url}/echo`], {
          cwd: dir,
          encoding: 'utf8',
        });
        assert.deepEqual(JSON.parse(stdout.trim()), {
          status: 200,
          method: 'GET',
          nativeReady: true,
        });
      }
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
