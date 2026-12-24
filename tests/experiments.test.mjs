import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from '../fixtures/server.mjs';
import { createClient } from '../packages/omreq/dist/index.mjs';
import { observedRequest, requestChannel } from '../scripts/experiments/diagnostics.mjs';
import { createPageFetch } from '../scripts/experiments/page-fetch.mjs';
import { redirectCases } from '../scripts/experiments/redirect-cases.mjs';

test('experiment: no page identity is inferred and no cross-origin hop is sent', async () => {
  assert.throws(() => createPageFetch(), TypeError);
  for (const pageURL of ['https://example.org', 'file:///', 'http://a:b@127.0.0.1'])
    assert.throws(() => createPageFetch({ pageURL }), TypeError);
  const other = await fixture();
  const first = await fixture({
    route(_req, res) {
      res.writeHead(307, { location: other.url });
      res.end();
      return true;
    },
  });
  const experiment = createPageFetch({ pageURL: `${first.url}/page` });
  try {
    await assert.rejects(experiment.fetch(other.url), TypeError);
    await assert.rejects(experiment.fetch('/start', { method: 'POST', body: 'data' }), TypeError);
    assert.equal(first.stats.requests, 1);
    assert.equal(other.stats.requests, 0);
    const result = await experiment.fetch('/start', { redirect: 'manual' });
    assert.equal(result.type, 'opaqueredirect');
    assert.equal(result.status, 0);
    assert.equal(result.headers.has('location'), false);
    assert.equal(result.url, `${first.url}/start`);
    assert.equal(other.stats.requests, 0);
  } finally {
    await experiment.close();
    await first.close();
    await other.close();
  }
});

test('experiment: credentials, page context, redirect method and response metadata', async () => {
  const s = await fixture({
    route(req, res) {
      if (req.url === '/set') {
        res.writeHead(200, { 'set-cookie': 'state=here; Path=/' });
        res.end('ok');
        return true;
      }
      if (req.url === '/start') {
        res.writeHead(303, { location: '/echo' });
        res.end();
        return true;
      }
    },
  });
  const exp = createPageFetch({ pageURL: `${s.url}/page#anchor` });
  try {
    const set = await exp.fetch('/set');
    assert.equal(set.headers.has('set-cookie'), false);
    await set.text();
    const posted = await exp.fetch('/echo', {
      method: 'POST',
      body: 'data',
      headers: { origin: 'http://untrusted.invalid', cookie: 'wrong=yes' },
    });
    const body = await posted.json();
    assert.equal(body.headers.origin, s.url);
    assert.equal(body.headers.referer, `${s.url}/page`);
    assert.equal(body.headers.cookie, 'state=here');
    const anonymous = await exp.fetch('/echo', {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    const info = await anonymous.json();
    assert.equal(info.headers.cookie, undefined);
    assert.equal(info.headers.referer, undefined);
    assert.equal(info.headers.origin, undefined);
    const bare = new Request(`${s.url}/echo`, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (process.versions.bun) await assert.rejects(exp.fetch(bare), TypeError);
    const isolated = await exp.fetch(bare, { credentials: 'omit', referrerPolicy: 'no-referrer' });
    const isolatedBody = await isolated.json();
    assert.equal(isolatedBody.headers.cookie, undefined);
    assert.equal(isolatedBody.headers.referer, undefined);
    const redirected = await exp.fetch('/start', { method: 'POST', body: 'data' });
    const copy = redirected.clone();
    assert.equal(copy.redirected, true);
    assert.equal(copy.url, `${s.url}/echo`);
    const echo = await copy.json();
    assert.equal(echo.method, 'GET');
    assert.equal(echo.headers.origin, undefined);
    assert.equal(echo.headers['content-type'], undefined);
    assert.deepEqual(await redirected.json(), echo);
    await assert.rejects(
      exp.fetch('/echo', { method: 'POST', body: Buffer.alloc(1024 * 1024 + 1) }),
      RangeError,
    );
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(exp.fetch('/echo', { signal: controller.signal }), { name: 'AbortError' });
  } finally {
    await exp.close();
    await s.close();
  }
});

test('experiment: diagnostics_channel publishes only opted-in summaries on success and error', async () => {
  const s = await fixture();
  const c = createClient();
  const events = [];
  const listener = (event) => events.push(event);
  try {
    const normal = await observedRequest(c, s.url);
    assert.equal(normal.diagnostics, undefined);
    await normal.bytes();
    requestChannel.subscribe(listener);
    await (await c.get(s.url)).bytes();
    await (await observedRequest(c, s.url, { diagnostics: false })).bytes();
    assert.equal(events.length, 0);
    const r = await observedRequest(c, `${s.url}/private?private=url`, {
      method: 'POST',
      body: 'private=body',
      headers: { authorization: 'Bearer private=token', cookie: 'private=cookie' },
    });
    await r.bytes();
    await assert.rejects(
      observedRequest(c, `${s.url}/headers-wait`, { timeouts: { headersMs: 70 } }),
      { code: 'ERR_TIMEOUT' },
    );
    assert.deepEqual(
      events.map((e) => e.outcome),
      ['response', 'error'],
    );
    for (const e of events) {
      assert(Object.isFrozen(e));
      assert(Object.isFrozen(e.diagnostics));
      assert.equal(e.diagnostics.httpAttempts, 1);
      assert.deepEqual(Object.keys(e).sort(), ['diagnostics', 'outcome']);
      assert.doesNotMatch(JSON.stringify(e), /private|127\.0|Bearer|cookie/i);
    }
  } finally {
    requestChannel.unsubscribe(listener);
    await c.close();
    await s.close();
  }
});

test('experiment: all selected WPT scenario identifiers are distinct', () => {
  const scenarios = redirectCases();
  assert.equal(scenarios.length, 60);
  assert.equal(new Set(scenarios.map((c) => JSON.stringify(c))).size, 60);
});
