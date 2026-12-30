const { build } = require('esbuild');
const { spawnSync } = require('node:child_process');
const { mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { bundledPackages, notices } = require('./licenses.cjs');

// `npm run build`: src/ compiled into dist/, and the page (src/web/main.tsx: React, @xdev-asia/ui and xterm.js) bundled into
// dist/web/app.js and app.css, which the daemon serves under /web/ (src/daemon/web-shell.ts), with the licenses of what is in it.

const root = resolve(__dirname, '..');
const dist = join(root, 'dist');

async function main() {
  rmSync(dist, { recursive: true, force: true });
  const { status } = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', join(root, 'tsconfig.json')], { stdio: 'inherit' });
  if (status !== 0) throw new Error('tsc failed.');
  const outdir = join(dist, 'web');
  mkdirSync(outdir, { recursive: true });
  const { metafile } = await build({
    entryPoints: { app: join(root, 'src', 'web', 'main.tsx') }, outdir, bundle: true, platform: 'browser', format: 'iife', target: ['es2022'],
    jsx: 'automatic', minify: true, metafile: true, legalComments: 'none', logLevel: 'warning', absWorkingDir: root,
    define: { 'process.env.NODE_ENV': '"production"' }
  });
  writeFileSync(join(outdir, 'app.js.LICENSE.txt'), notices(bundledPackages(metafile, root)));
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
