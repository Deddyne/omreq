import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from '../fixtures/server.mjs';
import { createClient } from '../packages/omreq/dist/index.mjs';

test('attempt limits: require non-negative integers on client and request', async () => {
  const c = createClient();
  try {
    for (const name of ['maxConnectAttempts', 'maxExtraHttpAttempts']) {
      for (const value of [false, -1, null, 0.5, Number.NaN, 2 ** 32, '1']) {
        assert.throws(() => createClient({ [name]: value }), { code: 'ERR_INVALID_ARGUMENT' });
        await assert.rejects(c.get('http://127.0.0.1:1', { [name]: value }), {
          code: 'ERR_INVALID_ARGUMENT',
        });
      }
    }
  } finally {
    await c.close();
  }
});

for (const tls of [false, true]) {
  test(`attempt limits: HTTP/${tls ? '2' : '1'} zero allows reuse, client and request limits are independent`, async () => {
    const s = await fixture({ tls, http2Only: tls });
    const c = createClient({ ca: s.ca, maxConnectAttempts: 0, maxExtraHttpAttempts: 0 });
    try {
      await assert.rejects(c.get(s.url), (e) => {
        assert.equal(e.code, 'ERR_ATTEMPT_LIMIT');
        assert.equal(e.phase, 'connect');
        assert.equal(e.diagnostics, undefined);
        return true;
      });
      assert.equal(s.stats.connections, 0);
      const first = await c.get(s.url, { maxConnectAttempts: 1, diagnostics: true });
      await first.bytes();
      assert.equal(first.diagnostics.connectionAttempts, 1);
      const second = await c.get(s.url, { diagnostics: true });
      await second.bytes();
      assert.equal(second.diagnostics.connectionAttempts, 0);
      assert.equal(second.diagnostics.httpAttempts, 1);
      assert.equal(s.stats.connections, 1);
      assert.equal(s.stats.requests, 2);
    } finally {
      await c.close();
      await s.close();
    }
  });
}

test('attempt limits: a refused dial cannot evict a reusable TCP connection', async () => {
  const a = await fixture();
  const b = await fixture();
  const c = createClient({ maxConnections: 1 });
  try {
    await (await c.get(a.url)).bytes();
    await assert.rejects(c.get(b.url, { maxConnectAttempts: 0 }), { code: 'ERR_ATTEMPT_LIMIT' });
    await (await c.get(a.url, { maxConnectAttempts: 0 })).bytes();
    assert.equal(a.stats.connections, 1);
    assert.equal(b.stats.connections, 0);
  } finally {
    await c.close();
    await a.close();
    await b.close();
  }
});

test('attempt limits: unsuccessful Happy Eyeballs candidates consume the same budget', async () => {
  const s = await fixture();
  const c = createClient({
    diagnostics: true,
    // The fixture listens only on IPv4. An unused 127.0.0.2 alias can time
    // out on macOS, so use IPv6 loopback for the refused first connection.
    resolve: { 'test.invalid': ['::1', '127.0.0.1'] },
  });
  const url = s.url.replace('127.0.0.1', 'test.invalid');
  try {
    await assert.rejects(c.get(url, { maxConnectAttempts: 1 }), (e) => {
      assert.equal(e.code, 'ERR_ATTEMPT_LIMIT');
      assert.equal(e.phase, 'connect');
      assert.equal(e.diagnostics.tcpAttempts, 1);
      assert.equal(e.diagnostics.httpAttempts, 0);
      return true;
    });
    assert.equal(s.stats.connections, 0);
    assert.equal(s.stats.requests, 0);
    const res = await c.get(url, { maxConnectAttempts: 2 });
    assert.equal(res.diagnostics.connectionAttempts, 2);
    assert.equal(res.diagnostics.httpAttempts, 1);
    await res.bytes();
    assert.equal(s.stats.connections, 1);
    assert.equal(s.stats.requests, 1);
  } finally {
    await c.close();
    await s.close();
  }
});

test('attempt limits: a redirect uses the same dial budget and a separate first submission', async () => {
  const dest = await fixture();
  const origin = await fixture({
    route(_req, res) {
      res.writeHead(302, { location: dest.url });
      res.end();
      return true;
    },
  });
  const c = createClient({ maxExtraHttpAttempts: 0, diagnostics: true });
  try {
    await assert.rejects(c.get(origin.url, { maxConnectAttempts: 1 }), (e) => {
      assert.equal(e.code, 'ERR_ATTEMPT_LIMIT');
      assert.equal(e.diagnostics.redirects, 1);
      assert.equal(e.diagnostics.httpAttempts, 1);
      assert.equal(e.diagnostics.extraHttpAttempts, 0);
      return true;
    });
    assert.equal(dest.stats.requests, 0);
    const answer = await c.get(origin.url, { maxConnectAttempts: 2 });
    await answer.bytes();
    assert.equal(answer.diagnostics.httpAttempts, 2);
    assert.equal(answer.diagnostics.extraHttpAttempts, 0);
    assert.equal(answer.diagnostics.redirects, 1);
    assert.equal(dest.stats.requests, 1);
  } finally {
    await c.close();
    await origin.close();
    await dest.close();
  }
});
