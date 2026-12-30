const { build } = require('esbuild');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { buildPackage } = require('../../scripts/pack-npm.cjs');
const { bundledPackages, notices } = require('../../scripts/licenses.cjs');
const pinned = require('./node.json');

// Everything the app is made of, in desktop/build/, for this system and this processor:
//
//   app/       the bundle of src/main.ts, which Electron runs
//   runtime/   the npm package of scripts/pack-npm.cjs with its dependencies, and a Node.js in bin/; the app copies it into the data folder
//              and runs the daemon there (src/runtime.ts)
//   cache/     the Node.js archives that were downloaded

const desktop = resolve(__dirname, '..'), root = resolve(desktop, '..'), out = join(desktop, 'build');
const target = `${process.platform}-${process.arch}`;

/** The archive of nodejs.org, checked against the sum in node.json each time it is used. */
async function nodeArchive() {
  const expected = pinned.sha256[target];
  if (!expected) throw new Error(`There is no Node.js for ${target} in scripts/node.json.`);
  const name = `node-v${pinned.version}-${target.replace('win32', 'win')}`, file = `${name}.${process.platform === 'win32' ? 'zip' : 'tar.gz'}`;
  const path = join(out, 'cache', file);
  if (!existsSync(path)) {
    const response = await fetch(`https://nodejs.org/dist/v${pinned.version}/${file}`);
    if (!response.ok) throw new Error(`${response.url} answered ${response.status}.`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.part`, Buffer.from(await response.arrayBuffer()));
    renameSync(`${path}.part`, path);
  }
  const sum = createHash('sha256').update(readFileSync(path)).digest('hex');
  if (sum !== expected) {
    rmSync(path, { force: true });
    throw new Error(`${file} has the SHA-256 ${sum}, and scripts/node.json says ${expected}.`);
  }
  return { name, path };
}

/** Puts the program and the license of Node.js into the runtime. */
async function addNode(runtime) {
  const { name, path } = await nodeArchive(), windows = process.platform === 'win32', program = windows ? 'node.exe' : 'node';
  const folder = mkdtempSync(join(out, 'cache', 'unpack-'));
  try {
    // The tar of Windows reads a zip; the one of Git for Windows, which can stand before it in the PATH, does not.
    execFileSync(windows ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar', ['-xf', path, '-C', folder, `${name}/LICENSE`, windows ? `${name}/${program}` : `${name}/bin/${program}`]);
    mkdirSync(join(runtime, 'bin'), { recursive: true });
    cpSync(join(folder, name, windows ? program : join('bin', program)), join(runtime, 'bin', program));
    cpSync(join(folder, name, 'LICENSE'), join(runtime, 'bin', 'LICENSE'));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Copies a package of the root's node_modules and what it depends on; the prebuilt files are optional dependencies, of which npm installed this system's. */
function addPackage(runtime, name, optional = false) {
  const from = join(root, 'node_modules', name), to = join(runtime, 'node_modules', name);
  if (existsSync(to)) return;
  if (!existsSync(from)) {
    if (optional) return;
    throw new Error(`${name} is not in node_modules: run npm ci in the root first.`);
  }
  cpSync(from, to, { recursive: true, dereference: true });
  const { dependencies = {}, optionalDependencies = {} } = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8'));
  for (const each of Object.keys(dependencies)) if (!(each in optionalDependencies)) addPackage(runtime, each);
  for (const each of Object.keys(optionalDependencies)) addPackage(runtime, each, true);
}

/** Names the runtime by what is in it, so that another build of the same version gets a folder of its own in the data folder. */
function sign(runtime, version) {
  const hash = createHash('sha256');
  const files = readdirSync(runtime, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort();
  for (const file of files) hash.update(file.slice(runtime.length).replace(/\\/g, '/')).update('\0').update(createHash('sha256').update(readFileSync(file)).digest());
  writeFileSync(join(runtime, 'runtime.json'), `${JSON.stringify({ id: `${version}-${hash.digest('hex').slice(0, 12)}`, version, node: pinned.version, target }, null, 2)}\n`);
}

async function main() {
  execFileSync(process.execPath, [join(root, 'scripts', 'build.cjs')], { stdio: 'inherit' });
  for (const folder of ['app', 'runtime']) rmSync(join(out, folder), { recursive: true, force: true });

  const runtime = await buildPackage({ out: join(out, 'runtime') });
  const { version, dependencies } = JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8'));
  for (const name of Object.keys(dependencies)) addPackage(runtime, name);
  if (!existsSync(join(runtime, 'node_modules', '@lydell', `node-pty-${target}`))) throw new Error(`The terminal library has no files for ${target} in node_modules: run npm ci in the root with this processor's Node.js.`);
  await addNode(runtime);
  sign(runtime, version);

  const { metafile } = await build({
    entryPoints: { main: join(desktop, 'src', 'main.ts') }, outdir: join(out, 'app'), bundle: true, platform: 'node', format: 'cjs', target: 'node24',
    external: ['electron', 'bufferutil', 'utf-8-validate'], metafile: true, legalComments: 'none', logLevel: 'warning', absWorkingDir: root
  });
  writeFileSync(join(out, 'app', 'main.js.LICENSE.txt'), notices(bundledPackages(metafile, root)));
  cpSync(join(desktop, 'assets', 'icon.png'), join(out, 'app', 'icon.png'));
  console.log(`Prepared ${out} for ${target}, version ${version}, Node.js ${pinned.version}`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
