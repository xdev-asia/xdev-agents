const { buildSync } = require('esbuild');
const Module = require('node:module');
const { join } = require('node:path');

/** A module of src/ as the bundle of the app has it, for tests without Electron. */
module.exports = name => {
  const filename = join(__dirname, '..', 'src', `${name}.ts`);
  const { outputFiles } = buildSync({ entryPoints: [filename], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node22', external: ['electron', 'bufferutil', 'utf-8-validate'], logLevel: 'warning' });
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(join(__dirname, '..', 'src'));
  loaded._compile(outputFiles[0].text, filename);
  return loaded.exports;
};
