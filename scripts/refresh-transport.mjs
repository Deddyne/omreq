// Developer maintenance only. Builds verify the manifest; they never refresh it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [name, original] = process.argv.slice(2);
assert(
  name && original,
  'Usage: node scripts/refresh-transport.mjs <crate> <verified-original-directory>',
);
const manifestPath = 'patches/vendor-manifest.json';
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const entry = manifest.packages.find((p) => p.name === name);
assert(entry, 'Unknown vendored crate');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
for (const [file, expected] of Object.entries(entry.baseFiles))
  assert.equal(sha(readFileSync(resolve(original, file))), expected, `Wrong original: ${file}`);
function files(path, prefix = '') {
  return readdirSync(path, { withFileTypes: true }).flatMap((item) =>
    item.isDirectory()
      ? files(`${path}/${item.name}`, `${prefix}${item.name}/`)
      : [`${prefix}${item.name}`],
  );
}
const root = `vendor/${name}`;
const paths = [
  'Cargo.toml',
  'LICENSE',
  ...(existsSync(`${root}/build.rs`) ? ['build.rs'] : []),
  ...files(`${root}/src`, 'src/'),
].sort();
entry.effectiveFiles = Object.fromEntries(
  paths.map((file) => [file, sha(readFileSync(`${root}/${file}`))]),
);
entry.modifiedFiles = paths.filter((file) => entry.effectiveFiles[file] !== entry.baseFiles[file]);
const temp = mkdtempSync(join(tmpdir(), 'omreq-refresh-'));
const emptyFile = join(temp, 'empty');
writeFileSync(emptyFile, '');
let patch = '';
try {
  for (const file of entry.modifiedFiles) {
    const base = resolve(original, file);
    const hasBase = existsSync(base);
    const result = spawnSync(
      'git',
      [
        '-c',
        'core.autocrlf=false',
        // Empty context lines are valid without a single trailing space.
        '-c',
        'diff.suppressBlankEmpty=true',
        'diff',
        '--no-index',
        '--no-ext-diff',
        '--no-color',
        '--binary',
        '--',
        hasBase ? base : emptyFile,
        resolve(root, file),
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    if (result.status !== 1)
      throw Error(
        `git diff failed for ${file} (status ${result.status}): ${result.stderr || result.error}`,
      );
    const out = result.stdout.replaceAll('\r\n', '\n');
    const hunkStart = out.indexOf('\n@@ ');
    assert(hunkStart >= 0, `Missing diff hunk for ${file}`);
    patch += `--- ${hasBase ? `a/${file}` : '/dev/null'}\n+++ b/${file}${out.slice(hunkStart)}`;
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
writeFileSync(entry.patch, patch);
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(
  `Refreshed ${name}: review ${entry.modifiedFiles.length} changed files and ${entry.patch}`,
);
