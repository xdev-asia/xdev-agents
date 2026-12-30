// The agents (src/daemon/agents.ts): kept in state/agents.json, started in a terminal of their account with the settings, the tools and the
// session, and in the right state after every way a terminal can end. The other parts are stand-ins; the last tests use the real terminal
// host with a stand-in for the CLI.
const assert = require('node:assert/strict');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe } = require('node:test');

const harness = require(join(__dirname, '..', 'e2e', 'pty-harness.cjs'));
const { waitUntil, client } = harness;
const { DaemonAccounts } = require('../dist/daemon/accounts.js');
const { AgentsError } = require('../dist/daemon/agent-types.js');
const { DaemonAgents } = require('../dist/daemon/agents.js');
const { CommandRuns } = require('../dist/daemon/command-runs.js');
const { loadOrCreateKey } = require('../dist/daemon/auth.js');
const { DaemonProjects } = require('../dist/daemon/projects.js');
const { DaemonSettings } = require('../dist/daemon/settings.js');
const { DaemonTerminals } = require('../dist/daemon/terminals.js');

const skip = harness.ptyLibrary().skip ?? false;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const other = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

const folder = () => mkdtempSync(join(tmpdir(), 'xdev-daemon-agents-'));
/** Best effort: on Windows a program that is still ending keeps its folder. */
const remove = path => { try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left in the temporary folder */ } };
const turn = () => new Promise(resolve => setImmediate(resolve));
const refused = (status, pattern) => error => {
  assert.ok(error instanceof AgentsError, String(error?.stack ?? error));
  assert.equal(error.status, status, error.message);
  assert.match(error.message, pattern);
  return true;
};

