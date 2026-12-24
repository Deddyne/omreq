import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openssl } from '../../fixtures/openssl.mjs';

export const root = fileURLToPath(new URL('../../', import.meta.url));

export function dependency(name, dir) {
  const path = resolve(dir);
  const info = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
  if (info.name !== name) throw Error(`Expected ${name} in ${path}`);
  const entry = info.exports?.['.'];
  return {
    url: pathToFileURL(join(path, entry?.import ?? entry?.default ?? info.main)).href,
    version: info.version,
  };
}

export function wreqDir() {
  return (
    process.env.WREQ_JS_PATH ??
    join(
      process.env.WREQ_JS_DIR ?? fileURLToPath(new URL('.', import.meta.url)),
      'wreqjs-install/node_modules/wreq-js',
    )
  );
}

// Use a private loopback CA. No changes to the machine's trust store.
export function credentials() {
  const tmp = mkdtempSync(join(tmpdir(), 'omreq-bench-cert-'));
  const run = (...args) =>
    execFileSync(openssl(), args, { cwd: tmp, stdio: 'ignore', windowsHide: true });
  try {
    writeFileSync(
      join(tmp, 'cert.cnf'),
      `[req]
distinguished_name=dn
prompt=no
[dn]
CN=omreq local benchmark root
[ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,digitalSignature
subjectKeyIdentifier=hash
[leaf]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost,IP:127.0.0.1
`,
    );
    const req = ['req', '-nodes', '-newkey', 'rsa:2048', '-config', 'cert.cnf'];
    run(...req, '-x509', '-days', '1', '-extensions', 'ca', '-keyout', 'ca.key', '-out', 'ca.pem');
    run(...req, '-new', '-subj', '/CN=localhost', '-keyout', 'key.pem', '-out', 'leaf.csr');
    run(
      'x509',
      '-req',
      '-in',
      'leaf.csr',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-days',
      '1',
      '-extfile',
      'cert.cnf',
      '-extensions',
      'leaf',
      '-out',
      'cert.pem',
    );
    const read = (n) => readFileSync(join(tmp, n), 'utf8');
    return { cert: read('cert.pem'), key: read('key.pem'), ca: read('ca.pem') };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export async function startServer() {
  const child = spawn('node', [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout });
  const kill = () => child.kill();
  process.once('exit', kill);
  try {
    const info = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Benchmark server startup timeout')), 15000);
      timer.unref();
      child.once('error', reject);
      child.once('exit', (code) => reject(Error(`Benchmark server exited ${code}`)));
      lines.once('line', (line) => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(line));
        } catch (e) {
          reject(e);
        }
      });
    });
    const tmp = mkdtempSync(join(tmpdir(), 'omreq-bench-root-'));
    const caPath = join(tmp, 'ca.pem');
    writeFileSync(caPath, info.ca);
    const remove = () => rmSync(tmp, { recursive: true, force: true });
    process.once('exit', remove);
    return {
      info,
      caPath,
      stats: () => stats(info),
      async close() {
        process.off('exit', kill);
        process.off('exit', remove);
        try {
          if (child.exitCode === null && !child.signalCode) {
            const done = once(child, 'exit');
            child.kill();
            await done;
          }
        } finally {
          lines.close();
          remove();
        }
      },
    };
  } catch (e) {
    kill();
    throw e;
  }
}

export function output(report) {
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (process.env.OUT) writeFileSync(process.env.OUT, json);
  else process.stdout.write(json);
}

export function controlHeaders(h2) {
  return {
    accept: 'application/octet-stream',
    'user-agent': 'loopback-lab/1.0',
    'x-lab': 'control',
    'accept-encoding': 'identity',
    ...(h2 ? { priority: 'u=1, i' } : { connection: 'keep-alive' }),
  };
}

async function stats(info) {
  return new Promise((resolve, reject) => {
    get(`${info.plain}/stats`, { signal: AbortSignal.timeout(3000) }, (r) => {
      const chunks = [];
      r.on('data', (d) => chunks.push(d));
      r.on('error', reject);
      r.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch (error) {
          reject(error);
        }
      });
    }).on('error', reject);
  });
}

// Some native clients read the environment at process startup on Windows.
// Only this short-lived child receives the fixture's CA.
export async function withTrustedServer(measure) {
  if (process.argv.includes('--bench-client')) {
    const info = JSON.parse(readFileSync(0, 'utf8'));
    if (
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(info.plain) ||
      !/^https:\/\/127\.0\.0\.1:\d+$/.test(info.tls)
    )
      throw Error('Expected a local benchmark origin');
    await measure({ info, stats: () => stats(info) });
    return;
  }
  const server = await startServer();
  try {
    const worker = spawn(process.execPath, [...process.argv.slice(1), '--bench-client'], {
      stdio: ['pipe', 'inherit', 'inherit'],
      windowsHide: true,
      env: { ...process.env, SSL_CERT_FILE: server.caPath, NODE_EXTRA_CA_CERTS: server.caPath },
    });
    const done = once(worker, 'exit');
    worker.stdin.end(JSON.stringify(server.info));
    const [code, signal] = await done;
    if (code !== 0) throw Error(`Measurement process failed: ${signal ?? code}`);
  } finally {
    await server.close();
  }
}
