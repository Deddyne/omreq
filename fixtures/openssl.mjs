import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

let tool;

export function findOpenSSL(override = process.env.OMREQ_OPENSSL) {
  const candidates = override ? [override] : ['openssl'];
  if (!override && process.platform === 'win32') {
    for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(
      Boolean,
    )) {
      candidates.push(join(root, 'Git', 'usr', 'bin', 'openssl.exe'));
    }
    if (process.env.LOCALAPPDATA)
      candidates.push(
        join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'usr', 'bin', 'openssl.exe'),
      );
  }
  for (const path of candidates) {
    const run = spawnSync(path, ['version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    const version = run.stdout?.trim();
    if (run.status === 0 && /^(?:OpenSSL|LibreSSL) \S+/.test(version)) return { path, version };
  }
  throw Error(
    'The local TLS fixtures require OpenSSL. Install it on PATH or set OMREQ_OPENSSL to the executable. Run pnpm check:tools to verify.',
  );
}

export function openssl() {
  tool ??= findOpenSSL();
  return tool.path;
}
