import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Each ESM entry re-exports its CJS bindings so both loaders share classes and error brands.
// It has named exports only, so `import omreq from 'omreq'` must not typecheck either:
// *.d.mts re-exports the CJS declarations, which have no default export.
for (const entry of ['index', 'bun-plugin']) {
  const exports = Object.keys(require(`../packages/omreq/dist/${entry}.js`)).filter(
    (k) => k !== '__esModule',
  );
  await writeFile(
    `packages/omreq/dist/${entry}.mjs`,
    `import api from './${entry}.js';\n${exports.map((name) => `export const ${name} = api.${name};`).join('\n')}\n`,
  );
  await writeFile(`packages/omreq/dist/${entry}.d.mts`, `export * from './${entry}.js';\n`);
}
