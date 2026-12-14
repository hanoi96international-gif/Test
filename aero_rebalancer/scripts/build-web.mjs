// Builds the app page: one script (engine + screens) plus the static files, into dist/web and into the
// assets of the Android app.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist', 'web');
const assets = join(root, 'android', 'app', 'src', 'main', 'assets', 'web');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
  entryPoints: [join(root, 'src', 'app', 'main.ts')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  // Android System WebView of Android 8 and newer (updated through the Play Store)
  target: ['chrome80'],
  minify: true,
  legalComments: 'none',
  outfile: join(out, 'app.js'),
  logLevel: 'warning',
});
// esbuild lowers new syntax to the target, but not new built-in functions: older WebViews do not have these
const code = readFileSync(join(out, 'app.js'), 'utf8');
const tooNew = ['structuredClone(', '.at(', '.findLast(', '.findLastIndex(', 'Object.hasOwn(', 'Array.fromAsync('].filter((api) =>
  code.includes(api),
);
if (tooNew.length) throw new Error(`app.js nutzt Funktionen, die ältere WebViews nicht kennen: ${tooNew.join(', ')}`);
for (const file of ['index.html', 'style.css', 'check.js']) cpSync(join(root, 'web', file), join(out, file));

if (existsSync(join(root, 'android'))) {
  rmSync(assets, { recursive: true, force: true });
  mkdirSync(assets, { recursive: true });
  cpSync(out, assets, { recursive: true });
}
const size = statSync(join(out, 'app.js')).size;
console.log(`Web-App gebaut: dist/web/app.js (${Math.round(size / 1024)} KB)`);
