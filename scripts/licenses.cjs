const { readFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');

// The licenses of the packages that esbuild put into a bundle.

/** The node_modules folders that went into the outputs of an esbuild metafile. */
function bundledPackages(metafile, root) {
  const folders = new Set();
  for (const output of Object.values(metafile.outputs)) {
    for (const input of Object.keys(output.inputs)) {
      const found = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input.replace(/\\/g, '/'));
      if (found) folders.add(resolve(root, found[1]));
    }
  }
  return [...folders].sort();
}

function licenseFile(folder) {
  for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license']) {
    try { return readFileSync(join(folder, name), 'utf8').trim(); } catch { /* try the next name */ }
  }
  return undefined;
}

function licenseOf(folder) {
  const own = licenseFile(folder);
  if (own) return own;
  const { name, license } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
  // Some packages of xterm.js ship no LICENSE file; it is the one of @xterm/xterm.
  const shared = name.startsWith('@xterm/') && license === 'MIT' ? licenseFile(join(dirname(folder), 'xterm')) : undefined;
  if (!shared) throw new Error(`${name} has no license file: its text must be in the notices.`);
  return shared;
}

/** The text of a notices file: the name and the license of each package. */
const notices = folders => `${folders.map(folder => `${folder.replace(/\\/g, '/').split('node_modules/').at(-1)}\n\n${licenseOf(folder)}`).join('\n\n---\n\n')}\n`;

module.exports = { bundledPackages, notices };
