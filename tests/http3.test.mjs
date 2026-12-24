import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import https from 'node:https';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { clientDatagrams, summarizeHttp3 } from '../fixtures/http3-compare.mjs';
import { http3WireFixture } from '../fixtures/http3-wire.mjs';
import { parseFrames } from '../fixtures/qpack.mjs';
import { createClient, defineProfile } from '../packages/omreq/dist/index.mjs';
import {
  chromeProfiles,
  latestChrome,
  readProfileText,
  referenceUrl,
} from '../scripts/profile-catalog.mjs';

const input = (entry = latestChrome(), version) => {
  const profile = JSON.parse(readProfileText(entry));
  if (version) profile.transport.httpVersion = version;
  return profile;
};
const only = (entry) => defineProfile(input(entry, '3'));
const local = { resolve: { localhost: '127.0.0.1' } };
const connections = (fixture) => fixture.events.filter((e) => e.event === 'connection').length;

/** A TCP HTTPS origin on the fixture's certificate that advertises `altSvc`. */
async function tcpOrigin(fixture, altSvc, delayMs = 0) {
  const requests = [];
  const server = https.createServer({ cert: fixture.ca, key: fixture.key }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, path: req.url, body: Buffer.concat(chunks).toString() });
    if (delayMs && req.url === '/delayed') await delay(delayMs);
    res.setHeader('alt-svc', altSvc);
    res.end(`tcp ${req.url}`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    requests,
    url: `https://localhost:${server.address().port}`,
    close: () =>
      new Promise((resolve) => server.close(resolve)).finally(() => server.closeAllConnections()),
  };
}

for (const entry of chromeProfiles().filter((e) =>
  existsSync(referenceUrl(e, 'http3-capture.json')),
)) {
  test(`G1 ${entry.name}: QUIC Initial, control stream and QPACK headers match Chrome`, async () => {
    const reference = JSON.parse(readFileSync(referenceUrl(entry, 'http3-capture.json'), 'utf8'));
    const fixture = await http3WireFixture();
    const c = createClient({
      profile: only(entry),
      ca: fixture.ca,
      trustStore: 'chromium',
      ...local,
    });
    const paths = ['/probe', '/probe?reuse=1'];
    try {
      for (const path of paths) {
        const res = await c.get(`${fixture.url}${path}`);
        assert.equal(res.httpVersion, '3');
        await res.bytes();
      }
      assert.equal(c.getStats().http3Connections, 1);
      await fixture.waitFor((e) => e.event === 'fin' && e.kind === 'request' && e.stream === 1);
      // Wait for the control stream task to finish emitting all PRIORITY_UPDATE frames.
      const expectedPriorityUpdates = reference.control.filter(
        (f) => f.type === 'priority_update',
      ).length;
      if (expectedPriorityUpdates > 0) {
        await fixture.waitFor(() => {
          try {
            const summary = summarizeHttp3(
              { events: fixture.events, datagrams: clientDatagrams(fixture.datagrams) },
              0,
              paths,
            );
            return (
              summary.control.filter((f) => f.type === 'priority_update').length >=
              expectedPriorityUpdates
            );
          } catch {
            return false;
          }
        });
      }
      const actual = summarizeHttp3(
        { events: fixture.events, datagrams: clientDatagrams(fixture.datagrams) },
        0,
        paths,
      );
      assert.deepEqual(actual.initial, reference.initial);
      assert.deepEqual(actual.uniStreams, reference.uniStreams);
      assert.deepEqual(actual.control, reference.control);
      // The fixture port changes per run, so the exact bytes differ only inside :authority;
      // the decoded fields keep every representation and Huffman choice.
      const fields = (requests) => requests.map(({ headersHex: _, ...r }) => r);
      assert.deepEqual(fields(actual.requests), fields(reference.requests));
    } finally {
      await c.close();
      await fixture.close();
    }
  });
}

