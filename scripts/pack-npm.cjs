const { build } = require('esbuild');
const { spawnSync } = require('node:child_process');
const { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { bundledPackages, notices } = require('./licenses.cjs');

// Builds the npm package in build/npm/. Run it after `npm run build`: it bundles the daemon in dist/ and copies the page and media/.
//
//   node scripts/pack-npm.cjs          build the folder
//   node scripts/pack-npm.cjs --pack   and then `npm pack` it into build/ (the tarball, which is ignored by git)
//
// Everything is bundled except the terminal library, which has native files and is the package's one dependency (src/daemon/node-pty.ts).

const root = resolve(__dirname, '..');
const defaultOut = join(root, 'build', 'npm');
const terminalLibrary = '@lydell/node-pty';
// ws can use the last two when they are installed; neither is, so they stay out of the bundle.
const external = [terminalLibrary, 'node-pty', 'bufferutil', 'utf-8-validate'];

/** Bundles `entryPoints` (name -> file) into `outdir`; returns the node_modules folders that went into the bundles. */
async function bundle(entryPoints, outdir, extra = {}) {
  const { metafile } = await build({
    // The ES module build first: jsonc-parser's main is a UMD file that requires its parts by a `require` it is handed, which esbuild cannot follow.
    entryPoints, outdir, bundle: true, platform: 'node', format: 'cjs', target: 'node22', external, mainFields: ['module', 'main'],
    metafile: true, legalComments: 'none', logLevel: 'warning', absWorkingDir: root, ...extra
  });
  return bundledPackages(metafile, root);
}

async function buildPackage({ out = defaultOut } = {}) {
  const dist = join(root, 'dist'), daemon = join(dist, 'daemon');
  const { name, version, description, license, repository, bugs, engines, dependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const file of ['daemon/cli.js', 'web/app.js']) {
    if (!existsSync(join(dist, file))) throw new Error(`dist/${file} is missing: run npm run build first.`);
  }
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'dist', 'web'), { recursive: true });

  const packages = [
    // The command carries the shebang; `npm install` makes the bin file executable.
    ...await bundle({ cli: join(daemon, 'cli.js') }, join(out, 'dist', 'daemon'), { banner: { js: '#!/usr/bin/env node' } }),
    ...await bundle({ main: join(daemon, 'main.js'), 'pty-host-main': join(daemon, 'pty-host-main.js') }, join(out, 'dist', 'daemon'))
  ];
  writeFileSync(join(out, 'THIRD-PARTY-NOTICES.txt'), `${notices([...new Set(packages)].sort())}
The page (dist/web/app.js) bundles the code listed in dist/web/app.js.LICENSE.txt.
`);
  for (const file of ['app.js', 'app.css', 'app.js.LICENSE.txt']) cpSync(join(dist, 'web', file), join(out, 'dist', 'web', file));
  cpSync(join(root, 'media'), join(out, 'media'), { recursive: true });
  for (const file of ['LICENSE', 'NOTICE', 'README.md']) cpSync(join(root, file), join(out, file));
  writeFileSync(join(out, 'package.json'), `${JSON.stringify({
    name, version, description, license, repository, bugs,
    homepage: 'https://github.com/xdev-asia/xdev-agents#readme',
    keywords: ['ai', 'agents', 'claude-code', 'codex', 'gemini-cli', 'terminal'],
    bin: { [name]: 'dist/daemon/cli.js' },
    engines,
    files: ['dist', 'media', 'README.md', 'LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES.txt'],
    dependencies: { [terminalLibrary]: dependencies[terminalLibrary] }
  }, null, 2)}\n`);
  return out;
}

/** `npm pack` in `folder`: `dryRun` lists the files and the size without writing the tarball. Returns npm's JSON for the package. */
function npmPack(folder, { dryRun = false, destination } = {}) {
  const args = ['pack', ...(dryRun ? ['--dry-run'] : []), '--json', ...(destination ? ['--pack-destination', destination] : []), '--ignore-scripts'];
  // npm's own script, run by this Node.js: from the npm that started us, else the one that ships beside node (Windows), else `npm` on the PATH.
  const beside = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const cli = [process.env.npm_execpath, beside].find(path => path && /\.c?js$/.test(path) && existsSync(path));
  const result = cli
    ? spawnSync(process.execPath, [cli, ...args], { cwd: folder, encoding: 'utf8' })
    : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd: folder, encoding: 'utf8', shell: process.platform === 'win32' });
  if (result.status !== 0) throw new Error(`npm pack failed: ${result.stderr || result.error}`);
  return JSON.parse(result.stdout)[0];
}

module.exports = { buildPackage, npmPack };

if (require.main === module) {
  (async () => {
    const out = await buildPackage();
    console.log(`Built ${out}`);
    if (process.argv.includes('--pack')) {
      const packed = npmPack(out, { destination: join(root, 'build') });
      console.log(`${packed.filename}: ${packed.size} bytes packed, ${packed.unpackedSize} unpacked, ${packed.entryCount} files`);
    }
  })().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
