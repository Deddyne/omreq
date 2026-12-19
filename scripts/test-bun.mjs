import { spawnSync } from 'node:child_process';

const win = process.platform === 'win32';
const result = spawnSync(
  win ? (process.env.ComSpec ?? 'cmd.exe') : 'bun',
  win ? ['/d', '/s', '/c', 'bun', 'test', 'tests/'] : ['test', 'tests/'],
  { stdio: 'inherit', timeout: 120000 },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