test('HTTP/3: GET and POST over one QUIC connection', async () => {
  const fixture = await http3WireFixture();
  const c = createClient({ profile: only(), ca: fixture.ca, ...local });
  try {
    const get = await c.get(`${fixture.url}/probe`);
    assert.equal(get.status, 200);
    assert.equal(get.httpVersion, '3');
    assert.equal(get.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(await get.text(), /omreq h3 fixture/);

    const body = 'x'.repeat(100_000);
    const post = await c.post(`${fixture.url}/upload`, {
      body,
      headers: { cookie: 'a=1; b=2', 'content-type': 'text/plain' },
    });
    assert.equal(post.status, 200);
    assert.equal(post.httpVersion, '3');
    await post.bytes();
    assert.equal(connections(fixture), 1);
    assert.equal(c.getStats().http3Connections, 1);

    await fixture.waitFor((e) => e.event === 'fin' && e.kind === 'request' && e.stream === 1);
    const [, upload] = summarizeHttp3(
      { events: fixture.events, datagrams: clientDatagrams(fixture.datagrams) },
      0,
      ['/probe', '/upload'],
    ).requests;
    assert.equal(upload.body, body.length);
    const field = (name) => upload.fields.filter((f) => f.name === name).map((f) => f.value);
    assert.deepEqual(field(':method'), ['POST']);
    assert.deepEqual(field('content-length'), [String(body.length)]);
    // Chrome splits the cookie into crumbs for QPACK.
    assert.deepEqual(field('cookie'), ['a=1', 'b=2']);
  } finally {
    await c.close();
    await fixture.close();
  }
});

test('HTTP/3: QPACK dynamic table entries from the encoder stream decode', async () => {
  // The encoder stream's instructions arrive with its stream type; every new connection
  // races them against the response HEADERS that reference them.
  const fixture = await http3WireFixture({ qpackDynamic: true });
  try {
    for (let i = 0; i < 10; i++) {
      const c = createClient({
        profile: only(),
        ca: fixture.ca,
        timeouts: { totalMs: 5000 },
        ...local,
      });
      try {
        const res = await c.get(`${fixture.url}/dynamic`);
        assert.equal(res.headers.get('x-dynamic'), 'yes');
        await res.bytes();
      } finally {
        await c.close();
      }
    }
  } finally {
    await fixture.close();
  }
});

test('HTTP/3 limits: zero dials permits existing TCP or QUIC without marking the origin broken', async () => {
  const fixture = await http3WireFixture();
  const origin = await tcpOrigin(fixture, `h3=":${fixture.port}"; ma=60`);
  const c = createClient({ ca: fixture.ca, ...local, diagnostics: true });
  try {
    await (await c.get(`${origin.url}/announce`)).bytes();
    const pooled = await c.post(`${origin.url}/pooled`, {
      body: 'one',
      maxConnectAttempts: 0,
      maxExtraHttpAttempts: 0,
    });
    await pooled.bytes();
    assert.deepEqual(pooled.diagnostics.fallbackReasons, ['h3-connect-limit']);
    assert.equal(pooled.diagnostics.connectionAttempts, 0);
    assert.equal(pooled.diagnostics.httpAttempts, 1);
    assert.equal(connections(fixture), 0);
    assert.equal(origin.requests.at(-1).body, 'one');
    const fresh = await c.get(`${origin.url}/quic`, { maxConnectAttempts: 1 });
    assert.equal(fresh.httpVersion, '3');
    await fresh.bytes();
    const reused = await c.get(`${origin.url}/reuse`, { maxConnectAttempts: 0 });
    assert.equal(reused.httpVersion, '3');
    assert.equal(reused.diagnostics.connectionAttempts, 0);
    await reused.bytes();
    assert.equal(connections(fixture), 1);
  } finally {
    await c.close();
    await origin.close();
    await fixture.close();
  }
});

test('HTTP/3 limits: strict mode spends a dial on each address but never sends over budget', async () => {
  const fixture = await http3WireFixture();
  const c = createClient({
    profile: only(),
    ca: fixture.ca,
    resolve: { localhost: ['127.0.0.2', '127.0.0.1'] },
    diagnostics: true,
    connectMs: 1100,
  });
  try {
    for (const maxConnectAttempts of [0, 1]) {
      await assert.rejects(c.get(fixture.url, { maxConnectAttempts }), (e) => {
        assert.equal(e.code, 'ERR_ATTEMPT_LIMIT');
        assert.equal(e.phase, 'connect');
        assert.equal(e.diagnostics.quicAttempts, maxConnectAttempts);
        assert.equal(e.diagnostics.httpAttempts, 0);
        return true;
      });
      assert.equal(connections(fixture), 0);
    }
    const r = await c.get(fixture.url, { maxConnectAttempts: 2 });
    assert.equal(r.httpVersion, '3');
    assert.equal(r.diagnostics.quicAttempts, 2);
    await r.bytes();
  } finally {
    await c.close();
    await fixture.close();
  }
});

for (const [reject, method, limit, code] of [
  ['stream', 'POST', 0, 'ERR_ATTEMPT_LIMIT'],
  ['connection', 'PUT', 0, 'ERR_ATTEMPT_LIMIT'],
  ['connection', 'POST', 10, 'ERR_DELIVERY_UNKNOWN'],
  ['stream', 'POST', 1, undefined],
]) {
  test(`HTTP/3 limits: ${reject} ${method} with ${limit} extra submissions`, async () => {
    const fixture = await http3WireFixture({ reject });
    const origin = await tcpOrigin(fixture, `h3=":${fixture.port}"; ma=60`);
    const c = createClient({
      ca: fixture.ca,
      ...local,
      diagnostics: true,
      maxExtraHttpAttempts: 0,
    });
    try {
      await (await c.get(`${origin.url}/announce`)).bytes();
      const request = c.request(`${origin.url}/operation`, {
        method,
        body: 'data',
        maxExtraHttpAttempts: limit,
      });
      if (code) {
        await assert.rejects(request, (e) => {
          assert.equal(e.code, code);
          assert.equal(e.phase, 'headers');
          assert.deepEqual(e.diagnostics.protocols, ['http3']);
          assert.equal(e.diagnostics.extraHttpAttempts, 0);
          return true;
        });
      } else {
        const r = await request;
        assert.equal(r.diagnostics.extraHttpAttempts, 1);
        assert.deepEqual(r.diagnostics.protocols, ['http3', 'http1']);
        await r.bytes();
      }
      assert.equal(receivedBody(fixture), 'data');
      assert.equal(origin.requests.filter((r) => r.path === '/operation').length, code ? 0 : 1);
    } finally {
      await c.close();
      await origin.close();
      await fixture.close();
    }
  });
}

test('HTTP/3: Alt-Svc moves later requests to QUIC', async () => {
  const fixture = await http3WireFixture();
  const origin = await tcpOrigin(fixture, `h3=":${fixture.port}"; ma=60`);
  const c = createClient({ ca: fixture.ca, ...local });
  try {
    const first = await c.get(`${origin.url}/first`);
    assert.notEqual(first.httpVersion, '3');
    assert.equal(await first.text(), 'tcp /first');
    const second = await c.get(`${origin.url}/second`);
    assert.equal(second.httpVersion, '3');
    assert.match(await second.text(), /omreq h3 fixture/);
    assert.equal(c.getStats().http3Connections, 1);
  } finally {
    await c.close();
    await origin.close();
    await fixture.close();
  }
});

for (const leading of [
  ['127.0.0.2', '127.0.0.3', '127.0.0.4', '127.0.0.5'],
  ['::1', '127.0.0.2', '127.0.0.3', '127.0.0.4'],
]) {
  test(`HTTP/3 address list: reaches the fifth pin after ${leading[0]} within one budget`, async () => {
    const fixture = await http3WireFixture();
    const client = createClient({
      ca: fixture.ca,
      profile: only(),
      maxConnections: 1,
      connectMs: 2200,
      resolve: { localhost: [...leading, '127.0.0.1'] },
      diagnostics: true,
      timeouts: { totalMs: 3500 },
    });
    try {
      const r = await client.get(fixture.url);
      assert.equal(r.httpVersion, '3');
      assert.equal(r.diagnostics.quicAttempts, 5);
      assert.equal(r.diagnostics.connectionAttempts, 5);
      assert.equal(r.diagnostics.httpAttempts, 1);
      await r.bytes();
      const reused = await client.get(fixture.url);
      assert.equal(reused.diagnostics.connectionAttempts, 0);
      assert.equal('quicConnectMs' in reused.diagnostics.timings, false);
      await reused.bytes();
      assert.equal(connections(fixture), 1);
    } finally {
      await client.close();
      await fixture.close();
    }
  });
}
test('HTTP/3 address list: aborting strict mode stops later addresses', async () => {
  const fixture = await http3WireFixture();
  const c = createClient({
    profile: only(),
    ca: fixture.ca,
    connectMs: 1000,
    resolve: { localhost: ['127.0.0.2', '127.0.0.1'] },
  });
  try {
    const ctrl = new AbortController();
    const request = c.get(fixture.url, { signal: ctrl.signal });
    const result = assert.rejects(request, { code: 'ERR_ABORTED' });
    await delay(60);
    ctrl.abort();
    await result;
    await delay(650);
    assert.equal(fixture.datagrams.length, 0);
  } finally {
    await c.close();
    await fixture.close();
  }
});
test('HTTP/3 address list: unavailable addresses share a connect deadline', async () => {
  const sink = dgram.createSocket('udp4');
  sink.bind(0, '127.0.0.1');
  await once(sink, 'listening');
  const c = createClient({
    profile: only(),
    connectMs: 400,
    maxConnections: 1,
    resolve: { localhost: ['127.0.0.1', '127.0.0.2', '127.0.0.3'] },
    timeouts: { totalMs: 2000 },
  });
  try {
    await assert.rejects(c.get(`https://localhost:${sink.address().port}`), {
      code: 'ERR_TIMEOUT',
      phase: 'connect',
    });
    assert.equal(c.getStats().http3Connections, 0);
  } finally {
    await c.close();
    sink.close();
  }
});

test('HTTP/3: a failed QUIC handshake falls back to TCP and is not retried', async () => {
  const fixture = await http3WireFixture();
  // A UDP port that swallows datagrams: the handshake can only time out.
  const sink = dgram.createSocket('udp4');
  sink.bind(0, '127.0.0.1');
  await once(sink, 'listening');
  const origin = await tcpOrigin(fixture, `h3=":${sink.address().port}"; ma=60`);
  const c = createClient({ ca: fixture.ca, connectMs: 500, ...local });
  try {
    assert.notEqual((await c.get(`${origin.url}/a`)).httpVersion, '3');
    const started = Date.now();
    let pulls = 0;
    const body = (async function* () {
      pulls++;
      yield Buffer.from('once');
    })();
    const fallback = await c.post(`${origin.url}/b`, { body, diagnostics: true });
    assert.equal(pulls, 1);
    assert.deepEqual(fallback.diagnostics.fallbackReasons, ['h3-connect-failed']);
    assert.equal(fallback.diagnostics.quicAttempts, 1);
    assert.equal(fallback.diagnostics.httpAttempts, 1);
    assert.deepEqual(fallback.diagnostics.protocols, ['http1']);
    assert.deepEqual(origin.requests.at(-1), { method: 'POST', path: '/b', body: 'once' });
    assert.notEqual(fallback.httpVersion, '3');
    assert.equal(await fallback.text(), 'tcp /b');
    assert(Date.now() - started < 5000);
    // The origin is marked broken: the next request goes straight to TCP.
    const quick = Date.now();
    assert.notEqual((await c.get(`${origin.url}/c`)).httpVersion, '3');
    assert(Date.now() - quick < 400, 'broken HTTP/3 was retried');
    assert.equal(c.getStats().http3Connections, 0);
  } finally {
    await c.close();
    sink.close();
    await origin.close();
    await fixture.close();
  }
});

test('HTTP/3: fallback spends the remaining headers budget', async () => {
  const fixture = await http3WireFixture();
  const sink = dgram.createSocket('udp4');
  sink.bind(0, '127.0.0.1');
  await once(sink, 'listening');
  const origin = await tcpOrigin(fixture, `h3=":${sink.address().port}"; ma=60`, 400);
  const c = createClient({ ca: fixture.ca, connectMs: 400, ...local });
  try {
    await (await c.get(`${origin.url}/a`)).bytes();
    await assert.rejects(c.get(`${origin.url}/delayed`, { timeouts: { headersMs: 650 } }), {
      code: 'ERR_TIMEOUT',
      phase: 'headers',
    });
    assert.equal(origin.requests.at(-1).path, '/delayed');
  } finally {
    await c.close();
    sink.close();
    await origin.close();
    await fixture.close();
  }
});

test('HTTP/3: requests waiting on a failing handshake do not repeat it', async () => {
  const fixture = await http3WireFixture();
  const sink = dgram.createSocket('udp4');
  sink.bind(0, '127.0.0.1');
  await once(sink, 'listening');
  const origin = await tcpOrigin(fixture, `h3=":${sink.address().port}"; ma=60`);
  const c = createClient({ ca: fixture.ca, connectMs: 500, ...local });
  try {
    await (await c.get(`${origin.url}/a`)).bytes();
    const started = Date.now();
    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, i) => c.get(`${origin.url}/p${i}`)),
    );
    for (const res of responses) {
      assert.notEqual(res.httpVersion, '3');
      await res.bytes();
    }
    // One 500 ms handshake for all of them, not one each.
    assert(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
  } finally {
    await c.close();
    sink.close();
    await origin.close();
    await fixture.close();
  }
});

