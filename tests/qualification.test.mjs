import assert from 'node:assert/strict';
import test from 'node:test';
import { chromeExecutable } from '../fixtures/chrome.mjs';
import {
  browserIdentity,
  canonicalHttp1,
  classifyPair,
  compareHttp2,
  http2Prefix,
  navigationPair,
  paths,
} from '../fixtures/navigation-pair.mjs';
import { findOpenSSL } from '../fixtures/openssl.mjs';
import {
  classifyResumption,
  resumptionConnections,
  resumptionPaths,
} from '../fixtures/resumption.mjs';
import { cargoBuild, cPathMap } from '../scripts/cargo.mjs';
import { activeVersions, captureIssues, chromeReleases } from '../scripts/chrome-releases.mjs';
import { selectedProfile } from '../scripts/profile-catalog.mjs';

const target = browserIdentity('Chrome/159.0.8154.110', 'win32', 'x64');
const pair = (...ids) =>
  navigationPair(ids.map((connection, i) => ({ connection, path: paths[i % 2] })));
const one = pair(0, 0);
test('build: keep final outputs in a spaced Windows checkout and separate CMake inputs', () => {
  const env = Object.freeze({ LOCALAPPDATA: 'C:\\Local', CARGO_HOME: 'C:\\Rust' });
  const root = 'C:\\test project';
  const { target, env: build } = cargoBuild(root, env, 'win32');
  assert.equal(target, 'C:\\test project\\target');
  assert.equal(build.CARGO_BUILD_BUILD_DIR, 'C:\\Local\\omreq\\cargo\\{workspace-path-hash}');
  assert.equal(cargoBuild('C:\\repo', env, 'win32').env, env);
  const custom = { ...env, CARGO_BUILD_BUILD_DIR: 'D:\\local-tree' };
  assert.equal(cargoBuild(root, custom, 'win32').env, custom);
  const finalOutput = { ...env, CARGO_TARGET_DIR: 'D:\\release-cache' };
  assert.deepEqual(cargoBuild(root, finalOutput, 'win32'), {
    env: finalOutput,
    target: finalOutput.CARGO_TARGET_DIR,
  });
  assert.equal(
    cargoBuild(root, { ...env, LOCALAPPDATA: 'C:\\two words' }, 'win32').env.CARGO_BUILD_BUILD_DIR,
    'C:\\Rust\\omreq\\cargo\\{workspace-path-hash}',
  );
});

test('build: keep a POSIX path remap in one CMake flag', () => {
  const env = Object.freeze({ CARGO_BUILD_TARGET_DIR: 'local target' });
  assert.deepEqual(cargoBuild('/home/a b', env, 'linux'), {
    target: '/home/a b/local target',
    env,
  });
  assert.equal(cPathMap(['/home/a b', 'omreq']), '"-ffile-prefix-map=/home/a b=omreq"');
  assert.equal(cPathMap(['/home/ab', 'omreq']), '-ffile-prefix-map=/home/ab=omreq');
});

test('an explicitly missing OpenSSL does not silently switch executables', () => {
  assert.throws(
    () => findOpenSSL(`${process.execPath}.omreq-missing`),
    /OMREQ_OPENSSL.*check:tools/,
  );
});
const split = pair(0, 1);
const classify = (chrome, protocol = 'http2', match = true, browser = target) =>
  classifyPair({
    target,
    browser,
    protocol,
    match,
    topology: { chrome, omreq: pair(2, 2) },
  });

test('the same Chrome CDP product and version can represent different distributions', () => {
  const reported = `Chrome/${target.version}`;
  const identity = (name) => browserIdentity(reported, 'win32', 'x64', name);
  assert.equal(classify(one, 'http2', true, identity('Google Chrome')).status, 'matched');
  for (const name of ['Google Chrome for Testing', 'Chromium']) {
    const browser = identity(name);
    assert.equal(browser.productName, name);
    assert.deepEqual(classify(one, 'http2', false, browser), {
      status: 'different_browser',
      comparison: 'mismatch',
    });
    assert.deepEqual(classify(one, 'http3', true, browser), {
      status: 'different_browser',
      comparison: 'matched',
    });
  }
  assert.throws(() => chromeExecutable(`${process.execPath}.omreq-missing`), /CHROME_PATH/);
});

