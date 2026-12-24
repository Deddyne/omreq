// Audit fixes owned by the native core: redirect Location decoding (L-01),
// request-body headers on dropped bodies (L-02), profile validation of HTTP/2
// windows (L-15/P-03), TLS cipher/version consistency (L-17) and the shared
// transport-managed header rules (B-14).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fixture } from '../fixtures/server.mjs';
import { checkProfile, createClient } from '../packages/omreq/dist/index.mjs';
import { nativePackage } from './native-package.mjs';

const profileText = readFileSync(new URL('../profiles/neutral.json', import.meta.url), 'utf8');
const custom = (mutate) => {
  const p = JSON.parse(profileText);
  mutate(p);
  return p;
};

for (const tls of [false, true])
  test(`L-01: Location preserves raw path and query octets on ${tls ? 'H2' : 'H1'}`, async () => {
    const cases = new Map([
      ['/utf8', [Buffer.from('/café?q=é', 'utf8').toString('latin1'), '/caf%C3%A9?q=%C3%A9']],
      ['/latin1', ['/caf\xe9?q=\xff', '/caf%E9?q=%FF']],
      ['/mixed', ['/caf\xc3\xa9/\xe9?keep=%f0&q=\x80#fragment', '/caf%C3%A9/%E9?keep=%f0&q=%80']],
      ['/escaped', ['/caf%E9?keep=a%20b', '/caf%E9?keep=a%20b']],
    ]);
    const seen = [];
    const s = await fixture({
      tls,
      route(req, res) {
        seen.push(req.url);
        const item = cases.get(req.url);
        if (item) res.writeHead(302, { location: item[0] });
        res.end(item ? '' : 'ok');
        return true;
      },
    });
    const c = createClient({ ca: s.ca });
    try {
      for (const [path, [, expected]] of cases) {
        const res = await c.get(s.url + path);
        assert.equal(res.httpVersion, tls ? '2' : '1.1');
        assert.equal(res.url, s.url + expected);
        assert.equal(res.redirects[0].toUrl, s.url + expected);
        assert.equal(await res.text(), 'ok');
        assert.deepEqual(seen.splice(0), [path, expected]);
      }
    } finally {
      await c.close();
      await s.close();
    }
  });

test('L-02: a redirect that drops the body removes every request-body header', async () => {
  let final;
  const s = await fixture({
    route(req, res) {
      req.resume();
      if (req.url === '/see-other') {
        res.writeHead(303, { location: '/done' });
        res.end();
        return true;
      }
      if (req.url === '/done') {
        final = req.headers;
        res.end('ok');
        return true;
      }
      return false;
    },
  });
  const c = createClient();
  try {
    const response = await c.request(`${s.url}/see-other`, {
      method: 'POST',
      body: 'payload',
      headers: {
        'content-type': 'text/plain',
        'content-language': 'en',
        'content-location': '/doc',
        'content-encoding': 'identity',
        'x-kept': '1',
      },
    });
    await response.text();
    for (const name of [
      'content-type',
      'content-language',
      'content-location',
      'content-encoding',
      'content-length',
    ])
      assert.equal(final[name], undefined, name);
    assert.equal(final['x-kept'], '1');
  } finally {
    await c.close();
    await s.close();
  }
});

test('L-15/P-03: zero stream windows are rejected; custom profiles get an adaptive window', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(new URL('../packages/omreq/package.json', import.meta.url));
  const addon = require(nativePackage);
  for (const http2 of [
    { initialWindowSize: 0 },
    { settings: [{ name: 'initialWindowSize', value: 0 }] },
  ]) {
    const invalidProfile = custom((p) => {
      p.transport.http2 = http2;
    });
    await assert.rejects(checkProfile(invalidProfile), { code: 'ERR_PROFILE_INVALID' });
    assert.throws(() => addon.checkProfile(JSON.stringify(invalidProfile)), /ERR_PROFILE_INVALID/);
  }
  assert.throws(
    () =>
      createClient({
        profile: custom((p) => {
          p.transport.http2 = { initialWindowSize: 0 };
        }),
      }),
    { code: 'ERR_PROFILE_INVALID' },
  );
  const adaptive = await checkProfile(JSON.parse(profileText));
  assert.equal(adaptive.normalizedConfig.transport.http2.adaptiveWindow, true);
  const fixed = await checkProfile(
    custom((p) => {
      p.transport.http2 = { initialWindowSize: 1048576 };
    }),
  );
  assert.equal(fixed.normalizedConfig.transport.http2.adaptiveWindow, false);
  assert.equal(fixed.normalizedConfig.transport.http2.initialWindowSize, 1048576);
});

test('L-17: cipher suites must be negotiable within the TLS version range', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(new URL('../packages/omreq/package.json', import.meta.url));
  const addon = require(nativePackage);
  const tls13 = ['TLS_AES_128_GCM_SHA256'];
  const tls12 = ['TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256'];
  // BoringSSL needs a TLS 1.2 suite in any cipher list (TLS 1.3 suites only
  // order the fixed TLS 1.3 set), and a TLS 1.3-only range needs a 1.3 suite.
  for (const tls of [
    { cipherSuites: tls13 },
    { cipherSuites: tls13, maxVersion: '1.2' },
    { cipherSuites: tls13, minVersion: '1.3' },
    { cipherSuites: tls12, minVersion: '1.3' },
  ]) {
    const invalidProfile = custom((p) => {
      p.transport.tls = tls;
    });
    await assert.rejects(checkProfile(invalidProfile), { code: 'ERR_PROFILE_INVALID' });
    assert.throws(() => addon.checkProfile(JSON.stringify(invalidProfile)), /ERR_PROFILE_INVALID/);
  }
  for (const tls of [
    { cipherSuites: tls12 },
    { cipherSuites: tls12, maxVersion: '1.2' },
    { cipherSuites: [...tls13, ...tls12] },
    { cipherSuites: [...tls13, ...tls12], minVersion: '1.3' },
  ]) {
    const report = await checkProfile(
      custom((p) => {
        p.transport.tls = tls;
      }),
    );
    assert.equal(report.compatible, true);
  }
});

test('B-14: native profile and request header rules match the TypeScript layer', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(new URL('../packages/omreq/package.json', import.meta.url));
  const addon = require(nativePackage);
  const native = (mutate) => () => addon.checkProfile(JSON.stringify(custom(mutate)));
  for (const [name, value] of [
    ['keep-alive', 'timeout=5'],
    ['proxy-connection', 'keep-alive'],
    ['upgrade', 'h2c'],
    ['te', 'gzip'],
    ['cookie', 'a=1'],
  ])
    assert.throws(
      native((p) => {
        p.headers.push([name, value]);
      }),
      /forbidden header/,
      name,
    );
  assert.doesNotThrow(
    native((p) => {
      p.headers.push(['te', 'trailers']);
    }),
  );
  assert.throws(
    native((p) => {
      p.headers = Array.from({ length: 201 }, (_, i) => [`x-${i}`, 'v']);
    }),
  );
  assert.throws(
    native((p) => {
      p.headers = Array.from({ length: 9 }, (_, i) => [`x-${i}`, 'v'.repeat(8000)]);
    }),
    /65536 bytes/,
  );
});