test('HTTP/3: a handshake outlives an abandoned request and still marks the origin', async () => {
  const fixture = await http3WireFixture();
  const sink = dgram.createSocket('udp4');
  sink.bind(0, '127.0.0.1');
  await once(sink, 'listening');
  const origin = await tcpOrigin(fixture, `h3=":${sink.address().port}"; ma=60`);
  // The headers deadline ends each request before the 1 s handshake budget does.
  const c = createClient({ ca: fixture.ca, connectMs: 1000, ...local });
  try {
    await (await c.get(`${origin.url}/a`)).bytes();
    await assert.rejects(c.get(`${origin.url}/b`, { timeouts: { headersMs: 200 } }), {
      code: 'ERR_TIMEOUT',
    });
    await new Promise((r) => setTimeout(r, 1200));
    const quick = Date.now();
    const res = await c.get(`${origin.url}/c`, { timeouts: { headersMs: 400 } });
    assert.notEqual(res.httpVersion, '3');
    assert.equal(await res.text(), 'tcp /c');
    assert(Date.now() - quick < 400);
  } finally {
    await c.close();
    sink.close();
    await origin.close();
    await fixture.close();
  }
});

function receivedBody(fixture) {
  const data = Buffer.concat(
    fixture.events
      .filter((e) => e.event === 'request' && e.connection === 0 && e.stream === 0)
      .map((e) => Buffer.from(e.data, 'hex')),
  );
  return Buffer.concat(
    parseFrames(data)
      .frames.filter((f) => f.type === 0)
      .map((f) => f.payload),
  ).toString();
}

