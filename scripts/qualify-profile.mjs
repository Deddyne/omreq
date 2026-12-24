import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { installedChromeIdentity } from '../fixtures/chrome.mjs';
import { matchesTarget } from '../fixtures/navigation-pair.mjs';
import { classifyResumption } from '../fixtures/resumption.mjs';
import { checkProfile, getRuntimeInfo, parseProfile } from '../packages/omreq/dist/index.mjs';
import { artifactIdentity } from './artifact-identity.mjs';
import { selectedProfile } from './profile-catalog.mjs';

const entry = selectedProfile();
// Child scripts qualify the same profile.
process.env.OMREQ_PROFILE = entry.name;
const candidatePath = entry.path;
if (entry.destination) process.env.OMREQ_PROFILE_CANDIDATE = '1';
const source = await readFile(candidatePath, 'utf8');
const profile = parseProfile(source);
assert.equal(profile.target.platform, entry.platform);
assert.equal(Number(profile.target.version.split('.')[0]), entry.major);
const samples = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 16);
if (!Number.isSafeInteger(samples) || samples < 2 || samples > 64)
  throw Error('Expected 2–64 TLS samples');
const out = entry.qualification;
// After a full match, record the captures as the regression references in fixtures/.
const writeReferences = process.argv.includes('--write-references');
await mkdir(out, { recursive: true });
const attempt = {
  runId: randomUUID(),
  recordedAt: new Date().toISOString(),
  profileId: profile.id,
  target: profile.target,
  stage: 'identity',
  status: 'incomplete',
};
process.env.OMREQ_QUALIFICATION_RUN = attempt.runId;
const saveAttempt = () =>
  writeFile(`${out}/last-attempt.json`, `${JSON.stringify(attempt, null, 2)}\n`);
await saveAttempt();
try {
  attempt.browser = installedChromeIdentity();
  if (!matchesTarget(profile.target, attempt.browser)) {
    attempt.status = 'different_browser';
    throw Error(
      `Expected ${profile.id}, found ${JSON.stringify(attempt.browser)}. References unchanged.`,
    );
  }
  await qualify();
  attempt.status = 'matched';
} finally {
  await saveAttempt();
}

