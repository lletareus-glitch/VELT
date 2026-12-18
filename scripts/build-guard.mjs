import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const require = createRequire(path.join(rootDir, 'package.json'));

/**
 * Compiles `electron/velt_guard/index.ts` into a single CommonJS bundle at
 * `dist-electron/velt_guard.cjs` with zero source maps and no debug comments.
 *
 * This output is intentionally shaped to feed cleanly into:
 *   1. `javascript-obfuscator` (optional JS hardening)
 *   2. `bytenode` (V8 bytecode compilation -> `velt_guard.jsc`)
 *   3. Drop-in replacement by native `velt_guard.node` (C++ N-API + VMProtect)
 */
export async function buildGuard({ prod = false } = {}) {
  const esbuild = require('esbuild');
  const outDir = path.join(rootDir, 'dist-electron');
  const outFile = path.join(outDir, 'velt_guard.cjs');
  const entryFile = path.join(rootDir, 'electron', 'velt_guard', 'index.ts');

  fs.mkdirSync(outDir, { recursive: true });

  await esbuild.build({
    entryPoints: [entryFile],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    sourcemap: false,
    minify: prod,
    legalComments: 'none',
    external: ['*.node'],
    define: {
      'process.env.VELT_BUILD_WATERMARK': JSON.stringify(
        process.env.VELT_BUILD_WATERMARK || (prod ? 'VELT-RELEASE' : 'MVP-LOCAL')
      ),
    },
  });

  // Remove any stale sourcemap if one ever existed
  const mapFile = `${outFile}.map`;
  if (fs.existsSync(mapFile)) {
    fs.rmSync(mapFile, { force: true });
  }

  // Also bundle standalone `ws-hub.cjs` (with `ws` bundled in) so packaged `resources/bridge/`
  // works offline without requiring a separate `node_modules` directory.
  const hubOutFile = path.join(outDir, 'ws-hub.cjs');
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'bridge', 'ws-hub.mjs')],
    outfile: hubOutFile,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    sourcemap: false,
    minify: prod,
    legalComments: 'none',
    external: ['*.node', 'bufferutil', 'utf-8-validate'],
  });

  return outFile;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const prod = process.argv.includes('--prod') || process.env.NODE_ENV === 'production';
  buildGuard({ prod })
    .then((outFile) => {
      console.log(`[VELT Guard] Built ${path.relative(rootDir, outFile)} (${prod ? 'prod' : 'dev'}, no sourcemap)`);
    })
    .catch((err) => {
      console.error('[VELT Guard] Build failed:', err);
      process.exit(1);
    });
}
