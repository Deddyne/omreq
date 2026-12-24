import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { launchReferenceChrome } from '../fixtures/chrome.mjs';
import { http2WireFixture } from '../fixtures/http2-wire.mjs';
import { http3Requests, summarizeHttp3 } from '../fixtures/http3-compare.mjs';
import { http3WireFixture } from '../fixtures/http3-wire.mjs';
import {
  canonicalHttp1,
  classifyPair,
  compareHttp2,
  navigationPair,
  paths,
} from '../fixtures/navigation-pair.mjs';
import { runProfileClient } from '../fixtures/profile-client.mjs';
import { parseProfile } from '../packages/omreq/dist/index.mjs';
import { selectedProfile } from './profile-catalog.mjs';

const sides = ['chrome', 'omreq'];
const both = (fn) => Object.fromEntries(sides.map((side) => [side, fn(side)]));

function tcpEvidence(report, fixture) {
  const { connections, requests } = fixture;
  const topology = both((side) =>
    navigationPair(
      requests.filter((r) => connections.some((c) => c.label === side && c.index === r.connection)),
    ),
  );
  Object.assign(report, {
    topology,
    requests,
    connections: connections.map(({ raw, ...rest }) => ({
      ...rest,
      rawHex: Buffer.concat(raw).toString('hex'),
    })),
  });
  if (report.protocol === 'http2') {
    const first = compareHttp2(connections, topology, 1);
    const pair = compareHttp2(connections, topology, 2);
    Object.assign(report, {
      scope:
        'Client preface through the second HEADERS on one connection, including HPACK and the count of empty SETTINGS ACKs',
      firstPrefixMatch: first.match ?? null,
      exactPrefixMatch: pair.match === true,
      comparedBytes: pair.comparedBytes ?? 0,
    });
    return pair.match;
  }
  // Chrome may use a resumed TCP connection. Compare the requests in
  // navigation order, independent of when the TLS connections were created.
  const active = (side) => connections.filter((c) => c.label === side && c.raw.length);
  const bytes = (side) => {
    const order = topology[side].ids;
    return Buffer.concat(
      active(side)
        .sort((a, b) => order.indexOf(a.index) - order.indexOf(b.index))
        .flatMap((c) => c.raw),
    );
  };
  const reference = bytes('chrome'),
    candidate = bytes('omreq');
  Object.assign(report, {
    scope: 'Two complete HTTP/1.1 requests across all connections, including the fixture port',
    connectionCount: both((side) => active(side).length),
    exactRequestMatch: reference.length > 0 && reference.equals(candidate),
    reference: reference.toString('latin1'),
    candidate: candidate.toString('latin1'),
  });
  if (report.exactRequestMatch) report.canonical = canonicalHttp1(reference, fixture.url);
  return reference.length && candidate.length ? report.exactRequestMatch : undefined;
}

function quicEvidence(report, fixture, chromeIds) {
  const { events, datagrams } = fixture;
  report.scope =
    'Normalized QUIC Initial, unidirectional streams, control and exact QPACK sections of two navigations on one connection';
  report.events = events;
  report.datagrams = datagrams.map((d) => ({ ...d, data: d.data.toString('hex') }));
  const connections = events.filter((e) => e.event === 'connection');
  const requests = [];
  report.requests = requests;
  const errors = [];
  for (const { connection } of connections) {
    try {
      for (const { path, stream } of http3Requests(events, connection))
        requests.push({
          connection,
          stream,
          path,
          side: chromeIds.has(connection) ? 'chrome' : 'omreq',
        });
    } catch (error) {
      errors.push(`Connection ${connection}: ${error.message}`);
    }
  }
  const topology = both((side) => navigationPair(requests.filter((r) => r.side === side)));
  report.topology = topology;
  report.exactMatch = false;
  if (errors.length) throw Error(errors.join(', '));
  for (const side of sides) {
    const { ids, kind } = topology[side];
    if (ids[0] === null) continue;
    const capture = { events, datagrams: fixture.datagramsFor(ids[0]) };
    report[side] = summarizeHttp3(capture, ids[0], kind === 'reused' ? paths : paths.slice(0, 1));
  }
  const { chrome, omreq } = report;
  if (!chrome || !omreq) return;
  report.firstRequestMatch = isDeepStrictEqual(chrome.requests[0], omreq.requests[0]);
  if (sides.some((s) => topology[s].kind !== 'reused')) return;
  report.matches = Object.fromEntries(
    ['initial', 'uniStreams', 'control', 'requests'].map((k) => [
      k,
      isDeepStrictEqual(chrome[k], omreq[k]),
    ]),
  );
  report.exactMatch = Object.values(report.matches).every(Boolean);
  return report.exactMatch;
}