async function qualify() {
  const identity = await artifactIdentity();
  const { nativeSha256 } = identity;
  const run = (binary, args) =>
    new Promise((resolve, reject) => {
      const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let log = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(Error(`Qualification subprocess timed out: ${binary}`));
      }, 45000);
      child.stdout.on('data', (b) => (log += b));
      child.stderr.on('data', (b) => (log += b));
      child.on('error', reject);
      child.on('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(log);
        else reject(Error(log));
      });
    });
  async function compare(protocol, runtime) {
    attempt.stage = `${protocol}-${runtime}`;
    const path = `${out}-${attempt.stage}/report.json`;
    let failure;
    try {
      process.stdout.write(
        await run('node', [`scripts/profile-${protocol}-reference.mjs`, runtime]),
      );
    } catch (error) {
      failure = error;
    }
    const result = await readFile(path, 'utf8')
      .then(JSON.parse)
      .catch(() => null);
    if (result?.runId !== attempt.runId) throw failure ?? Error(`Missing current report: ${path}`);
    attempt.evidence = {
      path,
      topology: result.topology,
      comparison: result.comparison,
      browser: result.browser,
    };
    if (result.status !== 'matched' || !matchesTarget(profile.target, result.browser)) {
      attempt.status = result.status === 'matched' ? 'different_browser' : result.status;
      throw failure ?? Error(`Qualification failed: ${path}`);
    }
    if (failure) throw failure;
    await writeFile(`${out}/${attempt.stage}.json`, `${JSON.stringify(result, null, 2)}\n`);
    delete attempt.evidence;
    return result;
  }
  const tls = [];
  for (let i = 0; i < samples; i++) {
    const dir = `${out}/tls-${i + 1}`;
    attempt.stage = `tls-${i + 1}`;
    let failure;
    try {
      await run('node', ['scripts/reference-capture.mjs', candidatePath, dir]);
    } catch (error) {
      failure = error;
    }
    const result = await readFile(`${dir}/report.json`, 'utf8')
      .then(JSON.parse)
      .catch(() => null);
    if (result?.runId !== attempt.runId) throw failure ?? Error('Missing TLS capture');
    if (!matchesTarget(profile.target, result.browser)) {
      attempt.status = 'different_browser';
      attempt.browser = result.browser;
      throw Error('Chrome changed during TLS capture');
    }
    if (!result.tlsFirstFlightMatch) {
      attempt.status = 'mismatch';
      throw Error(
        `TLS differs from Chrome: compare normalizedReference and normalizedCandidate in ${dir}/report.json`,
      );
    }
    if (failure) throw failure;
    tls.push({
      sample: i + 1,
      referenceBytes: result.reference.clientHelloBytes,
      candidateBytes: result.candidate.clientHelloBytes,
      referenceEchPayload: result.reference.extensions.find((e) => e.id === 65037).ech
        .payloadLength,
      candidateEchPayload: result.candidate.extensions.find((e) => e.id === 65037).ech
        .payloadLength,
      referenceOrder: result.reference.extensions.map((e) => e.id),
      candidateOrder: result.candidate.extensions.map((e) => e.id),
      match: true,
    });
    if ((i + 1) % 4 === 0) console.log(`TLS ${i + 1}/${samples}: matched`);
  }
  const http2 = [],
    http3 = [],
    http1 = [];
  for (const runtime of ['node', 'bun']) {
    const h1 = await compare('http1', runtime);
    assert(h1.exactRequestMatch && h1.canonical);
    http1.push({
      runtime,
      exactRequestMatch: true,
      comparedBytes: h1.reference.length,
      topology: h1.topology,
    });
    const h2 = await compare('http2', runtime);
    assert(h2.exactPrefixMatch);
    http2.push({
      runtime,
      exactPrefixMatch: true,
      comparedBytes: h2.comparedBytes,
      topology: h2.topology,
    });
    if (profile.transport.http3) {
      const h3 = await compare('http3', runtime);
      assert(h3.exactMatch);
      http3.push({
        runtime,
        exactMatch: true,
        parts: Object.keys(h3.matches),
        topology: h3.topology,
      });
    }
  }
  attempt.stage = 'resumption';
  const path = `${out}-resumption/report.json`;
  let failure;
  try {
    process.stdout.write(await run('node', ['scripts/profile-resumption-reference.mjs']));
  } catch (error) {
    failure = error;
  }
  const resumption = await readFile(path, 'utf8')
    .then(JSON.parse)
    .catch(() => null);
  const comparison = classifyResumption(resumption, profile.target, attempt.runId);
  if (comparison !== 'matched' || failure) {
    if (comparison !== 'matched') attempt.status = comparison;
    if (resumption?.runId === attempt.runId)
      attempt.evidence = {
        path,
        comparison,
        browsers: resumption.scenarios?.map((s) => s.browser),
      };
    throw failure ?? Error(`TLS resumption qualification failed: ${path}`);
  }
  assert.equal(resumption.profileId, profile.id);
  assert.equal(resumption.nativeSha256, nativeSha256);
  assert.equal(resumption.status, 'matched-in-scoped-TLS12-and-TLS13-resumption-tests');
  await writeFile(`${out}/resumption.json`, `${JSON.stringify(resumption, null, 2)}\n`);
  attempt.stage = 'verification';
  assert.equal(
    await readFile(candidatePath, 'utf8'),
    source,
    'Profile changed during qualification',
  );
  assert.deepEqual(await artifactIdentity(), identity, 'Artifacts changed during qualification');
  const report = {
    runId: attempt.runId,
    browser: attempt.browser,
    recordedAt: new Date().toISOString(),
    status: profile.transport.http3
      ? 'matched-in-scoped-TLS-HTTP1-HTTP2-and-HTTP3-tests'
      : 'matched-in-scoped-TLS-HTTP1-and-HTTP2-tests',
    publicVerified: false,
    profileId: profile.id,
    profile: await checkProfile(profile),
    runtime: getRuntimeInfo(),
    ...identity,
    tls,
    http2,
    ...(http3.length && { http3 }),
    http1,
    resumption: resumption.scenarios.map((s) => ({
      tlsVersion: s.tlsVersion,
      runtimes: Object.keys(s.comparisons),
      reuse: s.reuse,
      match: true,
    })),
    remaining: [
      'Broader connection scenarios and final bundled evidence/catalog policy',
      'Full alpha resource and HTTP policy acceptance; this report does not close those gates',
    ],
    normalization:
      'fixtures/clienthello.mjs explicitly validates and normalizes random TLS values, extension permutation and the bounded ECH GREASE payload envelope. HTTP2 request prefix comparison is byte-for-byte. fixtures/http3-compare.mjs decrypts the QUIC Initial packets, normalizes connection IDs, GREASE and transport parameter order, and compares QPACK field sections byte-for-byte.',
  };
  if (writeReferences) {
    attempt.stage = 'references';
    const refs = entry.references;
    await mkdir(refs, { recursive: true });
    await copyFile(`${out}/tls-1/chrome-clienthello.bin`, `${refs}/clienthello.bin`);
    await copyFile(`${out}/tls-1/report.json`, `${refs}/tls-capture.json`);
    const { recordedAt, browser, canonical, topology } = JSON.parse(
      await readFile(`${out}/http1-node.json`, 'utf8'),
    );
    const h1 = { recordedAt, browser, profileId: profile.id, canonical, topology: topology.chrome };
    await writeFile(`${refs}/http1-capture.json`, `${JSON.stringify(h1, null, 2)}\n`);
    await copyFile(`${out}-resumption/resumption-capture.json`, `${refs}/resumption-capture.json`);
    const { clientResult: _, ...http2Capture } = JSON.parse(
      await readFile(`${out}/http2-node.json`, 'utf8'),
    );
    await writeFile(`${refs}/http2-capture.json`, `${JSON.stringify(http2Capture, null, 2)}\n`);
    if (http3.length) {
      const { chrome } = JSON.parse(await readFile(`${out}/http3-node.json`, 'utf8'));
      await writeFile(`${refs}/http3-capture.json`, `${JSON.stringify(chrome, null, 2)}\n`);
    }
    const osLabel =
      profile.target.platform === 'macos'
        ? 'macOS'
        : profile.target.platform === 'windows'
          ? 'Windows'
          : profile.target.platform;
    await writeFile(
      `${refs}/README.md`,
      `# Chrome ${entry.major} (${osLabel}) reference evidence

Captured on ${osLabel} ${profile.target.architecture} from the installed Chrome ${profile.target.version}
by \`pnpm profile:new\` (or \`pnpm profile:qualify --profile ${entry.name} --write-references\`),
after the profile matched it byte for byte.

- \`clienthello.bin\`: raw TLS first flight to a loopback TCP listener.
- \`tls-capture.json\`: parsed Chrome and Omreq first flights with the normalization applied
  (random values, extension permutation, ECH GREASE payload size).
- \`http1-capture.json\`: two complete HTTP/1 requests with only the loopback Host port replaced.
- \`http2-capture.json\`: two document navigations to a local HTTP/2 fixture; exact bytes from
  the client preface through the second HEADERS frame, plus decoded request headers.
- \`resumption-capture.json\`: fresh and resumed TLS 1.2/1.3 ClientHellos.
- \`http3-capture.json\` (profiles with HTTP/3): two document navigations over QUIC, reduced
  by \`fixtures/http3-compare.mjs\`: the decrypted Initial flight, control stream and the exact
  QPACK field sections.

These are scenario-scoped test vectors used by \`pnpm test\`, not a claim about all browser
activity.
`,
    );
    if (entry.destination) await writeFile(entry.destination, source);
    console.log(`Recorded references in ${refs}`);
  }
  attempt.stage = 'complete';
  await writeFile(`${out}/report.json`, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Saved ${out}/report.json`);
}
