// Production entry (`npm run start`): the prebuilt bundle when CI shipped one (deploy branch),
// otherwise the TypeScript source through tsx. dist/ is gitignored on main.
import { existsSync, statSync } from 'node:fs';

const bundle = new URL('./dist/index.mjs', import.meta.url);
if (existsSync(bundle)) {
  console.log(`[options-arb] starting the bundled server (built ${statSync(bundle).mtime.toISOString()})`);
  await import(bundle.href);
} else {
  const { register } = await import('tsx/esm/api');
  register();
  await import('./src/index.ts');
}
