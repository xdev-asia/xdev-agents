// The end of a program with everything it started, on Windows (src/daemon/end-program.ts). Elsewhere a group of programs is ended at once.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { existsSync, mkdtempSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe, before, after } = require('node:test');
const { endTree, killOrphans } = require('../dist/daemon/end-program.js');
const removeFolder = require('./remove-folder.cjs');

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe('the end of a tree of programs', { skip: process.platform !== 'win32' && 'only Windows has no groups', timeout: 60_000 }, () => {
  let folder;
  before(() => { folder = mkdtempSync(join(tmpdir(), 'xdev-end-')); });
  after(() => removeFolder(folder));

  /** The number that a program wrote into the file `name`. */
  async function pidIn(name) {
    const file = join(folder, name);
    for (const end = Date.now() + 15_000; !(existsSync(file) && readFileSync(file, 'utf8')); await new Promise(done => setTimeout(done, 20))) assert.ok(Date.now() < end, `no ${name}`);
    return Number(readFileSync(file, 'utf8'));
  }
  const stays = name => `require('fs').writeFileSync(${JSON.stringify(join(folder, name))}, String(process.pid)); setTimeout(() => {}, 40_000);`;
  /** Starts `script` in a program of its own, which goes on without the one that started it. */
  const starts = script => `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(script)}], { stdio: 'ignore', detached: true, windowsHide: true }).unref();`;
  const node = script => spawn(process.execPath, ['-e', script], { stdio: 'ignore', windowsHide: true });

  test('takes what the first one started', async () => {
    const root = node(`${starts(stays('below'))} ${stays('top')}`), pids = [await pidIn('top'), await pidIn('below')];
    assert.deepEqual([root.pid === pids[0], pids.map(alive)], [true, [true, true]]);
    await endTree(root.pid);
    assert.deepEqual(pids.map(alive), [false, false]);
  });

  test('finds what no longer hangs on the tree, with what that started, and leaves everything else', async () => {
    const other = node(stays('other')), others = await pidIn('other'), since = Date.now();
    const root = node(starts(`${starts(stays('leaf'))} ${stays('orphan')}`));
    if (root.exitCode === null) await once(root, 'exit');
    const pids = [await pidIn('orphan'), await pidIn('leaf')];
    assert.deepEqual(pids.map(alive), [true, true]);
    assert.equal(await killOrphans([root.pid], since - 60_000, since - 30_000), 0, 'they began at another time');
    assert.deepEqual(pids.map(alive), [true, true]);
    assert.ok(await killOrphans([root.pid], since, Date.now()) >= 2);
    assert.deepEqual([pids.map(alive), alive(others)], [[false, false], true]);
    other.kill();
  });
});