test('qualification needs an exact browser and complete navigation evidence', () => {
  assert.equal(classify(one).status, 'matched');
  assert.equal(classify(one, 'http2', false).status, 'mismatch');
  assert.equal(classify(split, 'http1').status, 'matched');
  for (const protocol of ['http2', 'http3']) {
    for (const incomplete of [split, pair(), pair(1), pair(0, 0, 0)])
      assert.equal(classify(incomplete, protocol).status, 'incomplete');
  }
  for (const change of [
    { version: '159.0.8154.113' },
    { platform: 'macos' },
    { architecture: 'arm64' },
    { family: 'unknown' },
  ]) {
    const result = classify(one, 'http3', true, { ...target, ...change });
    assert.deepEqual(result, { status: 'different_browser', comparison: 'matched' });
  }
  assert.deepEqual(classify(split, 'http2', true, { ...target, version: '160' }), {
    status: 'different_browser',
    comparison: 'incomplete',
  });
  assert.equal(classify(one, 'http1', null).status, 'incomplete');
});

function resumptionScenario(tlsVersion) {
  const scenario = { tlsVersion, browser: target, requests: [], connections: [], comparisons: {} };
  for (const label of ['chrome', 'node', 'bun']) {
    if (label !== 'chrome')
      scenario.comparisons[label] = {
        freshMatch: true,
        resumedMatch: true,
        allConnectionsMatch: true,
      };
    for (const [n, path] of resumptionPaths.entries()) {
      const index = scenario.connections.length;
      scenario.connections.push({
        label,
        index,
        tlsVersion,
        sessionReused: n > 0 && !(label === 'chrome' && n === 4),
      });
      scenario.requests.push({ path, connection: index });
    }
  }
  return scenario;
}

test('resumption separates TLS structure from the observed reuse sequence', () => {
  const scenarios = ['TLSv1.2', 'TLSv1.3'].map(resumptionScenario);
  const report = { runId: 'one', scenarios };
  const check = () => classifyResumption(report, target, 'one');
  scenarios[0].connections.push({ label: 'chrome', index: 18 }); // unused preconnect
  const connections = resumptionConnections(scenarios[0]);
  assert.equal(connections.chrome.length, 6);
  assert.equal(connections.chrome[4].sessionReused, false);
  assert.equal(connections.node[4].sessionReused, true);
  assert.equal(check(), 'matched');
  assert.equal(classifyResumption(report, target, 'two'), 'incomplete');
  scenarios[1].comparisons.bun.resumedMatch = false;
  assert.equal(check(), 'mismatch');
  scenarios[1].browser = { ...target, version: '160.0.0.0' };
  assert.equal(check(), 'different_browser');
  report.scenarios = scenarios.slice(0, 1);
  assert.equal(check(), 'incomplete');
});

test('missing, duplicate and incomplete resumption evidence cannot qualify', () => {
  for (const change of [
    (s) => s.requests.shift(),
    (s) => s.requests.push(s.requests[1]),
    (s) => {
      s.requests[1].path = s.requests[0].path;
    },
    (s) => {
      s.requests[1].connection = s.requests[0].connection;
    },
    (s) => {
      s.connections[6].sessionReused = true;
    },
    (s) => {
      s.connections[7].tlsVersion = 'TLSv1.3';
    },
    (s) => {
      delete s.comparisons.node.allConnectionsMatch;
    },
  ]) {
    const scenarios = ['TLSv1.2', 'TLSv1.3'].map(resumptionScenario);
    change(scenarios[0]);
    assert.equal(classifyResumption({ runId: 'one', scenarios }, target, 'one'), 'incomplete');
  }
});

