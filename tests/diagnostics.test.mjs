import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from '../fixtures/server.mjs';
import { createClient } from '../packages/omreq/dist/index.mjs';

test('diagnostics: off by default, validated before admission', async () => {
  const s = await fixture();
  const c = createClient();
  try {
    assert.throws(() => createClient({ diagnostics: 'on' }), { code: 'ERR_INVALID_ARGUMENT' });
    await assert.rejects(c.get(s.url, { diagnostics: 1 }), { code: 'ERR_INVALID_ARGUMENT' });
    const response = await c.get(s.url);
    assert.equal(response.diagnostics, undefined);
    await response.bytes();
    await assert.rejects(
      c.get(`${s.url}/headers-wait`, { timeouts: { headersMs: 60 } }),
      (e) => e.code === 'ERR_TIMEOUT' && e.diagnostics === undefined,
    );
    assert.equal(s.stats.requests, 2);
  } finally {
    await c.close();
    await s.close();
  }
});

for (const tls of [false, true]) {
  const protocol = tls ? 'http2' : 'http1';
  test(`diagnostics: ${protocol} counts actual submissions, reuse and redirects, omits secrets`, async () => {
    const s = await fixture({
      tls,
      http2Only: tls,
      route(req, res) {
        if (req.url.startsWith('/private')) {
          res.writeHead(303, {
            location: '/echo?private=redirect',
            'set-cookie': 'private=cookie',
          });
          res.end();
          return true;
        }
      },
    });
    const c = createClient({ diagnostics: true, ca: s.ca });
    try {
      const res = await c.post(`${s.url}/private?private=query`, {
        body: 'private=body',
        headers: { Authorization: 'Bearer private=auth', Cookie: 'private=cookie' },
      });
      await res.bytes();
      const d = res.diagnostics;
      assert.equal(d.connectionAttempts, 1);
      assert.equal(d.tcpAttempts, 1);
      assert.equal(d.quicAttempts, 0);
      assert.equal(d.httpAttempts, 2);
      assert.deepEqual(d.protocols, [protocol, protocol]);
      assert.equal(d.extraHttpAttempts, 0);
      assert.equal(d.redirects, 1);
      assert.deepEqual(d.fallbackReasons, []);
      assert.equal(s.stats.requests, 2);
      assert.equal(s.stats.connections, 1);
      assert(d.timings.queueMs >= 0);
      assert(d.timings.tcpConnectMs >= 0);
      assert(d.timings.firstSendMs >= d.timings.tcpConnectMs);
      assert(d.timings.headersMs >= d.timings.firstSendMs);
      assert(d.timings.elapsedMs >= d.timings.headersMs);
      for (const part of [d, d.timings, d.protocols, d.fallbackReasons])
        assert(Object.isFrozen(part));
      assert.doesNotMatch(JSON.stringify(d), /private|127\.0\.0\.1|cookie|bearer|\/echo/i);
      const next = await c.get(s.url);
      await next.bytes();
      assert.equal(next.diagnostics.connectionAttempts, 0);
      assert.equal(next.diagnostics.httpAttempts, 1);
      assert.equal('tcpConnectMs' in next.diagnostics.timings, false);
      assert.equal('quicConnectMs' in next.diagnostics.timings, false);
      const quiet = await c.get(s.url, { diagnostics: false });
      assert.equal(quiet.diagnostics, undefined);
      await quiet.bytes();
    } finally {
      await c.close();
      await s.close();
    }
  });
}

test('diagnostics: TCP address candidates count separately under one shared reservation', async () => {
  const s = await fixture();
  const c = createClient({
    diagnostics: true,
    maxConnections: 1,
    resolve: { 'test.invalid': ['127.0.0.2', '127.0.0.1'] },
  });
  try {
    const response = await c.get(s.url.replace('127.0.0.1', 'test.invalid'));
    await response.bytes();
    assert.equal(response.diagnostics.tcpAttempts, 2);
    assert.equal(response.diagnostics.httpAttempts, 1);
    assert.equal(s.stats.connections, 1);
  } finally {
    await c.close();
    await s.close();
  }
});

test('diagnostics: queued timeout and an aborted request with headers outstanding', async () => {
  const s = await fixture();
  const c = createClient({ maxActiveOperations: 1, diagnostics: true });
  const controller = new AbortController();
  try {
    const ready = s.wait('/headers-wait');
    const request = c.get(`${s.url}/headers-wait`, { signal: controller.signal });
    void request.catch(() => {});
    await ready;
    await assert.rejects(c.get(s.url, { timeouts: { queueMs: 80 } }), (e) => {
      assert.equal(e.code, 'ERR_TIMEOUT');
      assert.equal(e.diagnostics.connectionAttempts, 0);
      assert.equal(e.diagnostics.httpAttempts, 0);
      assert(e.diagnostics.timings.queueMs > 0);
      assert.equal('firstSendMs' in e.diagnostics.timings, false);
      return true;
    });
    controller.abort('private=abort');
    await assert.rejects(request, (e) => {
      assert.equal(e.code, 'ERR_ABORTED');
      assert.equal(e.cause, 'private=abort');
      assert.equal(e.diagnostics.httpAttempts, 1);
      assert.equal(e.diagnostics.connectionAttempts, 1);
      assert.equal('headersMs' in e.diagnostics.timings, false);
      assert.doesNotMatch(JSON.stringify(e.diagnostics), /private/);
      return true;
    });
    assert.equal(s.stats.requests, 1);
  } finally {
    controller.abort();
    await c.close();
    await s.close();
  }
});

test('diagnostics: TLS failure, buffered limit and streamed body timeout preserve the snapshot', async () => {
  const s = await fixture({ tls: true });
  const untrusted = createClient();
  const c = createClient({ ca: s.ca });
  try {
    await assert.rejects(untrusted.get(s.url, { diagnostics: true }), (e) => {
      assert.equal(e.code, 'ERR_TLS');
      assert.equal(e.diagnostics.tcpAttempts, 1);
      assert.equal(e.diagnostics.httpAttempts, 0);
      return true;
    });
    const buffered = await c.get(`${s.url}/echo`, { diagnostics: true });
    await assert.rejects(
      buffered.bytes({ maxBytes: 1 }),
      (e) => e.code === 'ERR_RESOURCE_LIMIT' && e.diagnostics === buffered.diagnostics,
    );
    const slow = await c.get(`${s.url}/slow`, { diagnostics: true, timeouts: { bodyIdleMs: 70 } });
    await assert.rejects(
      slow.bytes(),
      (e) => e.code === 'ERR_TIMEOUT' && !!e.diagnostics && e.diagnostics === slow.diagnostics,
    );
  } finally {
    await c.close();
    await untrusted.close();
    await s.close();
  }
});