export async function compareNavigations(protocol) {
  const runtime = process.argv[2] ?? 'node';
  assert(['node', 'bun'].includes(runtime), 'Expected node or bun');
  const entry = selectedProfile();
  const out = `${entry.qualification}-${protocol}-${runtime}`;
  await mkdir(out, { recursive: true });
  const input = JSON.parse(await readFile(entry.path, 'utf8'));
  const h3 = protocol === 'http3';
  if (h3) {
    assert(input.transport.http3, `${entry.path} has no transport.http3 block`);
    input.transport.httpVersion = '3';
  }
  const profile = parseProfile(JSON.stringify(input));
  const report = {
    recordedAt: new Date().toISOString(),
    runId: process.env.OMREQ_QUALIFICATION_RUN,
    protocol,
    runtime,
    target: profile.target,
    topology: both(() => navigationPair([])),
  };
  const fixture = h3
    ? await http3WireFixture()
    : await http2WireFixture({ protocol: protocol === 'http1' ? 'http/1.1' : 'h2' });
  let browser;
  const chromeIds = new Set();
  try {
    try {
      fixture.label?.('chrome');
      browser = await launchReferenceChrome({
        spki: fixture.spki,
        headless: false,
        extraArgs: h3
          ? [
              `--origin-to-force-quic-on=localhost:${fixture.port}`,
              '--host-resolver-rules=MAP localhost 127.0.0.1',
            ]
          : [],
      });
      report.browser = browser.identity;
      // Give a fresh browser a quiet startup interval before its first
      // navigation. No preflight request or retry is part of this sample.
      report.startupDelayMs = 750;
      await delay(report.startupDelayMs);
      for (const path of paths) await browser.navigate(`${fixture.url}${path}`);
      await browser.close();
      browser = undefined;
      if (h3) await delay(500);
      fixture.label?.('omreq');
      for (const e of fixture.events ?? [])
        if (e.event === 'connection') chromeIds.add(e.connection);
      report.clientResult = await runProfileClient(runtime, {
        profile,
        ca: fixture.ca,
        url: fixture.url,
        paths,
        options: h3 ? { resolve: { localhost: '127.0.0.1' } } : {},
      });
      if (h3) await delay(300);
      const expected = { http1: '1.1', http2: '2', http3: '3' }[protocol];
      assert.deepEqual(report.clientResult.versions, [expected, expected]);
    } catch (error) {
      report.failure = error.message;
      if (!report.clientResult && browser)
        for (const e of fixture.events ?? []) chromeIds.add(e.connection);
    }
    let match;
    try {
      match = h3 ? quicEvidence(report, fixture, chromeIds) : tcpEvidence(report, fixture);
    } catch (error) {
      report.captureError = error.message;
    }
    Object.assign(report, classifyPair({ ...report, match: report.failure ? undefined : match }));
    await writeFile(`${out}/report.json`, `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      JSON.stringify({
        runtime,
        protocol,
        status: report.status,
        comparison: report.comparison,
        connections: both((s) => report.topology[s].kind),
        report: `${out}/report.json`,
      }),
    );
    assert.equal(
      report.status,
      'matched',
      report.failure ??
        report.captureError ??
        `${protocol}: ${report.status}, inspect ${out}/report.json`,
    );
  } finally {
    await browser?.close();
    await fixture.close();
  }
}
