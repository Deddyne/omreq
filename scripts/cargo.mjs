import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

// CMake's Visual Studio generator splits the BoringSSL NASM include path
// at spaces. Only relocate intermediate files. Cargo keeps final binaries
// under target and isolates nested workspaces with its manifest path hash.
export function cargoBuild(root = process.cwd(), env = process.env, platform = process.platform) {
  const path = platform === 'win32' ? win32 : posix;
  const target = path.resolve(root, env.CARGO_TARGET_DIR || env.CARGO_BUILD_TARGET_DIR || 'target');
  if (platform !== 'win32' || env.CARGO_BUILD_BUILD_DIR || !/\s/.test(target))
    return { target, env };
  const cache = [env.LOCALAPPDATA, env.CARGO_HOME, path.join(homedir(), '.cargo')].find(
    (dir) => dir && path.isAbsolute(dir) && !/\s/.test(dir),
  );
  if (!cache)
    throw Error('For NASM on Windows set CARGO_BUILD_BUILD_DIR to a private path without spaces');
  return {
    target,
    env: {
      ...env,
      CARGO_BUILD_BUILD_DIR: path.join(cache, 'omreq', 'cargo', '{workspace-path-hash}'),
    },
  };
}

// cmake-rs joins C compiler arguments into a CMake flags string. Preserve a
// single path remap when the checkout or toolchain directory contains spaces.
export function cPathMap([from, to]) {
  const value = `-ffile-prefix-map=${from}=${to}`;
  return /\s/.test(value) ? JSON.stringify(value) : value;
}
