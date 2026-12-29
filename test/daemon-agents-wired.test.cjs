// All parts together, as the daemon runs them: the real daemon, terminal host, hooks, git and tools, driven over the API of the page, with
// e2e/fake-claude.cjs in place of Claude Code. What each part does by itself is tested in its own file.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { after, before, describe, test } = require('node:test');
const { ptyLibrary } = require('../e2e/pty-harness.cjs');
const { startDaemon } = require('../dist/daemon/main.js');
const { findPtyHost, processAlive } = require('../dist/daemon/pty-client.js');

const skip = ptyLibrary().skip ?? false;
const git = (folder, ...args) => execFileSync('git', ['-C', folder, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' });

async function until(find, what, ms = 20_000) {
  for (const end = Date.now() + ms; ;) {
    const found = await find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

describe('the agents in a daemon', { skip, timeout: 120_000 }, () => {
  let root, data, project, keys, daemon, account;
  const parts = () => daemon.parts;
  const list = async () => (await parts().agents.list()).agents;
  const agent = async name => (await list()).find(item => item.name === name);
  const state = async name => (await agent(name)).status.state;
  const tasks = () => parts().tasks.list().tasks;
  const task = id => tasks().find(item => item.id === id);
  const show = () => JSON.stringify({ agents: parts().agents.all().map(({ id, name }) => [name, parts().agents.status(id).state, parts().sender.hold(id)]), tasks: tasks().map(({ title, column, messages, report }) => [title, column, messages.map(item => item.state), report]) }, null, 1);
  const log = () => (existsSync(keys) ? readFileSync(keys, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);
  const start = async () => { daemon = await startDaemon({ data, port: 0, log: line => lines.push(line) }); };
  const lines = [];
  const add = async (name, more = {}) => (await parts().agents.add({ name, account, project, ...more })).agent;
  const give = (name, title, by = { kind: 'person' }) => parts().tasks.add({ project, title, text: 'As it says.', agent: parts().agents.all().find(item => item.name === name).id }, by).task.id;

  before(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-wired-')));
    [data, project, keys] = [join(root, 'data'), join(root, 'shop'), join(root, 'keys.jsonl')];
    for (const folder of [data, project]) mkdirSync(folder);
    git(project, 'init', '-q');
    writeFileSync(join(project, 'readme.txt'), 'shop\n');
    git(project, 'add', '.');
    git(project, 'commit', '-qm', 'first');
    const windows = process.platform === 'win32', cli = join(root, windows ? 'claude.cmd' : 'claude'), script = join(__dirname, '..', 'e2e', 'fake-claude.cjs');
    writeFileSync(cli, windows ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(cli, 0o755);
    process.env.FAKE_CLAUDE_LOG = keys;
    await start();
    daemon.settings.set('claudeExecutable', cli);
    await daemon.projects.add({ path: project });
    await daemon.projects.trust({ path: project, trusted: true });
    account = (await daemon.accounts.add({ provider: 'claude', name: 'Work' })).id;
  });
  after(async () => {
    delete process.env.FAKE_CLAUDE_LOG;
    const host = findPtyHost(data);
    await daemon?.stop();
    if (host) { try { process.kill(host.pid); } catch { /* gone */ } await until(() => !processAlive(host.pid), 'the end of the pty host'); }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  test('a leader gets a task from the person, gives one to each of two agents in worktrees of their own, and closes them when they are done', async () => {
    const [lead, a, b] = [await add('lead', { leader: true }), await add('a'), await add('b')];
    assert.equal(new Set([lead.folder, a.folder, b.folder]).size, 3);
    for (const { folder } of [lead, a, b]) assert.equal(readFileSync(join(folder, 'readme.txt'), 'utf8').trim(), 'shop');
    for (const { id } of [lead, a, b]) await parts().agents.start({ agent: id });
    for (const name of ['lead', 'a', 'b']) await until(async () => await state(name) === 'idle', () => `${name} to be idle\n${show()}\n${lines.join('\n')}`);
    const first = give('lead', 'LEAD the others');
    await until(() => task(first).column === 'check', () => `the end of the leader's task\n${show()}\n${JSON.stringify(log().slice(-6), null, 1)}`);
    assert.equal(task(first).report.text, 'It is done.');
    const given = tasks().filter(item => item.by.kind === 'agent');
    assert.deepEqual(given.map(({ title, column, by }) => [title, column, by.name]).sort(), [['Part of a', 'done', 'lead'], ['Part of b', 'done', 'lead']]);
    for (const item of tasks()) assert.deepEqual(item.messages.map(message => message.state), ['delivered']);
    assert.match(log().find(({ prompt }) => /Part of a/.test(prompt)).prompt, /comes from the agent "lead"/);
  });

  test('a dialog holds everything back: the card needs the person, no key goes into it, and the next task starts after the turn', async () => {
    const asks = give('a', 'ASK first'), next = give('a', 'And then');
    await until(() => task(asks).column === 'needs', () => `the question\n${show()}`);
    assert.match((await agent('a')).status.detail, /Allow "npm install"\?/);
    parts().tasks.reply({ task: asks, text: 'Go on, please.' }, { kind: 'person' });
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.deepEqual(log().filter(entry => entry.state === 'dialog'), [], 'nothing was typed into the dialog');
    assert.equal(task(next).column, 'todo');
    const { terminal } = await agent('a');
    await daemon.terminals.write(terminal, '1');
    await until(() => task(next).column === 'check', () => `the second task\n${show()}`);
    assert.equal(log().find(entry => 'answered' in entry).answered, true);
    assert.deepEqual(task(asks).messages.map(message => message.state), ['delivered', 'delivered']);
    assert.equal(task(asks).column, 'check');
  });

  test('a turn that ends with an error keeps the tasks behind it', async () => {
    const fails = give('b', 'FAIL now'), behind = give('b', 'Behind it');
    await until(() => task(fails).column === 'needs', () => `the error\n${show()}`);
    assert.equal(task(fails).report.text, 'Please run /login');
    assert.equal(task(behind).column, 'todo');
    parts().tasks.close({ task: fails, dropped: true }, { kind: 'person' });
    await until(() => task(behind).column === 'check', () => `the task behind it\n${show()}`);
  });

  test('turns that are over before their first hook has written anything leave the agent idle', async () => {
    for (const end of ['FAIL', 'QUIET', 'FAIL', 'QUIET', 'FAIL', 'QUIET']) {
      const quick = give('b', `QUICK ${end}`);
      await until(() => task(quick).column === (end === 'FAIL' ? 'needs' : 'check'), () => `the end of ${end}\n${show()}`);
      parts().tasks.close({ task: quick }, { kind: 'person' });
      await until(async () => await state('b') === 'idle', () => `the agent to be idle\n${show()}`);
    }
  });

  test('the daemon stops while an agent works: the agent goes on, and the next daemon knows how it ended', async () => {
    const slow = give('a', 'SLOW work');
    await until(async () => await state('a') === 'working', () => `the work\n${show()}`);
    const { terminal } = await agent('a');
    await daemon.stop();
    await until(() => log().some(entry => /SLOW/.test(entry.prompt ?? '')), 'the prompt');
    await new Promise(resolve => setTimeout(resolve, 1_300));
    await start();
    await until(() => task(slow).column === 'check', () => `the end of the work\n${show()}`);
    assert.equal((await agent('a')).terminal, terminal);
    assert.deepEqual(task(slow).messages.map(message => message.state), ['delivered']);
    const after = give('a', 'One more');
    await until(() => task(after).column === 'check', () => `a task for an agent of the daemon before\n${show()}\n${lines.slice(-10).join('\n')}`);
    assert.equal(task(after).report.kind, 'done', 'it still reaches the tools');
  });

  test('an error that ends a turn while the daemon is stopped keeps the tasks behind it too', async () => {
    const fails = give('a', 'SLOW, then FAIL'), behind = give('a', 'Behind the error');
    await until(() => task(fails).messages[0]?.state === 'delivered', () => `the prompt\n${show()}`);
    await daemon.stop();
    await new Promise(resolve => setTimeout(resolve, 1_800));
    await start();
    await until(() => task(fails).column === 'needs', () => `the error\n${show()}`);
    assert.deepEqual([task(fails).report.text, task(behind).column], ['Please run /login', 'todo']);
    parts().tasks.close({ task: fails, dropped: true }, { kind: 'person' });
    await until(() => task(behind).column === 'check', () => `the task behind it\n${show()}`);
  });

  test('stopped and started again it goes on with the same conversation', async () => {
    const { id } = await agent('a');
    const session = parts().agents.find(id).sessionId;
    await parts().agents.stop({ agent: id });
    assert.equal(await state('a'), 'stopped');
    await parts().agents.start({ agent: id });
    await until(async () => await state('a') === 'idle', () => `the resumed agent\n${show()}`);
    assert.equal(parts().agents.find(id).sessionId, session);
    const again = give('a', 'After the start');
    await until(() => task(again).column === 'check', () => `its task\n${show()}`);
    assert.equal(log().at(-1).session, session);
  });

  test('a removed agent leaves a worktree with work in it, and its open tasks to the others', async () => {
    const a = await agent('a'), b = await agent('b');
    writeFileSync(join(a.folder, 'new.txt'), 'work');
    const open = give('a', 'QUIET SLOW');
    await until(async () => await state('a') === 'working', () => `the work\n${show()}`);
    const kept = await parts().agents.remove({ agent: a.id });
    assert.equal(kept.kept.path, a.worktree.path);
    assert.equal(readFileSync(join(a.folder, 'new.txt'), 'utf8'), 'work');
    assert.deepEqual([task(open).column, task(open).agent], ['todo', undefined]);
    assert.deepEqual(await parts().agents.remove({ agent: b.id }), { removed: true });
    assert.equal(existsSync(b.worktree.path), false);
    assert.equal(git(project, 'branch', '--list', 'xdev/agent/*').includes('xdev/agent/b'), false);
  });

  test('no Enter ever met a dialog, and no two messages came as one', () => {
    assert.deepEqual(log().filter(entry => entry.state === 'dialog' && entry.key !== undefined).map(({ key }) => key), ['1']);
    for (const { prompt } of log().filter(entry => entry.prompt)) assert.ok(prompt.split('Task: ').length <= 2, prompt);
  });
});