// Each failure happens after the server has read the complete request. Only the
// explicit stream refusal guarantees the application didn't process it.
for (const [reject, method, source, expected] of [
  ['stream', 'POST', 'bytes', 'fallback'],
  ['stream', 'POST', 'blob', 'fallback'],
  ['stream', 'POST', 'stream', 'ERR_HTTP_PROTOCOL'],
  ['connection', 'GET', 'none', 'fallback'],
  ['partial', 'GET', 'none', 'ERR_HTTP_PROTOCOL'],
  ['connection', 'PUT', 'bytes', 'fallback'],
  ['connection', 'PUT', 'stream', 'ERR_HTTP_PROTOCOL'],
  ['connection', 'POST', 'bytes', 'ERR_DELIVERY_UNKNOWN'],
  ['connection', 'POST', 'stream', 'ERR_DELIVERY_UNKNOWN'],
  ['connection', 'POST', 'none', 'ERR_DELIVERY_UNKNOWN'],
  ['connection', 'POST', 'blob', 'ERR_DELIVERY_UNKNOWN'],
  ['connection', 'PATCH', 'bytes', 'ERR_DELIVERY_UNKNOWN'],
  ['connection', 'CUSTOM', 'bytes', 'ERR_DELIVERY_UNKNOWN'],
]) {
  test(`HTTP/3: ${reject} after ${method} (${source}) gives ${expected}`, async () => {
    const fixture = await http3WireFixture({ reject });
    const origin = await tcpOrigin(fixture, `h3=":${fixture.port}"; ma=60`);
    const c = createClient({ ca: fixture.ca, ...local });
    let pulls = 0;
    const body =
      source === 'none'
        ? undefined
        : source === 'blob'
          ? new Blob(['payload'])
          : source === 'stream'
            ? (async function* () {
                pulls++;
                yield Buffer.from('payload');
              })()
            : 'payload';
    try {
      await (await c.get(`${origin.url}/a`)).bytes();
      const pending = c.request(`${origin.url}/b`, {
        method,
        body,
        diagnostics: true,
        headers: { 'idempotency-key': 'test' },
      });
      if (expected === 'fallback') {
        const res = await pending;
        assert.equal(res.diagnostics.quicAttempts, 1);
        assert.equal(res.diagnostics.httpAttempts, 2);
        assert.equal(res.diagnostics.extraHttpAttempts, 1);
        assert.deepEqual(res.diagnostics.protocols, ['http3', 'http1']);
        assert.deepEqual(res.diagnostics.fallbackReasons, [
          reject === 'stream' ? 'h3-rejected' : 'h3-idempotent',
        ]);
        assert(res.diagnostics.timings.quicConnectMs >= 0);
        assert.equal(res.httpVersion, '1.1');
        assert.equal(await res.text(), 'tcp /b');
      } else {
        await assert.rejects(pending, (error) => {
          assert.equal(error.code, expected);
          assert.equal(error.phase, 'headers');
          assert.equal(error.diagnostics.httpAttempts, 1);
          assert.equal(error.diagnostics.extraHttpAttempts, 0);
          assert.deepEqual(error.diagnostics.protocols, ['http3']);
          assert.deepEqual(error.diagnostics.fallbackReasons, []);
          return true;
        });
      }
      await fixture.waitFor((e) => e.event === 'fin' && e.kind === 'request');
      const sent = source === 'none' ? '' : 'payload';
      assert.equal(receivedBody(fixture), sent);
      assert.equal(pulls, source === 'stream' ? 1 : 0);
      assert.deepEqual(
        origin.requests.filter((r) => r.path === '/b'),
        expected === 'fallback' ? [{ method, path: '/b', body: sent }] : [],
      );
      if (expected === 'fallback') {
        const next = await c.get(`${origin.url}/c`);
        assert.equal(next.httpVersion, '1.1');
        await next.bytes();
      }
      assert.equal(
        fixture.events.filter((e) => e.event === 'fin' && e.kind === 'request').length,
        1,
      );
    } finally {
      await c.close();
      await origin.close();
      await fixture.close();
    }
  });
}

