// The commands of a project with all parts together: the real daemon, terminal host, hooks, git and shell, with e2e/fake-claude.cjs in place of
// Claude Code. What each part does by itself is tested in its own file.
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

async function until(find, what, ms = 10_000) {
  for (const end = Date.now() + ms; ;) {
    const found = await find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

describe('the commands of a project in a daemon', { skip, timeout: 90_000 }, () => {
  let root, data, project, keys, daemon, account;
  const lines = [], place = name => join(root, name);
  const parts = () => daemon.parts;
  const agent = async name => (await parts().agents.list()).agents.find(item => item.name === name);
  const idle = name => until(async () => (await agent(name)).status.state === 'idle', () => `${name} to be idle\n${lines.join('\n')}`);
  const log = () => (existsSync(keys) ? readFileSync(keys, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);
  const start = async () => { daemon = await startDaemon({ data, port: 0, log: line => lines.push(line) }); };
  const checks = async id => (await parts().changes.changes({ agent: id })).changes.checks;
  const checking = id => until(() => parts().runs.output(id, 'checks')[0]?.text, 'the output of the check');
  const ended = id => until(() => !parts().runs.active(id), 'the end of the checks');
  const send = (id, text) => parts().tasks.add({ project, title: text, text, agent: id }, { kind: 'person' }).task.id;
  const work = (folder, name) => { writeFileSync(join(folder, name), 'x\n'); git(folder, 'add', '.'); git(folder, 'commit', '-qm', name); };

  before(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-commands-')));
    [data, project, keys] = [place('data'), place('shop'), place('keys.jsonl')];
    for (const folder of [data, project]) mkdirSync(folder);
    git(project, 'init', '-q');
    // Both leave something that git ignores, as an install and a build do.
    writeFileSync(join(project, '.gitignore'), 'made/\n');
    writeFileSync(join(project, 'setup.cjs'), `const fs = require('node:fs');
if (fs.existsSync(${JSON.stringify(place('broken'))})) { console.error('no network'); process.exit(3); }
fs.mkdirSync('made', { recursive: true });
fs.writeFileSync('made/ready', process.env.XDEV_AGENTS_PROJECT);
`);
    writeFileSync(join(project, 'check.cjs'), `const fs = require('node:fs');
console.log('checking');
const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(place('go'))})) { clearInterval(timer); process.exit(fs.existsSync('bad.txt') ? 1 : 0); } }, 20);
`);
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
    await daemon.projects.setCommands({ path: project, setup: ['node setup.cjs'], checks: ['node check.cjs'] });
    account = (await daemon.accounts.add({ provider: 'claude', name: 'Work' })).id;
  });
  after(async () => {
    delete process.env.FAKE_CLAUDE_LOG;
    const host = findPtyHost(data);
    await daemon?.stop();
    if (host) { try { process.kill(host.pid); } catch { /* gone */ } await until(() => !processAlive(host.pid), 'the end of the pty host'); }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  test('the worktree is ready before the agent runs; when that fails it waits for the person, and nothing was started', async () => {
    writeFileSync(place('broken'), '');
    const { id, folder } = (await parts().agents.add({ name: 'web', account, project })).agent;
    await parts().agents.start({ agent: id });
    const { setup, terminal } = await until(async () => { const found = await agent('web'); return found.setup?.state === 'failed' && found; }, 'the end of the set-up');
    assert.deepEqual([setup.due, terminal, setup.commands.map(({ text, state, code }) => [text, state, code])], [true, undefined, [['node setup.cjs', 'failed', 3]]]);
    assert.match((await parts().agents.output({ agent: id, kind: 'setup' })).output[0].text, /no network/);
    assert.deepEqual(log(), []);
    rmSync(place('broken'));
    // Try again.
    await parts().agents.start({ agent: id });
    await idle('web');
    assert.equal(readFileSync(join(folder, 'made', 'ready'), 'utf8'), project);
    assert.equal((await agent('web')).setup.due, undefined);
  });

  test('a message that comes while the checks run waits, with no key to the terminal, and goes out after them', async () => {
    const { id, folder } = await agent('web');
    work(folder, 'one.txt');
    await parts().changes.check({ agent: id });
    await checking(id);
    const before = log().length, task = send(id, 'QUIET hello');
    parts().sender.sendNow(id);
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.deepEqual([log().length, (await agent('web')).hold], [before, 'checks']);
    writeFileSync(place('go'), '');
    await until(() => parts().tasks.list().tasks.find(item => item.id === task).messages[0].state === 'delivered', () => `the message\n${JSON.stringify(log().slice(-5))}`);
    await idle('web');
    // The message was behind them: they count.
    assert.deepEqual([(await checks(id)).passed, (await agent('web')).hold, (await agent('web')).checks.state], [true, undefined, 'passed']);
  });

  test('a turn that a person begins in the terminal while they run makes them count no more', async () => {
    rmSync(place('go'));
    const { id, terminal } = await agent('web');
    await parts().changes.check({ agent: id });
    await checking(id);
    const typedAt = parts().events.observed(id).promptAt ?? 0;
    await daemon.terminals.write(terminal, 'typed by hand\r');
    // Not only by the CLI: its hook runs in the background, and the daemon hears of the turn a moment later.
    await until(() => parts().events.observed(id).promptAt > typedAt, 'the prompt');
    writeFileSync(place('go'), '');
    await ended(id);
    const { passed, old, run } = await checks(id);
    assert.deepEqual([passed, run.state], [undefined, 'passed']);
    assert.match(old, /web was started or worked while they ran/);
    await idle('web');
  });

  test('a daemon that stops ends them, and the next one says so and sends what waited', async () => {
    rmSync(place('go'));
    const { id } = await agent('web');
    await parts().changes.check({ agent: id });
    await checking(id);
    const task = send(id, 'QUIET after the restart');
    await daemon.stop();
    await start();
    assert.deepEqual([(await agent('web')).checks.state, (await checks(id)).passed], ['stopped', undefined]);
    await until(() => parts().tasks.list().tasks.find(item => item.id === task).messages[0].state === 'delivered', () => `the message\n${JSON.stringify(log().slice(-5))}`);
    await idle('web');
  });

  test('a failed check stands in the way of a merge until the person says so', async () => {
    writeFileSync(place('go'), '');
    const { id, folder } = await agent('web');
    for (const [name, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid']]) git(project, 'config', name, value);
    work(folder, 'bad.txt');
    await parts().changes.check({ agent: id });
    await ended(id);
    const { tip, into, checks: found } = (await parts().changes.changes({ agent: id })).changes;
    assert.deepEqual([found.passed, found.run.state, found.run.commands[0].code], [undefined, 'failed', 1]);
    await assert.rejects(parts().changes.merge({ agent: id, tip, into }), error => error.status === 409 && /checks did not pass/.test(error.message));
    assert.ok((await parts().changes.merge({ agent: id, tip, into, anyway: true })).merged);
    assert.ok(existsSync(join(project, 'bad.txt')));
  });
});
