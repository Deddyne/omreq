import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fixture } from '../fixtures/server.mjs';
import { nativeDirs, TARGETS } from './native-target.mjs';

const windows = process.platform === 'win32';

// Windows package managers may be .cmd launchers. Keep absolute checkout
// and temp paths in cwd/environment, outside the command interpreter.
function invocation(binary, args) {
  if (!windows) return [binary, args];
  if (binary === 'node') return [process.execPath, args];
  if (!['npm', 'pnpm', 'bun'].includes(binary) || args.some((arg) => !/^[\w./\\:@+-]+$/.test(arg)))
    throw Error('Unexpected package manager command');
  return [process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', binary, ...args]];
}

const packagesDir = resolve('artifacts/packages');
mkdirSync(packagesDir, { recursive: true });
// Install logs and the matrix go here; artifacts/ is untracked, so a clean CI
// checkout does not have it.
mkdirSync('artifacts/qualification', { recursive: true });
const report = [];
const packages = [];
// Every platform package is served so package managers can resolve (and skip)
// the optional dependencies of other platforms; only this platform's has a binary.
for (const dir of [...nativeDirs, 'packages/omreq']) {
  const [executable, args] = invocation('pnpm', [
    'pack',
    '--pack-destination',
    relative(dir, packagesDir),
  ]);
  execFileSync(executable, args, { cwd: dir, stdio: 'pipe' });
  const original = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  // pnpm names a scoped tarball without '@' and with '-' for '/'.
  const tarball = original.name.replace(/^@/, '').replace('/', '-');
  const tgz = `${tarball}-${original.version}.tgz`;
  const file = join(packagesDir, tgz);
  const data = readFileSync(file),
    manifest = JSON.parse(
      execFileSync('tar', ['-xOf', tgz, 'package/package.json'], {
        cwd: packagesDir,
        encoding: 'utf8',
      }),
    );
  const files = execFileSync('tar', ['-tzf', tgz], { cwd: packagesDir, encoding: 'utf8' })
    .trim()
    .split(/\r?\n/);
  if (files.some((f) => /\.(pem|key)$|\/tests\/|\/fixtures\/|\.env|Cargo\.toml/.test(f)))
    throw Error('Unexpected tarball content');
  if (manifest.scripts?.install || manifest.scripts?.postinstall)
    throw Error('Install-time scripts are prohibited');
  if (
    manifest.name === 'omreq' &&
    Object.values(TARGETS).some(
      (t) => manifest.optionalDependencies[t.package] !== manifest.version,
    )
  )
    throw Error('Root/native dependencies must be exact');
  packages.push({
    manifest,
    data,
    file,
    integrity: `sha512-${createHash('sha512').update(data).digest('base64')}`,
    files,
    sha256: createHash('sha256').update(data).digest('hex'),
  });
}
const lookup = new Map(packages.map((p) => [p.manifest.name, p]));
let registryRequests = 0;
const registry = http.createServer((req, res) => {
  registryRequests++;
  const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname.slice(1));
  const p = lookup.get(path);
  if (p) {
    res.setHeader('content-type', 'application/json');
    const v = p.manifest.version;
    res.end(
      JSON.stringify({
        name: p.manifest.name,
        'dist-tags': { latest: v },
        versions: {
          [v]: {
            ...p.manifest,
            dist: { tarball: `${registryUrl}/${p.manifest.name}.tgz`, integrity: p.integrity },
          },
        },
      }),
    );
    return;
  }
  const tar = packages.find((p) => path === `${p.manifest.name}.tgz`);
  if (tar) {
    res.setHeader('content-type', 'application/octet-stream');
    res.end(tar.data);
    return;
  }
  if (path.includes('/-/npm/')) {
    res.setHeader('content-type', 'application/json');
    res.end('{}');
    return;
  }
  res.writeHead(307, { location: `https://registry.npmjs.org/${path}` });
  res.end();
});
registry.listen(0, '127.0.0.1');
await once(registry, 'listening');
const registryUrl = `http://127.0.0.1:${registry.address().port}`;
async function command(binary, args, options = {}) {
  return await new Promise((resolve, reject) => {
    const [executable, argv] = invocation(binary, args);
    const p = spawn(executable, argv, {
      ...options,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    p.stdout.on('data', (b) => (log += b));
    p.stderr.on('data', (b) => (log += b));
    const timer = setTimeout(() => {
      p.kill('SIGKILL');
      reject(Error('Install subprocess deadline exceeded'));
    }, 120000);
    p.on('error', reject);
    p.on('exit', (status) => {
      clearTimeout(timer);
      if (status !== 0) reject(Error(`${binary} ${args.join(' ')} exited ${status}\n${log}`));
      else resolve(log);
    });
  });
}
const fixtureServer = await fixture();
try {
  for (const manager of ['npm', 'pnpm', 'bun']) {
    // Exercise consumer paths containing spaces on every platform.
    const dir = mkdtempSync(join(tmpdir(), `omreq pack ${manager}-`));
    try {
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'omreq-clean-consumer', version: '1.0.0', private: true }),
      );
      // Unix: a PATH that only offers the runtimes and failing compiler stubs
      // proves installation never compiles. Windows keeps its PATH.
      const guard = join(dir, 'bin');
      const marker = join(dir, 'compiler-used');
      if (!windows) {
        mkdirSync(guard);
        for (const name of ['rustc', 'cargo', 'cmake', 'clang', 'cc', 'c++'])
          writeFileSync(
            join(guard, name),
            '#!/bin/sh\necho forbidden > "$OMREQ_FORBIDDEN_TOOL_MARKER"\nexit 97\n',
            { mode: 0o755 },
          );
        for (const name of ['node', 'npm', 'pnpm', 'bun']) {
          const path = execFileSync('which', [name], { encoding: 'utf8' }).trim();
          symlinkSync(path, join(guard, name));
        }
      }
      const tool = (name) => (windows ? name : join(guard, name));
      const env = {
        ...process.env,
        ...(windows ? {} : { PATH: `${guard}:/usr/bin:/bin` }),
        OMREQ_FORBIDDEN_TOOL_MARKER: marker,
        npm_config_cache: join(dir, 'npm-cache'),
        BUN_INSTALL_CACHE_DIR: join(dir, 'bun-cache'),
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
      };
      const opts = { cwd: dir, env };
      const version = await command(tool(manager), ['--version'], opts);
      const install = manager === 'npm' ? ['install'] : ['add'];
      const flags = manager === 'pnpm' ? ['--store-dir', './pnpm-store'] : [];
      let log = await command(
        tool(manager),
        [
          ...install,
          `omreq@${lookup.get('omreq').manifest.version}`,
          '--registry',
          registryUrl,
          ...flags,
        ],
        opts,
      );
      const smoke = `const a=require('omreq');(async()=>{const b=await import('omreq');if(a.createClient!==b.createClient)throw Error('different loaders');const c=a.createClient();const r=await c.get(${JSON.stringify(`${fixtureServer.url}/echo`)});const v=await r.json();if(v.method!=='GET')throw Error('request failed');await c.close();console.log(JSON.stringify(a.getRuntimeInfo()));})().catch(e=>{console.error(e);process.exitCode=1;});`;
      // A file, not -e: Windows runs package managers through cmd, which mangles quotes.
      writeFileSync(join(dir, 'smoke.cjs'), smoke);
      log += await command(tool('node'), ['smoke.cjs'], opts);
      log += await command(tool('bun'), ['smoke.cjs'], opts);
      rmSync(join(dir, 'node_modules'), { recursive: true, force: true });
      const before = registryRequests;
      log += await command(
        tool(manager),
        ['install', '--offline', '--ignore-scripts', ...flags, '--registry', registryUrl],
        opts,
      );
      if (registryRequests !== before) throw Error('Offline install contacted the registry');
      log += await command(tool('node'), ['smoke.cjs'], opts);
      log += await command(tool('bun'), ['smoke.cjs'], opts);
      const consumer = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (Object.keys(consumer.dependencies ?? {}).join(',') !== 'omreq')
        throw Error('Consumer manifest must contain only the requested dependency');
      if (existsSync(marker)) throw Error('Consumer installation invoked a compiler');
      writeFileSync(`artifacts/qualification/install-${manager}.log`, log);
      report.push({
        manager,
        version: version.trim(),
        ordinaryInstall: 'pass',
        offlineIgnoreScriptsInstall: 'pass',
        esmCjsNode: 'pass',
        bun: 'pass',
        compilerInvocations: 0,
      });
      console.log(`${manager}: normal + offline --ignore-scripts + Node/Bun ESM/CJS passed`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  writeFileSync(
    'artifacts/qualification/install-matrix.json',
    `${JSON.stringify(
      {
        packages: packages.map(({ manifest, file, files, sha256, integrity }) => ({
          name: manifest.name,
          version: manifest.version,
          file,
          files,
          sha256,
          integrity,
        })),
        consumers: report,
        limitations: [
          'Compiler guard simulates unavailable build tools on the current OS; this is not a clean minimum-OS machine.',
          'Different-architecture lockfile recovery and missing optional native package installation remain additional alpha scenarios.',
        ],
      },
      null,
      2,
    )}\n`,
  );
} finally {
  await fixtureServer.close();
  await new Promise((r) => registry.close(r));
}