for (const cap of [1, 2]) {
  test(`HTTP/3 pool: auto protects an active POST at capacity ${cap}`, async () => {
    const fixture = await http3WireFixture({ delayMs: 160 });
    const first = await tcpOrigin(fixture, `h3=":${fixture.port}"; ma=60`);
    const second = await tcpOrigin(fixture, `h3=":${fixture.port}"; ma=60`);
    const client = createClient({
      ca: fixture.ca,
      ...local,
      maxConnections: cap,
      maxConnectionsPerOrigin: 1,
    });
    try {
      for (const origin of [first, second])
        await (await client.get(`${origin.url}/announce`)).bytes();
      const a = client.post(`${first.url}/order`, { body: 'single' });
      void a.catch(() => {});
      await fixture.waitFor((e) => e.event === 'fin' && e.kind === 'request');
      const b = client.get(`${second.url}/other`, { diagnostics: true });
      const replies = await Promise.all([a, b]);
      assert.deepEqual(
        replies.map((r) => r.httpVersion),
        ['3', cap === 1 ? '1.1' : '3'],
      );
      await Promise.all(replies.map((r) => r.bytes()));
      assert.deepEqual(replies[1].diagnostics.fallbackReasons, cap === 1 ? ['h3-capacity'] : []);
      assert.equal(replies[1].diagnostics.httpAttempts, 1);
      assert.equal(receivedBody(fixture), 'single');
      assert.equal(first.requests.filter((r) => r.method === 'POST').length, 0);
      // Choosing TCP under local pressure must not mark the second origin broken.
      const next = await client.get(`${second.url}/after`);
      assert.equal(next.httpVersion, '3');
      await next.bytes();
      assert.ok(client.getStats().http3Connections <= cap);
    } finally {
      await client.close();
      await Promise.all([first.close(), second.close(), fixture.close()]);
    }
  });
}

