import { resolve } from 'node:path';
import { invalid, keys } from './errors.js';
import { NATIVE_PACKAGES } from './native.js';

export type NativeTarget = 'darwin-arm64' | 'linux-x64' | 'win32-x64';

export interface OmreqBunPluginOptions {
  /**
   * Target platform/architecture (`'darwin-arm64'`, `'linux-x64'`, `'win32-x64'`).
   * Defaults to the build's compile target when recognized, or the current
   * `${process.platform}-${process.arch}`.
   */
  target?: NativeTarget;
  /**
   * Explicit path to the `omreq.node` binary to embed for `target`. Useful when
   * cross-compiling with `bun build --compile --target=...`.
   */
  nativePath?: string;
}

export interface OmreqBunPlugin {
  name: string;
  setup(build: {
    config?: {
      target?: string;
      compile?: boolean | string | { target?: string };
    };
    onResolve(
      options: { filter: RegExp; namespace?: string },
      callback: (args: {
        path: string;
        importer: string;
        resolveDir: string;
      }) =>
        | { path: string; namespace?: string; external?: boolean }
        | null
        | undefined
        | Promise<{ path: string; namespace?: string; external?: boolean } | null | undefined>,
    ): void;
    onLoad(
      options: { filter: RegExp; namespace?: string },
      callback: (args: {
        path: string;
      }) =>
        | { contents: string; loader?: 'js' | 'ts' | 'json' | 'file' | 'napi' }
        | null
        | undefined
        | Promise<
            { contents: string; loader?: 'js' | 'ts' | 'json' | 'file' | 'napi' } | null | undefined
          >,
    ): void;
  }): void;
}

const NATIVE_PACKAGE_FILTER = /^@omreq\/(darwin-arm64|linux-x64-gnu|win32-x64-msvc)$/;
const UNUSED_NAMESPACE = 'omreq-unused-native';

function parseBunTarget(value: string | undefined): NativeTarget | undefined {
  if (!value) return undefined;
  if (value.startsWith('bun-windows-x64')) return 'win32-x64';
  if (value.startsWith('bun-darwin-arm64')) return 'darwin-arm64';
  if (value.startsWith('bun-linux-x64') && !value.includes('musl')) return 'linux-x64';
  return undefined;
}

/**
 * Bun bundler plugin for `Bun.build({ compile: true, plugins: [omreqBunPlugin()] })`.
 * Ensures only the target platform's `@omreq/*` native addon is embedded, stubs
 * out unused platform packages, and supports explicit `nativePath` overrides for
 * cross-compilation.
 */
export function omreqBunPlugin(options: OmreqBunPluginOptions = {}): OmreqBunPlugin {
  if (!options || typeof options !== 'object') invalid('options: expected an object');
  keys(options, ['target', 'nativePath'], 'options');
  if (options.target !== undefined && !(options.target in NATIVE_PACKAGES))
    invalid(`target: expected one of ${Object.keys(NATIVE_PACKAGES).join(', ')}`);
  if (
    options.nativePath !== undefined &&
    (typeof options.nativePath !== 'string' || !options.nativePath.trim())
  )
    invalid('nativePath: expected a non-empty file path');
  const explicitTarget = options.target;
  const nativePath = options.nativePath ? resolve(options.nativePath) : undefined;
  return {
    name: 'omreq-bun-plugin',
    setup(build) {
      const compileTarget =
        typeof build.config?.compile === 'string'
          ? build.config.compile
          : typeof build.config?.compile === 'object' && build.config.compile !== null
            ? build.config.compile.target
            : undefined;
      const target =
        explicitTarget ??
        parseBunTarget(compileTarget) ??
        parseBunTarget(build.config?.target) ??
        `${process.platform}-${process.arch}`;
      const targetPackage = NATIVE_PACKAGES[target];
      build.onResolve({ filter: NATIVE_PACKAGE_FILTER }, (args) => {
        if (args.path === targetPackage) {
          return nativePath ? { path: nativePath } : undefined;
        }
        return { path: args.path, namespace: UNUSED_NAMESPACE };
      });
      build.onLoad({ filter: /.*/, namespace: UNUSED_NAMESPACE }, (args) => ({
        contents: `const err = new Error(${JSON.stringify(`Cannot find module '${args.path}'`)}); err.code = 'MODULE_NOT_FOUND'; throw err;`,
        loader: 'js',
      }));
    },
  };
}
