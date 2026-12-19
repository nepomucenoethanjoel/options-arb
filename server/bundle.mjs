// Bundles the server (and @options-arb/shared, which ships as TypeScript) into dist/index.mjs so
// production starts on plain node: no tsx transpile on every restart. npm dependencies stay external.
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const external = [...Object.keys(pkg.dependencies ?? {}).filter((d) => d !== '@options-arb/shared'), 'bufferutil', 'utf-8-validate'];

await build({
  entryPoints: [new URL('./src/index.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')],
  outfile: new URL('./dist/index.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  external,
  logLevel: 'info',
});
