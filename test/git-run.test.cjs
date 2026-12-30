// The runner of git commands (src/daemon/git.ts): what it says of a command that failed, took too long or wrote too much.
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe, before, after } = require('node:test');
const { AgentsError } = require('../dist/daemon/agent-types.js');
const { git, GitFailure, refusal } = require('../dist/daemon/git.js');

describe('git for the daemon', () => {
  let folder;
  before(() => { folder = mkdtempSync(join(tmpdir(), 'xdev-git-')); });
  // On Windows a git that was ended for its long output leaves a program that holds the folder for a moment.
  after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  test('gives the output, with a variable and an input of the caller', async () => {
    const run = git({ dataFolder: folder });
    await run(folder, ['init', '-q']);
    assert.equal(await run(folder, ['hash-object', '--stdin'], { input: 'one\n' }), '5626abf0f72e58d7a153368ba57db4c673c0e171');
    assert.equal(await run(folder, ['var', 'GIT_EDITOR'], { env: { GIT_EDITOR: 'mine' } }), 'mine');
    assert.match(await run(folder, ['config', 'core.hooksPath']), /\.no-hooks$/);
  });

  test('keeps the code and the output of a command that failed, and what fitted of one that wrote too much', async () => {
    const run = git({ dataFolder: folder });
    await assert.rejects(run(folder, ['config', 'no.such']), error => error instanceof GitFailure && error.kind === 'failed' && error.code === 1);
    await assert.rejects(run(folder, ['help', '-a'], { most: 100 }), error => error instanceof GitFailure && error.kind === 'much' && error.output.length === 100);
  });

  test('turns a failure into a sentence for the person', () => {
    const said = (kind, other) => { const error = refusal(new GitFailure(kind, 'fatal: no'), 'git could not look', other); assert.ok(error instanceof AgentsError); return error.message; };
    assert.equal(said('failed'), 'git could not look: fatal: no');
    assert.equal(said('late'), 'git could not look: git did not answer in time.');
    assert.equal(said('missing'), 'git was not found on this computer. Install it.');
    assert.equal(said('missing', 'or do without'), 'git was not found on this computer. Install it, or do without.');
    const other = new Error('mine');
    assert.equal(refusal(other, 'what'), other);
  });
});