/** A program that can stand as a CLI: `script` run by Node.js with the arguments it was given. */
function program(directory, name, script) {
  const windows = process.platform === 'win32', file = join(directory, windows ? `${name}.cmd` : name);
  writeFileSync(file, windows ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

/** The terminal host, without one: what was opened, and the events that DaemonTerminals would send. */
function standInTerminals() {
  const open = new Map(), opened = [];
  const terminals = {
    opened, onEvent: undefined, onOpen: undefined, slots: [],
    async list() { return { terminals: [...open.values()].map(({ id, name, pid }) => ({ id, name, pid })), records: [] }; },
    envOf: id => open.get(id)?.env,
    async open(options) {
      await terminals.onOpen?.(options);
      const info = { id: `t${opened.length + 1}`, pid: 1000 + opened.length, ...options };
      opened.push(info);
      open.set(info.id, info);
      return info;
    },
    end(id, exit) { if (open.delete(id)) terminals.onEvent?.({ type: 'terminal.closed', terminal: id, exit }); },
    async close(id) {
      if (!open.has(id)) throw Object.assign(new Error(`No terminal ${id}.`), { status: 404 });
      terminals.end(id, { reason: 'user' });
      return { closed: true };
    },
    async closeWhere(env) {
      for (const { id, env: own } of [...open.values()]) if (Object.entries(env).every(([name, value]) => own[name] === value)) terminals.end(id, { reason: 'host' });
    },
    async reserveSlot() { return terminals.slots.shift(); },
    async releaseSlot(slot) { terminals.slots.push(slot); },
    /** The arguments of the last start as one text, without what PowerShell needs around them on Windows. */
    args: () => opened.at(-1).shellArgs.join(' ').replaceAll('\'', '').replace('; exit $LASTEXITCODE', ''),
  };
  return terminals;
}

/** The events of the hooks: a test says what they add up to. A new run is `stopped` until its first event, with the session of the one before. */
function standInEvents(clock) {
  const observed = new Map(), calls = [];
  const get = agent => observed.get(agent) ?? { state: 'unknown', since: 0 };
  const stopped = agent => { const { state, since, session } = get(agent); observed.set(agent, { state: 'stopped', since: state === 'stopped' ? since : clock.now, session }); };
  const act = { follow() {}, started: stopped, ended: stopped, forget: agent => observed.delete(agent) };
  return {
    calls, set: (agent, value) => observed.set(agent, value), of: name => calls.filter(call => call[0] === name).map(call => call[1]), observed: get, refresh: get,
    ...Object.fromEntries(Object.entries(act).map(([name, work]) => [name, agent => { calls.push([name, agent]); work(agent); }])),
  };
}

/** The agents with a trusted project, a Claude and a Codex account, and stand-ins for the rest. */
async function world(options = {}) {
  const data = folder(), bin = folder(), project = folder();
  const settings = new DaemonSettings({ dataFolder: data }), script = join(__dirname, '..', 'e2e', 'fake-pty-cli.cjs');
  for (const cli of ['claude', 'codex', 'gemini']) settings.set(`${cli}Executable`, program(bin, cli, script));
  const clock = { now: 1_000_000 }, terminals = standInTerminals(), events = standInEvents(clock), projects = new DaemonProjects({ dataFolder: data });
  const accounts = new DaemonAccounts({ dataFolder: data, mediaFolder: data, settings, terminals });
  await projects.add({ path: project });
  await projects.trust({ path: project, trusted: true });
  const calls = [], trees = {
    fail: undefined, kept: false,
    async create({ agent, name }) {
      calls.push(['worktree', name]);
      await trees.onCreate?.();
      if (trees.fail) throw trees.fail;
      const path = join(data, 'worktrees', agent);
      mkdirSync(path, { recursive: true });
      return { folder: path, worktree: { repo: project, path, branch: `xdev/agent/${name}`, base: 'c0' } };
    },
    async remove(worktree) {
      calls.push(['worktree gone', worktree.branch]);
      if (trees.failRemove) throw trees.failRemove;
      return { kept: trees.kept };
    },
  };
  const tools = {
    lostOnes: new Set(), configFor: agent => { calls.push(['tools', agent]); return join(data, `tools-${agent}.json`); },
    lost: agent => tools.lostOnes.has(agent), revoke: agent => { calls.push(['revoke', agent]); },
  };
  const sender = { holds: new Map(), silentOnes: new Set(), hold: agent => sender.holds.get(agent), silent: agent => sender.silentOnes.has(agent), forget: agent => { calls.push(['sender forgets', agent]); } };
  const signIns = { out: new Set(), looks: [], look: account => { signIns.looks.push(account); }, signedOut: account => signIns.out.has(account) };
  const alive = new Set(), told = [], log = [], launches = [];
  const runs = new CommandRuns({ dataFolder: data, log: line => log.push(line), graceMs: 300 });
  runs.onChange = agent => w.agents.changed(agent);
  const make = more => {
    const agents = new DaemonAgents({
      dataFolder: data, accounts, projects, terminals, worktrees: trees, events, tools, sender, signIns, runs, log: line => log.push(line), now: () => clock.now,
      launchFiles: (agent, capture) => {
        launches.push([agent, capture]);
        return { settingsFile: join(data, 'settings-of-agent.json'), env: { XDEV_AGENTS_EVENT_FILE: join(data, 'events') }, args: ['--given'] };
      },
      quietMs: 20, endMs: 60, alive: pid => alive.has(pid), ...options, ...more,
    });
    agents.onChange = event => told.push(event);
    terminals.onEvent = event => agents.terminalEvent(event);
    return agents;
  };
  const claude = (await accounts.add({ provider: 'claude', name: 'Work' })).id, codex = (await accounts.add({ provider: 'codex', name: 'Cx' })).id;
  const w = {
    data, project, projects, accounts, terminals, events, trees, tools, sender, signIns, runs, clock, alive, told, log, launches, calls, make, claude, codex,
    file: join(data, 'state', 'agents.json'), agents: undefined,
    kept: () => JSON.parse(readFileSync(join(data, 'state', 'agents.json'), 'utf8')).agents,
    add: async body => (await w.agents.add({ name: 'backend', account: claude, project, ...body })).agent,
    start: async agent => (await w.agents.start({ agent })).agent, stop: async agent => (await w.agents.stop({ agent })).agent,
    /** What Claude Code leaves in the folder of the account after the first message of a session. */
    async conversation(session) {
      const { configDir } = await accounts.find(claude);
      mkdirSync(join(configDir, 'projects', 'work'), { recursive: true });
      writeFileSync(join(configDir, 'projects', 'work', `${session}.jsonl`), '{}\n');
      return join(configDir, 'projects', 'work', `${session}.jsonl`);
    },
    /** The command for a script of Node.js. */
    node(script) {
      const file = join(bin, `command-${scripts++}.cjs`);
      writeFileSync(file, script);
      return `"${process.execPath}" "${file}"`;
    },
    /** A command that ends with `code` when the file `gate` is there. */
    gated: (gate, code = 0) => w.node(`const { existsSync } = require('fs'); (function look() { if (existsSync(${JSON.stringify(gate)})) process.exitCode = ${code}; else setTimeout(look, 10); })();`),
    commands: (setup, checks = []) => projects.setCommands({ path: project, setup, checks }),
    shown: async id => (await w.agents.list()).agents.find(agent => agent.id === id),
    async end() { w.agents.dispose(); await runs.dispose(); for (const path of [data, bin, project]) remove(path); },
  };
  let scripts = 0;
  w.agents = make();
  return w;
}

/** A test with a world of its own, which is gone afterwards. */
const given = (name, work, options) => test(name, { timeout: 30_000 }, async () => {
  const w = await world(options);
  try { await work(w); } finally { await w.end(); }
});

describe('an agent is made', () => {
  given('with a worktree of its own, kept in a private file, and told to the page without its session', async w => {
    const agent = await w.add({ name: '  backend ', leader: true });
    assert.match(agent.id, uuid);
    assert.deepEqual([agent.name, agent.account, agent.project, agent.leader, agent.bypass, agent.provider, agent.accountName], ['backend', w.claude, w.project, true, false, 'claude', 'Work']);
    assert.equal(agent.worktree.branch, 'xdev/agent/backend');
    assert.equal(agent.folder, agent.worktree.path);
    assert.deepEqual(agent.status, { state: 'stopped', since: w.clock.now });
    assert.deepEqual(agent.quota, { windows: [] });
    assert.equal(w.terminals.opened.length, 0, 'it is not started');
    assert.equal(w.kept()[0].id, agent.id);
    if (process.platform !== 'win32') assert.equal(statSync(w.file).mode & 0o777, 0o600);
    await turn();
    await waitUntil(() => w.told.length === 1, 5_000, 'the page to hear of it');
    assert.deepEqual(w.told, [{ type: 'agent.changed', agent }]);
    assert.deepEqual((await w.agents.list()).agents, [agent]);
    assert.deepEqual((await w.make().list()).agents, [agent], 'the next daemon reads it from the file');
  });

  given('in the project itself when the person wants no worktree, or when there is no git', async w => {
    const chosen = await w.add({ name: 'one', worktree: false });
    assert.deepEqual([chosen.folder, 'worktree' in chosen, w.calls], [w.project, false, []]);
    w.trees.create = async () => undefined;
    const noGit = await w.add({ name: 'two' });
    assert.deepEqual([noGit.folder, 'worktree' in noGit], [w.project, false]);
    const { create } = w.trees;
    w.trees.create = async () => ({ folder: w.project, worktree: { repo: w.project, path: w.project, branch: 'xdev/agent/three', base: 'c0' }, note: 'A file was not copied.' });
    const noted = await w.agents.add({ name: 'three', account: w.claude, project: w.project });
    assert.deepEqual([noted.note, 'note' in noted.agent], ['A file was not copied.', false]);
    w.trees.create = create;
    assert.equal('note' in await w.agents.add({ name: 'four', account: w.claude, project: w.project }), false);
  });

  given('only from good values, a known project and account, and a name that is free in the project', async w => {
    await w.add();
    for (const name of [undefined, 5, '', '  ', 'a'.repeat(81), 'two\nlines', 'a\u202eb']) await assert.rejects(w.agents.add({ name, account: w.claude, project: w.project }), refused(400, /name must be/), String(name));
    for (const flag of ['worktree', 'leader', 'bypass']) await assert.rejects(w.add({ name: 'x', [flag]: 'yes' }), refused(400, new RegExp(flag)));
    await assert.rejects(w.add({ name: 'x', project: undefined }), refused(400, /absolute path/));
    await assert.rejects(w.add({ name: 'x', project: w.data }), refused(404, /No such project/));
    await assert.rejects(w.add({ name: 'x', account: 'claude:x' }), refused(400, /account must be/));
    await assert.rejects(w.add({ name: 'x', account: `claude:${other}` }), refused(404, /No such account/));
    await assert.rejects(w.add({ name: 'BackEnd' }), refused(409, /named BackEnd already/));
    await assert.rejects(w.add({ name: 'x', account: w.codex, leader: true }), refused(400, /leader, not one of Codex/));
    const second = folder();
    try {
      await w.projects.add({ path: second });
      const made = w.calls.length;
      await assert.rejects(w.add({ project: second }), refused(403, /Trust this project .* worktree/), 'git runs programs that the repository names');
      assert.equal(w.calls.length, made);
      assert.equal((await w.add({ project: second, worktree: false })).name, 'backend', 'another project has its own names');
      await assert.rejects(w.add({ name: 'x', project: second, worktree: false, bypass: true }), refused(403, /Trust this project/));
      remove(second);
      await assert.rejects(w.add({ name: 'x', project: second, worktree: false }), refused(409, /is not there/));
    } finally { remove(second); }
    assert.equal(w.kept().length, 2, 'nothing of the refused ones was kept');
  });

  given('once, when two with one name are made at the same time, and never the 101st', async w => {
    // The worktree of the first is not ready before the second was refused.
    const pair = async (one, two) => {
      let ready;
      w.trees.onCreate = () => new Promise(resolve => { ready = resolve; });
      const first = w.add(one);
      await waitUntil(() => ready, 5_000, 'the worktree');
      const second = await w.add(two).then(() => undefined, error => error);
      ready();
      await first;
      return second;
    };
    refused(409, /named BACKEND already/)(await pair({}, { name: 'BACKEND', worktree: false }));
    assert.equal(w.kept().length, 1);
    const [one] = w.kept();
    writeFileSync(w.file, JSON.stringify({ version: 1, agents: Array.from({ length: 99 }, (_, n) => ({ ...one, id: `${other.slice(0, -3)}${String(n).padStart(3, '0')}`, name: `a${n}` })) }));
    w.agents = w.make();
    refused(409, /At most 100 agents/)(await pair({ name: 'x' }, { name: 'y', worktree: false }));
  });

  given('in whole or not at all', async w => {
    w.trees.fail = new AgentsError(409, 'git said no');
    await assert.rejects(w.add(), refused(409, /git said no/));
    w.trees.fail = undefined;
    // The file cannot be written: its folder is a file.
    writeFileSync(join(w.data, 'state'), '');
    await assert.rejects(w.add());
    assert.deepEqual(w.calls.at(-1), ['worktree gone', 'xdev/agent/backend']);
    assert.deepEqual(w.agents.all(), []);
    rmSync(join(w.data, 'state'));
    assert.equal((await w.add()).name, 'backend', 'the name is free again');
  });
});

describe('a start', () => {
  given('opens the CLI of the account in the folder of the agent, with the settings, the tools and a new session', async w => {
    const { id, folder: cwd } = await w.add({ bypass: true });
    const agent = await w.start(id), [opened] = w.terminals.opened, [{ sessionId }] = w.kept();
    assert.match(sessionId, uuid);
    assert.equal(opened.cwd, cwd);
    assert.equal(opened.name, 'backend · Claude Code · Work');
    assert.ok(w.terminals.args().includes(`--dangerously-skip-permissions --settings ${join(w.data, 'settings-of-agent.json')} --given --mcp-config ${join(w.data, `tools-${id}.json`)} --session-id ${sessionId}`), w.terminals.args());
    assert.deepEqual([opened.env.XDEV_AGENTS_ACCOUNT, opened.env.XDEV_AGENTS_TERMINAL_ID, opened.env.XDEV_AGENTS_EVENT_FILE], [w.claude, id, join(w.data, 'events')]);
    assert.equal(opened.env.ANTHROPIC_API_KEY, null);
    assert.deepEqual([agent.terminal, agent.status], ['t1', { state: 'unknown', since: w.clock.now }]);
    assert.equal(w.agents.inTerminal('t1'), id);
    assert.deepEqual(w.events.calls, [['forget', id], ['follow', id], ['started', id]], 'no event of an earlier run stays');
    const answers = JSON.stringify([agent, await w.agents.list(), w.told]);
    for (const secret of [sessionId, 'tools-', 'settings-of-agent', 'XDEV_AGENTS']) assert.equal(answers.includes(secret), false, `${secret} is not for the page`);
  });

  given('works without the tools when they are not running, and says so; another failure of them stops it', async w => {
    const { id } = await w.add(), { configFor } = w.tools;
    w.tools.configFor = () => { throw new AgentsError(503, 'The tools of the agents are not running.'); };
    assert.match((await w.start(id)).status.detail, /no tools/);
    assert.doesNotMatch(w.terminals.args(), /mcp-config/);
    await w.stop(id);
    w.tools.configFor = () => { throw new Error('no space'); };
    await assert.rejects(w.start(id), /no space/);
    w.tools.configFor = configFor;
    assert.equal((await w.start(id)).status.detail, undefined);
    assert.match(w.terminals.args(), /mcp-config/);
  });

  given('goes on with the conversation once there is one, and otherwise begins a new session', async w => {
    const { id } = await w.add();
    await w.start(id);
    const [{ sessionId: first }] = w.kept();
    await w.stop(id);
    await w.start(id);
    const [{ sessionId: second }] = w.kept();
    assert.notEqual(second, first);
    assert.ok(w.terminals.args().endsWith(`--session-id ${second}`), 'a session without a prompt cannot be resumed');
    assert.equal(w.agents.status(id).detail, undefined, 'nothing was lost');

    const file = await w.conversation(second);
    w.events.set(id, { state: 'working', since: w.clock.now, session: second });
    w.agents.seen(id, { at: w.clock.now, event: 'UserPromptSubmit', session: second }, w.events.observed(id));
    await w.stop(id);
    w.clock.now += 1000;
    assert.equal((await w.start(id)).status.state, 'unknown', 'the state of the run before is not of this one');
    assert.ok(w.terminals.args().endsWith(`--resume ${second}`), w.terminals.args());

    await w.stop(id);
    rmSync(file);
    assert.match((await w.start(id)).status.detail, /earlier conversation was not found/);
    assert.match(w.terminals.args(), /--session-id/);
    w.agents.seen(id, { at: w.clock.now, event: 'UserPromptSubmit' }, w.events.observed(id));
    assert.equal(w.agents.status(id).detail, undefined, 'the note goes with the next prompt');
  });

  given('is in no known state while nothing is heard of it after an Enter, whatever its events say', async w => {
    const { id } = await w.add();
    await w.start(id);
    w.events.set(id, { state: 'idle', since: w.clock.now });
    assert.equal(w.agents.status(id).state, 'idle');
    w.sender.silentOnes.add(id);
    assert.equal(w.agents.status(id).state, 'unknown');
    assert.match(w.agents.status(id).detail, /says nothing/);
    w.sender.silentOnes.delete(id);
    assert.equal(w.agents.status(id).state, 'idle');
  });

  given('takes the session that the events of this run name, and no other', async w => {
    const { id } = await w.add();
    await w.start(id);
    const own = w.kept()[0].sessionId, at = w.clock.now;
    const see = observed => w.agents.seen(id, { at, event: 'SessionStart', type: 'clear' }, observed);
    see({ state: 'idle', since: at - 1, session: other });
    see({ state: 'unknown', since: at, session: other });
    see({ state: 'stopped', since: at, session: other });
    see({ state: 'idle', since: at, session: '--dangerously-skip-permissions' });
    assert.equal(w.kept()[0].sessionId, own);
    see({ state: 'idle', since: at, session: other });
    assert.equal(w.kept()[0].sessionId, other, 'after /clear');
    await w.conversation(other);
    await w.stop(id);
    await w.start(id);
    assert.ok(w.terminals.args().endsWith(`--resume ${other}`));
  });

  given('is one start when two come at the same time, and is refused while the agent runs', async w => {
    const { id } = await w.add();
    const [a, b] = await Promise.all([w.start(id), w.start(id)]);
    assert.deepEqual([a.terminal, b.terminal, w.terminals.opened.length], ['t1', 't1', 1]);
    await assert.rejects(w.start(id), refused(409, /runs already/));
    await assert.rejects(w.start(other), refused(404, /No such agent/));
    await assert.rejects(w.start(undefined), refused(400, /agent must be/));
  });

  given('needs a trusted project, the account and the folder', async w => {
    const { id, folder: cwd } = await w.add();
    await w.projects.trust({ path: w.project, trusted: false });
    await assert.rejects(w.start(id), refused(403, /Trust this project/));
    await w.projects.trust({ path: w.project, trusted: true });
    remove(cwd);
    await assert.rejects(w.start(id), refused(409, /folder of backend is not there/));
    mkdirSync(cwd);
    w.projects.remove({ path: w.project });
    await assert.rejects(w.start(id), refused(409, /not in the list any more/));
    await w.projects.add({ path: w.project });
    await w.projects.trust({ path: w.project, trusted: true });
    await w.accounts.remove({ account: w.claude });
    await assert.rejects(w.start(id), refused(409, /account of backend was removed/));
    assert.equal(w.terminals.opened.length, 0);
    assert.equal('accountName' in (await w.agents.list()).agents[0], false);
  });

  given('that fails leaves nothing behind, and gives the quota slot back', async w => {
    const { id } = await w.add();
    w.terminals.slots = ['s1'];
    w.terminals.onOpen = async () => { throw Object.assign(new Error('At most 32 terminals can be open.'), { status: 400 }); };
    await assert.rejects(w.start(id), refused(400, /At most 32/));
    await turn();
    assert.deepEqual([w.terminals.slots, w.kept()[0].sessionId, w.agents.status(id).state], [['s1'], undefined, 'stopped']);
    assert.deepEqual(w.calls.at(-1), ['revoke', id]);
    w.terminals.onOpen = undefined;
    await w.start(id);
    assert.equal(w.launches.at(-1)[1].slot, 's1', 'the settings are made for a terminal that reads the quota');
    assert.equal(w.terminals.opened[0].env.XDEV_AGENTS_QUOTA_SLOT, 's1');
  });

  given('whose CLI ends at once is refused with the reason', async w => {
    const { id } = await w.add();
    // The terminal is closed before the answer with its id is here.
    const { open } = w.terminals;
    w.terminals.open = async options => {
      const info = await open(options);
      w.terminals.end(info.id, { reason: 'process', code: 1 });
      return info;
    };
    await assert.rejects(w.start(id), refused(409, /Claude Code ended right after the start with code 1/));
    const [agent] = (await w.agents.list()).agents;
    assert.deepEqual(['terminal' in agent, agent.status], [false, { state: 'stopped', since: w.clock.now, detail: 'Claude Code ended with code 1.' }]);
    assert.deepEqual(w.events.of('ended'), [id]);
  });

  given('of a Codex agent has no hooks and no tools: its state is the last output', async w => {
    const { id } = await w.add({ account: w.codex });
    const agent = await w.start(id);
    assert.doesNotMatch(w.terminals.args(), /--settings|--mcp-config|--session-id/);
    assert.deepEqual([agent.provider, agent.status, 'quota' in agent], ['codex', { state: 'unknown', since: w.clock.now }, false]);
    assert.deepEqual([w.events.calls, w.launches], [[], []]);
    w.clock.now += 5;
    w.terminals.onEvent({ type: 'terminal.activity', terminal: 't1' });
    assert.equal(w.agents.status(id).outputAt, w.clock.now);
    await assert.rejects(w.agents.change({ agent: id, leader: true }), refused(400, /leader/));

    const { configDir } = await w.accounts.find(w.codex);
    mkdirSync(join(configDir, 'sessions', '2026'), { recursive: true });
    await w.stop(id);
    await w.start(id);
    assert.match(w.terminals.args(), /resume --last$/, 'the last session of its own folder');
    const shared = await w.add({ name: 'shared', account: w.codex, worktree: false });
    await w.start(shared.id);
    await w.stop(shared.id);
    await w.start(shared.id);
    assert.doesNotMatch(w.terminals.args(), /resume/, 'in the folder of the project the last session may be of another');
  });
});

describe('the end of a run', () => {
  given('stop closes the terminal; a second stop changes nothing', async w => {
    const { id } = await w.add();
    await w.start(id);
    w.clock.now += 10;
    const agent = await w.stop(id);
    assert.deepEqual(['terminal' in agent, agent.status], [false, { state: 'stopped', since: w.clock.now }]);
    assert.deepEqual([w.events.of('ended'), w.calls.at(-1)], [[id], ['revoke', id]]);
    w.clock.now += 10;
    assert.equal((await w.stop(id)).status.since, w.clock.now - 10);
    assert.equal('terminal' in w.kept()[0], false);
  });

  given('a terminal that ends by itself, by a person or with the terminal host stops its agent', async w => {
    const { id } = await w.add(), beside = await w.add({ name: 'beside' });
    await w.start(beside.id);
    for (const [exit, detail] of [[{ reason: 'process', code: 3 }, 'Claude Code ended with code 3.'], [{ reason: 'process', code: 0 }], [{ reason: 'user' }], [{ reason: 'shutdown' }]]) {
      const { terminal } = await w.start(id);
      w.terminals.end(terminal, exit);
      assert.deepEqual([w.agents.status(id).state, w.agents.status(id).detail, w.agents.find(id).terminal], ['stopped', detail, undefined], JSON.stringify(exit));
    }
    assert.deepEqual(w.events.of('ended'), [id, id, id, id]);
    assert.equal(w.agents.find(beside.id).terminal, 't1', 'the one beside it goes on');
    w.terminals.onEvent({ type: 'terminal.closed', terminal: 'of-somebody-else', exit: { reason: 'user' } });
  });

  given('a stop when the terminal is gone already, and one that the terminal host refuses', async w => {
    const { id } = await w.add();
    await w.start(id);
    w.terminals.onEvent = undefined;
    w.terminals.end('t1', { reason: 'process' });
    assert.equal((await w.stop(id)).status.state, 'stopped');
    await w.start(id);
    w.terminals.close = async () => { throw Object.assign(new Error('The pty host is not available'), { status: 503 }); };
    await assert.rejects(w.stop(id), refused(503, /not available/));
    assert.ok(w.agents.find(id).terminal, 'it is not said to have stopped');
  });

  given('after a restart of the daemon the terminals that run are found again, and the others have stopped', async w => {
    const ids = [];
    for (const name of ['runs', 'ended', 'unwritten', 'never']) ids.push((await w.add({ name })).id);
    const [runs, ended, unwritten, never] = ids;
    for (const id of [runs, ended, unwritten]) await w.start(id);
    w.agents.dispose();
    w.terminals.onEvent = undefined;
    w.terminals.end('t2', { reason: 'process', code: 0 });
    // The daemon ended before it wrote down that this terminal opened.
    writeFileSync(w.file, JSON.stringify({ version: 1, agents: w.kept().map(agent => (agent.id === unwritten ? { ...agent, terminal: undefined } : agent)) }));
    w.clock.now += 100;
    w.events.set(runs, { state: 'idle', since: w.clock.now, session: other });
    w.events.set(ended, { state: 'stopped', since: w.clock.now, session: other });
    w.events.set(unwritten, { state: 'idle', since: 5, session: other });
    w.events.calls.length = 0;

    w.agents = w.make();
    assert.equal(w.agents.status(runs).state, 'idle');
    await w.agents.connected();
    assert.deepEqual([runs, ended, unwritten, never].map(id => w.agents.find(id).terminal), ['t1', undefined, 't3', undefined]);
    assert.deepEqual([w.agents.status(runs).state, w.agents.status(ended).state, w.agents.status(unwritten).state], ['idle', 'stopped', 'unknown']);
    assert.deepEqual(w.events.of('follow'), [runs, ended, unwritten], 'the events that were written meanwhile are read');
    assert.deepEqual([w.events.of('ended'), w.events.of('started')], [[ended], []]);
    assert.deepEqual(w.kept().map(agent => agent.sessionId === other), [true, true, false, false], 'the session changed meanwhile');
    await assert.rejects(w.start(unwritten), refused(409, /runs already/));
  });

  given('a start looks at the terminals first when the daemon could not reach them before', async w => {
    const { id } = await w.add();
    await w.start(id);
    w.agents.dispose();
    w.terminals.onEvent = undefined;
    w.terminals.end('t1', { reason: 'shutdown' });
    w.agents = w.make();
    assert.equal((await w.start(id)).terminal, 't2');
  });

  given('a look at the terminals does not touch an agent that starts or stops meanwhile', async w => {
    const { id } = await w.add(), two = await w.add({ name: 'two' }), { list } = w.terminals;
    await w.start(two.id);
    let answer;
    w.terminals.list = async () => { const seen = await list(); await new Promise(resolve => { answer = resolve; }); return seen; };
    const looking = w.agents.connected();
    await waitUntil(() => answer, 5_000, 'the look');
    await w.start(id);
    await w.stop(two.id);
    answer();
    await looking;
    assert.deepEqual([w.agents.find(id).terminal, w.agents.find(two.id).terminal], ['t2', undefined]);
  });

  given('a remove closes a terminal that no daemon wrote down', async w => {
    const { id } = await w.add();
    await w.start(id);
    w.agents.dispose();
    writeFileSync(w.file, JSON.stringify({ version: 1, agents: w.kept().map(agent => ({ ...agent, terminal: undefined })) }));
    w.agents = w.make();
    await w.agents.remove({ agent: id });
    assert.deepEqual((await w.terminals.list()).terminals, []);
  });

  given('a terminal whose opening was not answered is found at the next start', async w => {
    const { id } = await w.add(), { open } = w.terminals;
    w.terminals.open = async options => { await open(options); throw new Error('The control connection closed.'); };
    await assert.rejects(w.start(id), /control connection closed/);
    w.terminals.open = open;
    await assert.rejects(w.start(id), refused(409, /runs already/));
    assert.equal(w.agents.find(id).terminal, 't1');
  });
});

describe('the set-up of a worktree', () => {
  const states = async (w, id) => { const { setup, status, terminal } = await w.shown(id); return [setup?.state, setup?.due, status.state, terminal]; };
  const over = (w, id, state) => waitUntil(() => w.runs.last(id, 'setup')?.state === state, 8_000, `the set-up to be ${state}`);
  const opened = (w, count = 1) => waitUntil(() => w.terminals.opened.length === count, 8_000, 'the terminal');

  given('runs at the first start, in the worktree, and the agent starts by itself when it passed; the next start runs none', async w => {
    const gate = join(w.data, 'gate');
    await w.commands([w.node('require("fs").appendFileSync("ready", process.env.XDEV_AGENTS_PROJECT + "\\n")'), w.gated(gate)]);
    const { id, folder: own, setup } = await w.add();
    assert.equal(setup, undefined, 'nothing runs before the first start');
    const agent = await w.start(id);
    assert.deepEqual([agent.terminal, agent.setup.state, agent.setup.due, agent.setup.commands.length], [undefined, 'running', true, 2]);
    await waitUntil(() => w.runs.last(id, 'setup').commands[1].state === 'running', 8_000, 'the second command');
    assert.equal(w.terminals.opened.length, 0);
    assert.ok(w.told.some(({ agent: told }) => told?.setup?.state === 'running'), 'the page hears of it');
    writeFileSync(gate, '');
    await opened(w);
    assert.equal(readFileSync(join(own, 'ready'), 'utf8'), `${w.project}\n`);
    await waitUntil(async () => (await w.shown(id)).terminal, 8_000, 'the start');
    assert.deepEqual((await states(w, id)).slice(0, 2), ['passed', undefined]);
    await w.stop(id);
    await w.start(id);
    assert.equal(readFileSync(join(own, 'ready'), 'utf8'), `${w.project}\n`, 'it ran once');
  });

  given('that failed starts nothing; another start runs it from its first command, and one that is told to starts without it', async w => {
    const good = join(w.data, 'good'), count = w.node('require("fs").appendFileSync("count", "x")');
    await w.commands([count, w.node(`process.exitCode = require('fs').existsSync(${JSON.stringify(good)}) ? 0 : 4;`)]);
    const one = await w.add(), two = await w.add({ name: 'two' });
    for (const { id } of [one, two]) { await w.start(id); await over(w, id, 'failed'); }
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual([w.terminals.opened.length, await states(w, one.id)], [0, ['failed', true, 'stopped', undefined]]);
    assert.equal((await w.shown(one.id)).setup.commands[1].code, 4);
    assert.deepEqual((await w.make().list()).agents[0].setup.due, true, 'the next daemon knows it too');

    assert.equal((await w.agents.start({ agent: two.id, anyway: true })).agent.terminal, 't1');
    assert.deepEqual(await states(w, two.id), ['failed', undefined, 'unknown', 't1'], 'it is no longer asked about');
    await w.stop(two.id);
    assert.equal((await w.start(two.id)).terminal, 't2');
    await assert.rejects(w.agents.start({ agent: one.id, anyway: 'yes' }), refused(400, /anyway/));

    writeFileSync(good, '');
    await w.start(one.id);
    await opened(w, 3);
    assert.equal(readFileSync(join(one.folder, 'count'), 'utf8'), 'xx');
  });

  given('is ended by a stop, and by a remove, and the agent does not start then', async w => {
    await w.commands([w.gated(join(w.data, 'never'))]);
    const { id } = await w.add();
    await w.start(id);
    const again = await w.start(id);
    assert.equal(again.setup.state, 'running', 'a second start waits for the same set-up');
    assert.deepEqual([(await w.stop(id)).setup.state, w.runs.active(id)], ['stopped', undefined]);
    await w.start(id);
    assert.deepEqual(await w.agents.remove({ agent: id }), { removed: true });
    assert.deepEqual([w.runs.active(id), w.runs.last(id, 'setup'), w.agents.all()], [undefined, undefined, []]);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual([w.terminals.opened.length, w.log], [0, []]);
  });

  given('is ended with the daemon, whose next one runs it again at the start', async w => {
    await w.commands([w.gated(join(w.data, 'gate'))]);
    const { id } = await w.add();
    await w.start(id);
    w.agents.dispose();
    await w.runs.dispose();
    writeFileSync(join(w.data, 'gate'), '');
    const runs = new CommandRuns({ dataFolder: w.data, log: line => w.log.push(line) });
    w.agents = w.make({ runs });
    assert.deepEqual(await states(w, id), ['stopped', true, 'stopped', undefined]);
    await w.start(id);
    await opened(w);
    await runs.dispose();
  });

  given('runs nothing without trust in the project, and starts nothing when the trust or the account went meanwhile', async w => {
    const gate = join(w.data, 'gate'), made = join(w.data, 'made');
    await w.commands([w.node(`require('fs').writeFileSync(${JSON.stringify(made)}, '')`), w.gated(gate)]);
    const { id } = await w.add();
    await w.projects.trust({ path: w.project, trusted: false });
    await assert.rejects(w.start(id), refused(403, /Trust this project/));
    assert.equal(existsSync(made), false);
    await w.projects.trust({ path: w.project, trusted: true });
    await w.start(id);
    await w.projects.trust({ path: w.project, trusted: false });
    writeFileSync(gate, '');
    await waitUntil(async () => /did not start.*Trust this project/.test((await w.shown(id)).status.detail), 8_000, 'the reason');
    await w.projects.trust({ path: w.project, trusted: true });
    rmSync(gate);
    const two = (await w.add({ name: 'two' })).id;
    await w.start(two);
    await w.accounts.remove({ account: w.claude });
    writeFileSync(gate, '');
    await waitUntil(async () => /did not start.*was removed/.test((await w.shown(two)).status.detail), 8_000, 'the reason');
    assert.equal(w.terminals.opened.length, 0);
  });

  given('is none for an agent in the folder of the project, one that was made before, and a project without commands', async w => {
    const bare = await w.add({ name: 'bare' });
    assert.equal((await w.start(bare.id)).terminal, 't1');
    await w.commands([w.node('process.exitCode = 1;')]);
    const inside = await w.add({ name: 'inside', worktree: false });
    assert.equal((await w.start(inside.id)).terminal, 't2');
    await w.stop(bare.id);
    assert.equal((await w.start(bare.id)).terminal, 't3', 'its first start was before the commands');
    const old = await w.add({ name: 'old' });
    writeFileSync(w.file, JSON.stringify({ version: 1, agents: w.kept().map(({ setupDue: _due, ...kept }) => kept) }));
    w.agents = w.make();
    assert.equal((await w.start(old.id)).terminal, 't4');
  });

  given('can be run again for a stopped agent, and does not start it', async w => {
    await w.commands([w.node('require("fs").appendFileSync("count", "x")')]);
    const { id, folder: own } = await w.add(), inside = await w.add({ name: 'inside', worktree: false });
    await w.start(id);
    await opened(w);
    await waitUntil(async () => (await w.shown(id)).terminal, 8_000, 'the start');
    await assert.rejects(w.agents.setUp({ agent: id }), refused(409, /runs already|Stop backend first/));
    await w.stop(id);
    assert.equal((await w.agents.setUp({ agent: id })).agent.setup.state, 'running');
    await over(w, id, 'passed');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual([readFileSync(join(own, 'count'), 'utf8'), w.terminals.opened.length, await states(w, id)], ['xx', 1, ['passed', undefined, 'stopped', undefined]]);
    await assert.rejects(w.agents.setUp({ agent: inside.id }), refused(409, /folder of the project/));
    await w.commands([w.node('process.exitCode = 1;')]);
    await w.agents.setUp({ agent: id });
    await over(w, id, 'failed');
    assert.equal((await w.shown(id)).setup.due, true, 'a set-up that failed is asked about, also of an agent that ran before');
    await w.commands([]);
    await assert.rejects(w.agents.setUp({ agent: id }), refused(409, /No set-up/));
  });

  given('of a project whose commands cannot be read is not left out in silence', async w => {
    await w.commands(['a']);
    const { id } = await w.add();
    writeFileSync(join(w.data, 'commands.json'), '{');
    await assert.rejects(w.start(id), refused(409, /commands\.json cannot be read/));
    assert.equal((await w.agents.start({ agent: id, anyway: true })).agent.terminal, 't1');
  });

  given('has an output, which is text of the programs and only given on demand', async w => {
    await w.commands([w.node('console.log("<b>hello</b>")')]);
    const { id } = await w.add();
    assert.deepEqual(await w.agents.output({ agent: id, kind: 'setup' }), { output: [] });
    await w.start(id);
    await opened(w);
    const { run, output } = await w.agents.output({ agent: id, kind: 'setup' });
    assert.deepEqual([run.state, output[0].text], ['passed', '<b>hello</b>\n']);
    assert.equal(JSON.stringify(await w.agents.list()).includes('hello</b>'), false);
    for (const kind of [undefined, '../x', 'constructor']) await assert.rejects(w.agents.output({ agent: id, kind }), refused(400, /kind/));
    await assert.rejects(w.agents.output({ agent: other, kind: 'setup' }), refused(404, /No such agent/));
  });
});

describe('the model of an agent', () => {
  const model = w => / --model (\S+)/.exec(` ${w.terminals.args()}`)?.[1];

  given('is given at every start, before the session, and missing where none was chosen', async w => {
    const { id, model: chosen } = await w.add({ model: 'opus' }), plain = await w.add({ name: 'plain' });
    assert.deepEqual([chosen, w.kept()[0].model, 'model' in plain, 'model' in w.kept()[1]], ['opus', 'opus', false, false]);
    await w.start(id);
    assert.match(w.terminals.args(), /--given --model opus --mcp-config \S+ --session-id/);
    const [{ sessionId }] = w.kept();
    await w.conversation(sessionId);
    await w.stop(id);
    await w.start(id);
    assert.ok(w.terminals.args().endsWith(`--resume ${sessionId}`));
    assert.equal(model(w), 'opus', 'also when the conversation goes on');
    await w.start(plain.id);
    assert.equal(model(w), undefined);
  });

  given('changes from the next start on, and can be taken away again', async w => {
    const { id } = await w.add();
    await w.start(id);
    const { agent } = await w.agents.change({ agent: id, model: 'claude-sonnet-5-6[1m]' });
    assert.deepEqual([agent.model, agent.terminal, w.terminals.opened.length], ['claude-sonnet-5-6[1m]', 't1', 1], 'the one that runs is left alone');
    await w.stop(id);
    await w.start(id);
    assert.equal(model(w), 'claude-sonnet-5-6[1m]');
    assert.equal((await w.agents.change({ agent: id, name: 'api' })).agent.model, 'claude-sonnet-5-6[1m]', 'a new name leaves it');
    assert.equal('model' in (await w.agents.change({ agent: id, model: null })).agent, false);
    assert.equal('model' in w.kept()[0], false);
    await w.stop(id);
    await w.start(id);
    assert.equal(model(w), undefined);
  });

  given('is refused when it could be read as another option, has a space or is too long, and for another CLI than Claude Code', async w => {
    const { id } = await w.add({ model: 'a'.repeat(100) }), codex = await w.add({ name: 'cx', account: w.codex });
    for (const bad of ['-x', '--dangerously-skip-permissions', '', ' opus', 'o pus', 'opus\n', 'a"b', "a'b", 'a'.repeat(101), 5, {}, ['opus']]) {
      await assert.rejects(w.add({ name: 'x', model: bad }), refused(400, /model must/), JSON.stringify(bad));
      await assert.rejects(w.agents.change({ agent: id, model: bad }), refused(400, /model must/), JSON.stringify(bad));
    }
    await assert.rejects(w.add({ name: 'x', account: w.codex, model: 'opus' }), refused(400, /Only a Claude Code agent .* Codex/));
    await assert.rejects(w.agents.change({ agent: codex.id, model: 'opus' }), refused(400, /Only a Claude Code agent/));
    assert.equal(w.kept().length, 2);
    writeFileSync(w.file, JSON.stringify({ version: 1, agents: w.kept().map(kept => ({ ...kept, model: '--x' })) }));
    assert.deepEqual(w.make().all(), [], 'nor from the file');
  });

  given('of the last turn is told as the events have it', async w => {
    const { id } = await w.add({ model: 'opus' }), used = async () => (await w.agents.list()).agents[0].modelUsed;
    assert.equal(await used(), undefined);
    await w.start(id);
    w.events.set(id, { state: 'idle', since: w.clock.now, model: 'claude-haiku-5-5' });
    assert.equal(await used(), 'claude-haiku-5-5');
  });
});

describe('an agent changes and goes', () => {
  given('its name and its mark as leader change; the branch keeps its name', async w => {
    const { id } = await w.add();
    await w.add({ name: 'web' });
    const { agent } = await w.agents.change({ agent: id, name: ' api ', leader: true });
    assert.deepEqual([agent.name, agent.leader, agent.worktree.branch], ['api', true, 'xdev/agent/backend']);
    assert.equal(w.agents.find(id).leader, true);
    assert.equal((await w.agents.change({ agent: id, name: 'API' })).agent.leader, true, 'its own name in other letters');
    await assert.rejects(w.agents.change({ agent: id, name: 'Web' }), refused(409, /named Web already/));
    await assert.rejects(w.agents.change({ agent: id }), refused(400, /name, leader or model/));
    await assert.rejects(w.agents.change({ agent: id, leader: 1 }), refused(400, /leader must be/));
    assert.deepEqual(w.kept().map(kept => [kept.name, kept.leader]), [['API', true], ['web', false]]);
  });

  given('a remove closes the terminal, waits for its program, and says which worktree stays', async w => {
    const { id, worktree } = await w.add();
    await w.start(id);
    w.alive.add(1000);
    w.trees.kept = true;
    const going = w.agents.remove({ agent: id });
    await waitUntil(() => w.agents.status(id).state === 'stopped', 5_000, 'the terminal to close');
    assert.equal(w.calls.some(([what]) => what === 'worktree gone'), false, 'the program may still write in it');
    w.alive.delete(1000);
    assert.deepEqual(await going, { removed: true, kept: { path: worktree.path, branch: worktree.branch } });
    assert.deepEqual([w.agents.all(), w.kept(), w.events.of('forget')], [[], [], [id, id]]);
    assert.deepEqual(w.calls.slice(-2), [['revoke', id], ['sender forgets', id]]);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual(w.told.at(-1), { type: 'agent.removed', agent: id }, 'nothing comes after it');
    await assert.rejects(w.agents.remove({ agent: id }), refused(404, /No such agent/));
  });

  given('a program that does not end holds nothing back for ever', async w => {
    const { id } = await w.add();
    await w.start(id);
    w.alive.add(1000);
    assert.deepEqual(await w.agents.remove({ agent: id }), { removed: true });
    assert.match(w.log.join('\n'), /did not end in time/);
  });

  given('an agent whose worktree cannot be removed stays, and a start that comes meanwhile waits', async w => {
    const { id } = await w.add();
    w.trees.failRemove = new AgentsError(409, 'git said no');
    const going = w.agents.remove({ agent: id }), starting = w.start(id);
    await assert.rejects(going, refused(409, /git said no/));
    assert.equal((await starting).terminal, 't1');
    w.trees.failRemove = undefined;
    const gone = w.agents.remove({ agent: id });
    await assert.rejects(w.start(id), refused(404, /No such agent/));
    await gone;
  });

  given('no agent of an account starts while the account is removed, and those that run are stopped', async w => {
    const one = await w.add({ name: 'one' }), two = await w.add({ name: 'two' });
    let go;
    w.terminals.onOpen = () => new Promise(resolve => { go = resolve; });
    const starting = w.start(one.id);
    await waitUntil(() => go, 5_000, 'the terminal to open');
    let removing = false;
    const going = w.agents.whileAccountGoes(w.claude, () => { removing = true; return w.accounts.remove({ account: w.claude }); });
    await assert.rejects(w.start(two.id), refused(409, /being removed/));
    await turn();
    assert.equal(removing, false, 'the terminal that opens now would be left over');
    go();
    await starting;
    await going;
    assert.deepEqual([one.id, two.id].map(id => w.agents.status(id).state), ['stopped', 'stopped']);
    await assert.rejects(w.start(one.id), refused(409, /was removed/));
  });
});

describe('the file', () => {
  given('one that cannot be read is never overwritten; what can be read of it is shown', async w => {
    const { id } = await w.add();
    const good = readFileSync(w.file, 'utf8'), [agent] = w.kept();
    const texts = ['{ not json', '[]', '{"version":2,"agents":[]}', JSON.stringify({ version: 1, agents: [agent, { ...agent, id: '../../x' }] })];
    for (const text of texts) {
      writeFileSync(w.file, text);
      w.agents = w.make();
      assert.equal(w.agents.all().length, text === texts[3] ? 1 : 0);
      await assert.rejects(w.add({ name: 'x' }), refused(409, /cannot be read in full/));
      if (text === texts[3]) for (const change of [() => w.start(id), () => w.agents.change({ agent: id, name: 'y' }), () => w.agents.remove({ agent: id })]) await assert.rejects(change(), refused(409, /cannot be read/));
      assert.equal(readFileSync(w.file, 'utf8'), text);
    }
    assert.match(w.log.join('\n'), /cannot be read in full/);
    writeFileSync(w.file, good);
    assert.equal((await w.add({ name: 'x' })).name, 'x', 'once it is repaired it is read again');
    assert.deepEqual(w.kept().map(kept => kept.name), ['backend', 'x']);
  });
});

describe('what the page hears', () => {
  given('the state of the events, the reset of a limit, a hold and lost tools', async w => {
    const { id } = await w.add();
    const { folder: own } = await w.accounts.find(w.claude), hour = Math.floor(Date.now() / 1000) + 3600;
    writeFileSync(join(own, 'quota.json'), JSON.stringify({ observedAt: Date.now(), rate_limits: { five_hour: { used_percentage: 100, resets_at: hour }, seven_day: { used_percentage: 40, resets_at: hour + 9 } } }));
    await w.start(id);
    w.events.set(id, { state: 'needs', since: w.clock.now + 5, detail: 'Allow "npm install"?', session: other, last: 'x' });
    assert.deepEqual(w.agents.status(id), { state: 'needs', since: w.clock.now + 5, detail: 'Allow "npm install"?' });
    w.events.set(id, { state: 'limit', since: w.clock.now + 6 });
    w.sender.holds.set(id, 'typed');
    w.tools.lostOnes.add(id);
    w.told.length = 0;
    w.agents.changed(id);
    await waitUntil(() => w.told.length, 5_000, 'the page to hear of it');
    const { agent } = w.told.at(-1);
    assert.deepEqual([agent.status, agent.hold, agent.toolsLost], [{ state: 'limit', since: w.clock.now + 6, resetsAt: hour * 1000 }, 'typed', true]);
    w.events.set(id, { state: 'stopped', since: w.clock.now + 7 });
    assert.equal(w.agents.status(id).state, 'stopped', 'the session ended, and the terminal is about to');
    assert.deepEqual(w.agents.status('nobody'), { state: 'stopped', since: 0 });
  });

  given('that its account is not signed in, while it runs and did nothing that shows otherwise', async w => {
    const { id } = await w.add(), seen = async () => (await w.agents.list()).agents[0].signedOut;
    w.signIns.out.add(w.claude);
    assert.equal(await seen(), undefined, 'it does not run');
    assert.deepEqual(w.signIns.looks, []);
    assert.equal((await w.start(id)).signedOut, true, 'nothing is heard of it yet');
    assert.deepEqual(w.signIns.looks, [w.claude]);
    const at = w.clock.now + 1, shown = [['idle', undefined, true], ['working', undefined, undefined], ['idle', 'error', true], ['idle', 'answer', undefined], ['needs', undefined, undefined], ['limit', undefined, undefined], ['idle', 'interrupt', true]];
    for (const [state, ended, expected] of shown) {
      w.events.set(id, { state, since: at, ...(ended ? { ended } : {}) });
      assert.equal(await seen(), expected, `${state} ${ended}`);
    }
    w.signIns.out.clear();
    assert.equal(await seen(), undefined);
    // A daemon that starts while the agent runs asks as well.
    w.signIns.looks.length = 0;
    const next = w.make();
    await next.connected();
    assert.deepEqual(w.signIns.looks, [w.claude]);
    next.dispose();
  });

  given('nothing of an agent after its removal, also when a change of it was on the way', async w => {
    const { id } = await w.add(), { find } = w.accounts;
    await waitUntil(() => w.told.length === 1, 5_000, 'the page to hear of it');
    let answer;
    w.accounts.find = async account => { await new Promise(resolve => { answer = resolve; }); return find.call(w.accounts, account); };
    w.agents.changed(id);
    await w.agents.remove({ agent: id });
    answer();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(w.told.slice(1), [{ type: 'agent.removed', agent: id }]);
  });

  given('mere output at most once in the given time, and the last one too; none where a state is known', async w => {
    const { id } = await w.add({ account: w.codex }), known = await w.add({ name: 'known' });
    const output = terminal => { w.clock.now++; w.terminals.onEvent({ type: 'terminal.activity', terminal }); };
    const told = async count => { for (const until = Date.now() + 5_000; w.told.length < count && Date.now() < until;) await turn(); return w.told.length; };
    await w.start(id);
    await w.start(known.id);
    w.events.set(known.id, { state: 'working', since: w.clock.now });
    await waitUntil(() => w.told.filter(event => event.agent.terminal).length === 2, 5_000, 'the page to hear of the starts');
    w.told.length = 0;
    output('t1');
    assert.equal(await told(1), 1, 'the first at once');
    for (let n = 0; n < 50; n++) output('t1');
    assert.equal(await told(2), 2);
    assert.equal(w.told[1].agent.status.outputAt, w.clock.now);
    output('t2');
    await new Promise(resolve => setTimeout(resolve, 90));
    assert.equal(w.told.length, 2);
    assert.equal(w.agents.status(known.id).outputAt, w.clock.now);
    w.agents.dispose();
    output('t1');
    await turn();
    assert.equal(w.told.length, 2);
  }, { quietMs: 60 });
});

describe('with the real terminal host', { skip }, () => {
  test('an agent goes on with its conversation after a stop, and after the daemon and the terminal host were stopped', { timeout: 90_000 }, async () => {
    const w = await world(), { data } = w, script = join(data, 'cli.cjs'), runs = join(data, 'runs.jsonl');
    // It writes its conversation at once, as Claude Code does with the first message.
    writeFileSync(script, `
      const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs'), { join } = require('node:path');
      const args = process.argv.slice(2), at = args.indexOf('--session-id'), home = join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'work');
      if (at >= 0) { mkdirSync(home, { recursive: true }); writeFileSync(join(home, args[at + 1] + '.jsonl'), '{}'); }
      appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ args, cwd: process.cwd(), pid: process.pid }) + '\\n');
      setInterval(() => undefined, 60_000);
    `);
    const settings = new DaemonSettings({ dataFolder: data }), key = loadOrCreateKey(data);
    settings.set('claudeExecutable', program(data, 'claude', script));
    const daemon = async () => {
      const terminals = new DaemonTerminals({ dataFolder: data, key, log: () => undefined });
      const agents = w.make({ terminals, accounts: new DaemonAccounts({ dataFolder: data, mediaFolder: data, settings, terminals }), alive: undefined, endMs: 5_000 });
      terminals.onEvent = event => agents.terminalEvent(event);
      await terminals.start(47_123);
      await agents.connected();
      return { terminals, agents, async stop() { agents.dispose(); await terminals.dispose(); } };
    };
    const run = async count => {
      const lines = () => (existsSync(runs) ? readFileSync(runs, 'utf8').trim().split('\n') : []);
      await waitUntil(() => lines().length === count, 20_000, `run ${count}`);
      return JSON.parse(lines().at(-1));
    };
    const session = args => args.slice(-2);
    let d = await daemon();
    try {
      const { id, folder: cwd } = (await d.agents.add({ name: 'backend', account: w.claude, project: w.project })).agent;
      await d.agents.start({ agent: id });
      const first = await run(1), [flag, sessionId] = session(first.args);
      assert.equal(flag, '--session-id');
      assert.equal(first.cwd, realpathSync.native(cwd));

      await d.agents.stop({ agent: id });
      await d.agents.start({ agent: id });
      const second = await run(2);
      assert.deepEqual(session(second.args), ['--resume', sessionId]);

      // The daemon alone stops: the agent goes on, and the next daemon finds it.
      const { terminal } = d.agents.find(id);
      await d.stop();
      d = await daemon();
      assert.equal(d.agents.find(id).terminal, terminal);
      process.kill(second.pid, 0);

      // The terminal host stops too.
      await d.terminals.stopHost();
      await waitUntil(() => d.agents.status(id).state === 'stopped', 20_000, 'the end of the terminal host');
      await d.stop();
      d = await daemon();
      await d.agents.start({ agent: id });
      assert.deepEqual(session((await run(3)).args), ['--resume', sessionId]);

      // It ends by itself, and is removed.
      process.kill((await run(3)).pid);
      await waitUntil(() => d.agents.status(id).state === 'stopped', 20_000, 'the end of the program');
      assert.deepEqual(await d.agents.remove({ agent: id }), { removed: true });
    } finally {
      await d.terminals.stopHost();
      await d.stop();
      const host = client.findPtyHost(data);
      if (host) try { process.kill(host.pid); } catch { /* gone */ }
      w.end();
    }
  });
});