function strictPair(fixture) {
  const c = createClient({
    profile: only(),
    ca: fixture.ca,
    resolve: { localhost: '127.0.0.1', 'second.localhost': '127.0.0.1' },
    maxConnections: 1,
    maxConnectionsPerOrigin: 1,
    timeouts: { totalMs: 4500 },
  });
  return { c, a: fixture.url, b: fixture.url.replace('localhost', 'second.localhost') };
}

test('HTTP/3 limits: a refused dial cannot evict a reusable QUIC connection', async () => {
  const fixture = await http3WireFixture();
  const { c, a, b } = strictPair(fixture);
  try {
    await (await c.get(a)).bytes();
    await assert.rejects(c.get(b, { maxConnectAttempts: 0 }), { code: 'ERR_ATTEMPT_LIMIT' });
    await (await c.get(a, { maxConnectAttempts: 0 })).bytes();
    assert.equal(connections(fixture), 1);
  } finally {
    await c.close();
    await fixture.close();
  }
});

for (const simultaneous of [true, false]) {
  test(`HTTP/3 pool: strict capacity during ${simultaneous ? 'parallel handshakes' : 'overlapping requests'}`, async () => {
    const fixture = await http3WireFixture({ delayMs: 160 });
    const { c, a, b } = strictPair(fixture);
    try {
      const run = async (url) => {
        const r = await c.get(url);
        assert.equal(r.httpVersion, '3');
        await r.bytes();
      };
      const first = run(a);
      void first.catch(() => {});
      if (!simultaneous) await fixture.waitFor((e) => e.event === 'fin' && e.kind === 'request');
      const both = Promise.all([first, run(b)]);
      void both.catch(() => {});
      await fixture.waitFor((e) => e.event === 'fin' && e.kind === 'request');
      await delay(45);
      assert.equal(c.getStats().http3Connections, 1);
      assert.equal(connections(fixture), 1);
      await both;
      assert.equal(connections(fixture), 2);
    } finally {
      await c.close();
      await fixture.close();
    }
  });
}