test('a split HTTP/2 capture retains its first HEADERS but cannot match both', () => {
  const preface = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');
  const headers = Buffer.from('00000101050000000182', 'hex');
  const ack = Buffer.from('000000040100000000', 'hex');
  const connections = [
    { index: 0, label: 'chrome', raw: [preface, headers, ack, headers] },
    { index: 1, label: 'chrome', raw: [preface, headers] },
    { index: 2, label: 'omreq', raw: [preface, headers, ack, headers] },
  ];
  const topology = { chrome: split, omreq: pair(2, 2) };
  assert.equal(compareHttp2(connections, topology, 1).match, true);
  assert.equal(compareHttp2(connections, topology, 2).match, undefined);
  topology.chrome = one;
  assert.equal(compareHttp2(connections, topology, 2).match, true);
  connections[2].raw.splice(2, 1);
  assert.equal(compareHttp2(connections, topology, 2).match, false);
  assert.equal(http2Prefix([preface, headers.subarray(0, -1)], 1), null);
});

test('HTTP/1 regression vectors preserve every byte except the ephemeral Host port', () => {
  const raw = (port, h = 'A') =>
    Buffer.from(
      paths
        .map(
          (path) =>
            `GET ${path} HTTP/1.1\r\nHost: localhost:${port}\r\nX-Port: localhost:1234\r\nX-Case: ${h}\r\n\r\n`,
        )
        .join(''),
      'latin1',
    );
  const a = canonicalHttp1(raw(1234), 'https://localhost:1234');
  assert.equal(a, canonicalHttp1(raw(5678), 'https://localhost:5678'));
  assert.notEqual(a, canonicalHttp1(raw(1234, 'a'), 'https://localhost:1234'));
  assert.match(a, /X-Port: localhost:1234/);
  assert.throws(() => canonicalHttp1(raw(1234).subarray(0, -1), 'https://localhost:1234'));
  assert.throws(() => canonicalHttp1(raw(1234), 'https://localhost:5678'));
});

test('capture candidates stay outside the bundled catalog until promotion', () => {
  const entry = selectedProfile(['--profile', 'chrome999-win', '--candidate']);
  assert.equal(entry.path, 'artifacts/qualification/chrome999-win-candidate/candidate.json');
  assert.equal(entry.destination, 'profiles/chrome-999-windows.json');
  assert.throws(() => selectedProfile(['--profile', '../escape', '--candidate']));
});

test('Chrome feeds track active rollouts for each platform and skip zero-share versions', async () => {
  const release = (version, fraction = 1) => ({ version, fraction });
  const rows = activeVersions([
    release('200.0.1.10', 0.005),
    release('200.0.1.9', 1),
    release('201.0.0.2', 0),
    { ...release('202.0.1.3'), serving: { endTime: 'past' } },
  ]);
  assert.deepEqual(
    rows.map((r) => r.version),
    ['200.0.1.10', '200.0.1.9'],
  );
  const channels = await chromeReleases(async (url) => {
    const u = new URL(url);
    assert.equal(u.searchParams.get('filter'), 'endtime=none');
    const mac = u.pathname.includes('/mac_arm64/');
    if (!mac) assert(u.pathname.includes('/win64/'));
    return {
      json: async () =>
        u.searchParams.has('pageToken')
          ? { releases: [release('999.0.0.6', 0)] }
          : { releases: [release(mac ? '999.0.0.2' : '999.0.0.1', 0.01)], nextPageToken: 'next' },
    };
  });
  const issues = captureIssues(channels);
  assert.deepEqual(
    issues.map((i) => i.version),
    ['999.0.0.2', '999.0.0.1'],
  );
  assert.equal(issues[0].legacy, 'Capture a Chrome 999 profile');
  assert.notEqual(issues[0].title, issues[1].title);
});
