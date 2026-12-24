import { execFileSync } from 'node:child_process';
import { cargoBuild } from './cargo.mjs';

const { env } = cargoBuild();
for (const args of [
  ['fmt', '--all', '--check'],
  ['clippy', '--workspace', '--locked', '--all-targets', '--', '-D', 'warnings'],
  ['test', '--workspace', '--locked'],
]) {
  console.log(`cargo ${args.join(' ')}`);
  execFileSync('cargo', args, { env, stdio: 'inherit' });
}
