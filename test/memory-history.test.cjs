// The history of a folder with memories (src/daemon/memory-history.ts), with the real git.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe, before, after } = require('node:test');
const { git: runner, GitFailure } = require('../dist/daemon/git.js');
const { MemoryHistory } = require('../dist/daemon/memory-history.js');
const { writeMemory } = require('../dist/daemon/memory-file.js');
const removeFolder = require('./remove-folder.cjs');

const saved = { ...process.env };
let root, count = 0;
const at = '2026-12-29T13:40:00.000Z';
const memory = (name, text) => ({ name, description: `About ${name}`, type: 'project', state: 'accepted', by: { agent: 'web', account: 'Work', at }, text });
function place() {
  const folder = join(root, `store ${++count}`);
  mkdirSync(join(folder, 'memory'), { recursive: true });
  return { folder, history: new MemoryHistory(runner({ dataFolder: root }), folder), put: (name, text) => writeFileSync(join(folder, 'memory', `${name}.md`), writeMemory(memory(name, text))) };
}
const objects = folder => execFileSync('git', ['-C', folder, 'cat-file', '--batch-all-objects', '--batch'], { encoding: 'utf8' });

describe('the history of the memories', () => {
  before(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-history-')));
    // What a person can have set for their own work.
    writeFileSync(join(root, 'ignore'), '*.md\n');
    writeFileSync(join(root, 'gitconfig'), `[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = /no/such/program\n[core]\n\tautocrlf = true\n\tsafecrlf = true\n\texcludesFile = ${join(root, 'ignore').replaceAll('\\', '/')}\n[init]\n\tdefaultBranch = trunk\n[log]\n\tshowRoot = false\n\tfollow = true\n`);
    Object.assign(process.env, { GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
  });
  after(() => {
    for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    removeFolder(root);
  });

  test('has each text once, the newest first, also with the settings of the person', async () => {
    const { folder, history, put } = place();
    assert.deepEqual(await history.revisions('redis'), []);
    put('redis', 'Port 1, tiếng Việt');
    await history.keep('Accepted', 'web <x>\n');
    put('other', 'Other');
    put('redis', 'Port 2');
    await history.keep('Changed', 'You');
    await history.keep('Changed', 'You');
    put('redis', 'Port 3\n\n---\n');
    await history.keep('Changed', '');
    const revisions = await history.revisions('redis');
    assert.deepEqual(revisions.map(({ memory }) => memory.text), ['Port 3\n\n---', 'Port 2', 'Port 1, tiếng Việt']);
    assert.ok(revisions.every(({ commit, at }) => /^[0-9a-f]{40,64}$/.test(commit) && !Number.isNaN(Date.parse(at))));
    assert.equal((await history.revisions('other')).length, 1);
    assert.deepEqual(await history.revisions('nothing'), []);
    assert.equal(execFileSync('git', ['-C', folder, 'log', '--format=%an', '--reverse'], { encoding: 'utf8' }).split('\n')[0], 'web x');
    assert.match(readFileSync(join(folder, 'memory', 'redis.md'), 'utf8'), /Port 3/);
  });

  test('forgets one of the first commit and leaves the texts of the others', async () => {
    const { history, put } = place();
    put('bad', 'Bad');
    put('good', 'Good');
    await history.keep('Accepted', 'web');
    await history.forget('bad');
    assert.deepEqual([(await history.revisions('good')).length, (await history.revisions('bad')).length], [1, 0]);
  });

  test('goes on after a git that was ended in the middle and left its locks', async () => {
    const { folder, history, put } = place();
    put('one', 'One');
    await history.keep('Accepted', 'web');
    for (const lock of ['index.lock', 'HEAD.lock', join('refs', 'heads', 'main.lock')]) writeFileSync(join(folder, '.git', lock), '');
    put('one', 'Two');
    await history.keep('Changed', 'You');
    assert.deepEqual((await history.revisions('one')).map(({ memory }) => memory.text), ['Two', 'One']);
  });

  test('keeps nothing beside the memories', async () => {
    const { folder, history, put } = place();
    put('one', 'One');
    writeFileSync(join(folder, 'project.json'), '{}');
    await history.keep('Accepted', 'web');
    assert.deepEqual(execFileSync('git', ['-C', folder, 'ls-files'], { encoding: 'utf8' }).trim(), 'memory/one.md');
  });

  test('forgets one for good and leaves the others', async () => {
    const { folder, history, put } = place();
    put('bad', 'Telltale one');
    await history.keep('Accepted', 'web');
    put('good', 'Good one');
    put('bad', 'Telltale two');
    await history.keep('Accepted', 'web');
    put('good', 'Good two');
    await history.keep('Changed', 'You');
    // Not committed yet, as after a stop in the wrong moment.
    put('late', 'Late');
    assert.match(objects(folder), /Telltale/);
    await history.forget('bad');
    rmSync(join(folder, 'memory', 'bad.md'));
    assert.doesNotMatch(objects(folder), /Telltale/);
    assert.deepEqual(await history.revisions('bad'), []);
    assert.deepEqual((await history.revisions('good')).map(({ memory }) => memory.text), ['Good two', 'Good one']);
    await history.keep('Deleted', 'You');
    assert.equal((await history.revisions('late')).length, 1);
    assert.doesNotMatch(objects(folder), /Telltale/);
    assert.equal(execFileSync('git', ['-C', folder, 'fsck', '--no-dangling'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(), '');
  });

  test('can forget the only one there is', async () => {
    const { folder, history, put } = place();
    await history.forget('never');
    put('bad', 'Telltale');
    await history.keep('Accepted', 'web');
    await history.forget('bad');
    rmSync(join(folder, 'memory', 'bad.md'));
    assert.equal(existsSync(join(folder, '.git')), false);
    put('next', 'Next');
    await history.keep('Accepted', 'web');
    assert.equal((await history.revisions('next')).length, 1);
  });

  test('goes on after a daemon that ended in the middle of a commit', async () => {
    const { folder, history, put } = place();
    put('one', 'One');
    await history.keep('Accepted', 'web');
    writeFileSync(join(folder, '.git', 'index.lock'), '');
    put('one', 'Two');
    await new MemoryHistory(runner({ dataFolder: root }), folder).keep('Changed', 'You');
    assert.equal((await history.revisions('one')).length, 2);
  });

  test('says when there is no git', async () => {
    const { folder } = place();
    const history = new MemoryHistory(runner({ dataFolder: root, program: () => { throw new Error('none'); } }), folder);
    await assert.rejects(history.keep('Accepted', 'web'), error => error instanceof GitFailure && error.kind === 'missing');
    // Nothing was kept, so there is nothing to forget.
    await history.forget('one');
  });
});
