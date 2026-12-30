// All parts together, as the daemon runs them: the real daemon, terminal host, hooks, git and tools, driven over the API of the page, with
// e2e/fake-claude.cjs in place of Claude Code. What each part does by itself is tested in its own file.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { after, before, describe, test } = require('node:test');
const { ptyLibrary } = require('../e2e/pty-harness.cjs');
const { findDaemon, provenRequest } = require('../dist/daemon/daemon-start.js');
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
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-wired-')));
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

  test('an agent whose account is not signed in says so, until the account is signed in', async () => {
    const file = join((await daemon.accounts.find(account)).configDir, 'signed-out');
    writeFileSync(file, '');
    const { id } = await add('early');
    await parts().agents.start({ agent: id });
    const { signedOut } = await until(async () => { const found = await agent('early'); return found.signedOut && found; }, 'the word of the CLI');
    assert.equal(signedOut, true);
    assert.equal((await daemon.accounts.list()).accounts[0].signedIn, false);
    rmSync(file);
    // The page looks at the accounts; without it the daemon asks again after 10 s.
    await until(async () => { await daemon.accounts.list(); return !(await agent('early')).signedOut; }, 'the sign-in');
    await parts().agents.remove({ agent: id });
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

  test('the work of an agent is looked at and merged over the routes of the page', async () => {
    const { port, key } = await findDaemon(data).then(({ info, key: own }) => ({ port: info.port, key: own }));
    const origin = { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' };
    const post = async (path, body, secret) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { ...origin, ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify(body) });
      return { status: response.status, ...await response.json() };
    };
    const { secret } = await post('/api/session', { code: (await provenRequest(port, key, 'code')).code });
    // Whoever makes the merge commit is the person; a computer of a test has none.
    git(project, 'config', 'user.name', 'Test');
    git(project, 'config', 'user.email', 'test@example.invalid');
    const { id, folder } = await add('c');
    await parts().agents.start({ agent: id });
    await until(async () => await state('c') === 'idle', () => `c to be idle\n${show()}`);
    writeFileSync(join(folder, 'cart.txt'), 'a cart\n');
    let { changes } = await post('/api/agents/changes', { agent: id }, secret);
    assert.deepEqual([changes.files, changes.noMerge.why], [[{ path: 'cart.txt', kind: 'added', added: 1, removed: 0 }], 'commit']);
    assert.deepEqual((await post('/api/agents/changes/file', { agent: id, path: 'cart.txt' }, secret)).file, { path: 'cart.txt', text: '@@ -0,0 +1 @@\n+a cart' });
    git(folder, 'add', '.');
    git(folder, 'commit', '-qm', 'A cart');
    ({ changes } = await post('/api/agents/changes', { agent: id }, secret));
    const busy = give('c', 'SLOW work');
    await until(async () => await state('c') === 'working', () => `the work\n${show()}`);
    assert.deepEqual(await post('/api/agents/merge', { agent: id, tip: changes.tip, into: changes.into }, secret), { status: 409, error: 'c is working. Merge when it is idle, or stop it first.' });
    await until(async () => task(busy).column === 'check' && await state('c') === 'idle', () => `the end of the work\n${show()}`);
    const { status, merged } = await post('/api/agents/merge', { agent: id, tip: changes.tip, into: changes.into }, secret);
    assert.deepEqual([status, merged], [200, { commit: git(project, 'rev-parse', 'HEAD').trim(), into: changes.into }]);
    assert.equal(readFileSync(join(project, 'cart.txt'), 'utf8').trim(), 'a cart');
  });

  test('what an agent of one account learns reaches one of another account when the person accepted it, and nobody else', async () => {
    const [home, third] = [(await daemon.accounts.add({ provider: 'claude', name: 'Home' })).id, (await daemon.accounts.add({ provider: 'claude', name: 'Third' })).id];
    const { memory } = parts();
    memory.settings({ project, on: true, accounts: [account, home] });
    const [web, api, out] = [await add('mem-web'), await add('mem-api', { account: home }), await add('mem-out', { account: third })];
    await parts().agents.start({ agent: web.id });
    const told = who => log().filter(entry => entry.told && entry.session === parts().agents.find(who.id).sessionId);
    const [first] = await until(() => told(web).length && told(web), 'the start text of the first');
    assert.match(first.told, /None is kept yet/);
    assert.deepEqual([first.source, first.ownMemory], ['startup', false]);

    const idle = name => until(async () => await state(name) === 'idle', () => `${name} to be idle\n${show()}`);
    await idle('mem-web');
    const learned = give('mem-web', `REMEMBER ${JSON.stringify({ name: 'tests-need-redis', description: 'The tests need Redis on port 6380', text: 'Port 6379 is taken.', type: 'project' })}`);
    await until(() => task(learned).column === 'check', () => `the proposal\n${show()}`);
    const { proposals: [proposal] } = memory.project(project);
    assert.deepEqual([proposal.by.agent, proposal.by.account, /^REMEMBER/.test(proposal.by.task)], ['mem-web', 'Work', true]);

    // Before the person said yes nobody is told of it.
    await parts().agents.start({ agent: api.id });
    assert.doesNotMatch((await until(() => told(api).length && told(api), 'the start text of the second'))[0].told, /Redis/);
    await memory.judge({ project, items: [{ proposal: proposal.id, accept: true }] });
    await idle('mem-api');
    const recall = give('mem-api', 'RECALL cổng REDIS'.replace('cổng', 'port'));
    await until(() => task(recall).column === 'check', () => `the search\n${show()}`);
    const asked = log().filter(entry => entry.session === parts().agents.find(api.id).sessionId);
    assert.match(asked.find(({ prompt }) => /RECALL/.test(prompt)).prompt, /1 memory of this project is new or changed/);
    assert.match(asked.find(({ tool }) => tool === 'xdev_read').text, /Port 6379 is taken/);
    assert.doesNotMatch(task(recall).messages[0].text, /memory of this project/, 'the task itself stays as the person wrote it');

    // Started again it hears of what is new, and the time after that of nothing.
    for (const more of [1, 0]) {
      const before = told(api).length;
      await parts().agents.stop({ agent: api.id });
      await parts().agents.start({ agent: api.id });
      await idle('mem-api');
      // The hook that tells and the one that says that it is idle run side by side.
      if (more) await until(() => told(api).length > before, 'the start text after the stop');
      assert.equal(told(api).length, before + more);
      if (more) assert.match(told(api).at(-1).told, /- memory:tests-need-redis \(new\)/);
    }
    await parts().agents.start({ agent: out.id });
    await idle('mem-out');
    const nothing = give('mem-out', 'RECALL port redis');
    await until(() => task(nothing).column === 'check', () => `the task of the third\n${show()}`);
    assert.equal(told(api).length, 2, 'also a while after its last start');
    assert.deepEqual([told(out).length, log().filter(entry => entry.tool === 'xdev_search').at(-1).isError], [0, true]);
    for (const { id } of [web, api, out]) await parts().agents.remove({ agent: id });
    assert.equal(existsSync(join(data, 'state', 'agent-memory', `${web.id}.json`)), false);
    memory.settings({ project, on: false, accounts: [] });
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