for (const reason of ['abort', 'timeout', 'close', 'dispose']) {
  test(`HTTP/3 pool: strict waiter releases on ${reason}`, async () => {
    const fixture = await http3WireFixture({ largeBody: true });
    const { c, a, b } = strictPair(fixture);
    try {
      const held = await c.get(`${a}/held`);
      await c.evictIdleConnections();
      assert.equal(c.getStats().http3Connections, 1);
      const ctrl = new AbortController();
      const pending = c.get(`${b}/waiting`, {
        signal: ctrl.signal,
        timeouts: { headersMs: reason === 'timeout' ? 180 : 2500 },
      });
      void pending.catch(() => {});
      await delay(40);
      assert.equal(connections(fixture), 1);
      if (reason === 'dispose') {
        await held.dispose();
        await (await pending).bytes();
        assert.equal(connections(fixture), 2);
      } else {
        const rejected = assert.rejects(pending, {
          code:
            reason === 'abort'
              ? 'ERR_ABORTED'
              : reason === 'timeout'
                ? 'ERR_TIMEOUT'
                : 'ERR_CLIENT_CLOSED',
        });
        if (reason === 'abort') ctrl.abort();
        if (reason === 'close') await c.close();
        await rejected;
        if (reason !== 'close') {
          await held.bytes();
          assert.equal(connections(fixture), 1);
          await (await c.get(`${b}/next`)).bytes();
        }
      }
    } finally {
      await c.close();
      assert.equal(c.getStats().http3Connections, 0);
      await fixture.close();
    }
  });
}

test('HTTP/3: strict mode reports a refused request', async () => {
  const fixture = await http3WireFixture({ reject: 'stream' });
  const c = createClient({ profile: only(), ca: fixture.ca, ...local });
  try {
    await assert.rejects(c.get(`${fixture.url}/x`), (error) => /rejected/.test(error.message));
  } finally {
    await c.close();
    await fixture.close();
  }
});

test('HTTP/3: http3: false keeps Alt-Svc origins on TCP', async () => {
  const fixture = await http3WireFixture();
  const origin = await tcpOrigin(fixture, `h3=":${fixture.port}"; ma=60`);
  const c = createClient({ ca: fixture.ca, http3: false, ...local });
  try {
    await (await c.get(`${origin.url}/a`)).bytes();
    assert.notEqual((await c.get(`${origin.url}/b`)).httpVersion, '3');
    assert.equal(connections(fixture), 0);
  } finally {
    await c.close();
    await origin.close();
    await fixture.close();
  }
});

test('HTTP/3: strict mode rejects what it cannot carry', async () => {
  assert.throws(() => createClient({ http3: 'yes' }), { code: 'ERR_INVALID_ARGUMENT' });
  const withoutBlock = input(latestChrome(), '3');
  delete withoutBlock.transport.http3;
  assert.throws(() => defineProfile(withoutBlock), { code: 'ERR_PROFILE_INVALID' });

  const strict = only();
  for (const [options, url] of [
    [{ proxy: 'http://127.0.0.1:9' }, 'https://localhost/'],
    [{ http3: false }, 'https://localhost/'],
    [{}, 'http://localhost/'],
  ]) {
    const c = createClient({ profile: strict, ...options });
    try {
      await assert.rejects(c.get(url), (error) => typeof error.code === 'string');
    } finally {
      await c.close();
    }
  }
});

test('HTTP/3: an abandoned request sends QPACK Stream Cancellation like Chrome', async () => {
  const fixture = await http3WireFixture({ delayMs: 5000 });
  const c = createClient({ profile: only(), ca: fixture.ca, ...local });
  try {
    const controller = new AbortController();
    const request = c.get(`${fixture.url}/abandon`, { signal: controller.signal });
    await fixture.waitFor((e) => e.event === 'fin' && e.kind === 'request');
    controller.abort();
    await assert.rejects(request);
    // Decoder stream (type 0x03), then Stream Cancellation (0x40 | stream ID 0).
    // Reassemble per-stream chunks in case the peer delivered type and instruction separately.
    const decoderData = () => {
      const streams = new Map();
      for (const e of fixture.events)
        if (e.event === 'uni') streams.set(e.stream, (streams.get(e.stream) ?? '') + e.data);
      return [...streams.values()].find((hex) => hex.startsWith('03')) ?? '';
    };
    await fixture.waitFor(() => decoderData().length >= 4);
    assert.equal(decoderData(), '0340');
  } finally {
    await c.close();
    await fixture.close();
  }
});
