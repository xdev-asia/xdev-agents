// What an agent gets of the shared memory: the hook that tells it at its start (media/agent-memory.cjs), the settings that turn its own
// memory off, its tools, the line in a task, and the routes of the page.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe, before, after } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { agentEnvironment, agentSettings, writeAgentSettings } = require('../dist/daemon/agent-settings.js');
const { AgentsError } = require('../dist/daemon/agent-types.js');
const { LoopbackTools } = require('../dist/daemon/agent-tools.js');
const { createDaemonServer } = require('../dist/daemon/http.js');
const { Sessions } = require('../dist/daemon/auth.js');
const { gitBash } = require('../dist/git-bash.js');

const media = join(__dirname, '..', 'media'), windows = process.platform === 'win32';
let root;
before(() => { root = mkdtempSync(join(tmpdir(), 'xdev-agent-memory-')); });
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe('the settings of an agent that takes part', () => {
  const settings = memory => agentSettings({ platform: process.platform, bash: windows ? gitBash(process.env) : undefined, ...(memory ? { memory } : {}) });

  test('turn the memory of Claude Code off, and have a hook that is waited for', () => {
    assert.equal('autoMemoryEnabled' in settings(false), false);
    assert.equal(settings(false).hooks.SessionStart[0].hooks.length, 1);
    const { autoMemoryEnabled, hooks } = settings(true);
    assert.equal(autoMemoryEnabled, false);
    assert.deepEqual(hooks.SessionStart[0].hooks.map(({ async, timeout }) => [async, timeout]), [[true, undefined], [undefined, 10]]);
    for (const [event, groups] of Object.entries(settings(false).hooks)) if (event !== 'SessionStart') assert.deepEqual(hooks[event], groups);
  });

  test('are in a file of their own, so that the others keep theirs', () => {
    const paths = [[false, false], [true, false], [false, true], [true, true]].map(([quota, memory]) => writeAgentSettings({ dataFolder: root, mediaFolder: media, quota, memory }));
    assert.equal(new Set(paths).size, 4);
    assert.deepEqual(paths.map(path => JSON.parse(readFileSync(path, 'utf8')).autoMemoryEnabled), [undefined, undefined, false, false]);
    assert.deepEqual(paths.map(path => !!JSON.parse(readFileSync(path, 'utf8')).statusLine), [false, true, false, true]);
  });

  test('name the hook and the file in the environment only for those that take part', () => {
    const base = { hook: '/h', node: '/n', file: '/f' };
    assert.equal(Object.keys(agentEnvironment(base)).some(name => /MEMORY/.test(name)), false);
    assert.deepEqual(Object.entries(agentEnvironment({ ...base, memory: { hook: '/m', file: '/mf' } })).filter(([name]) => /MEMORY/.test(name)), [['XDEV_AGENTS_MEMORY_HOOK', '/m'], ['XDEV_AGENTS_MEMORY_FILE', '/mf']]);
  });

  describe('the hook', () => {
    let file, count = 0;
    const text = 'Bộ nhớ chung: 😀 "shop"\n- memory:redis';
    const run = (source, { env = {}, content = { full: text, changed: 'Only this', told: { 'memory:redis': 'abc' } } } = {}) => {
      file = join(root, `it's $HOME ${++count}.json`);
      if (content !== null) writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
      const { command, shell } = settings(true).hooks.SessionStart[0].hooks[1];
      const [program, ...args] = shell === 'powershell' ? ['powershell.exe', '-NoProfile', '-Command'] : [windows ? gitBash(process.env) : '/bin/sh', '-c'];
      const result = spawnSync(program, [...args, command], {
        input: JSON.stringify({ hook_event_name: 'SessionStart', source }), encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, NODE_OPTIONS: '--require ./no-such-file.cjs', ...agentEnvironment({ hook: join(media, 'agent-event.cjs'), node: process.execPath, file: join(root, 'events'), memory: { hook: join(media, 'agent-memory.cjs'), file } }), ...env }
      });
      assert.deepEqual([result.status, result.stderr], [0, '']);
      return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : undefined;
    };
    test('tells all of it when a conversation begins, was cleared or was compacted, and only what changed when it goes on', () => {
      for (const source of ['startup', 'clear', 'compact', undefined]) assert.deepEqual(run(source), { hookEventName: 'SessionStart', additionalContext: text }, String(source));
      assert.deepEqual(run('resume'), { hookEventName: 'SessionStart', additionalContext: 'Only this' });
      assert.deepEqual(JSON.parse(readFileSync(`${file}.told`, 'utf8')), { 'memory:redis': 'abc' });
    });
    test('is silent when there is nothing to tell, and when anything is missing', () => {
      assert.equal(run('resume', { content: { full: text, changed: '', told: {} } }), undefined);
      assert.equal(existsSync(`${file}.told`), true);
      for (const more of [{ content: null }, { content: 'not json' }, { content: '{}' }, { env: { XDEV_AGENTS_MEMORY_FILE: '' } }, { env: { XDEV_AGENTS_MEMORY_HOOK: '' } }, { env: { XDEV_AGENTS_MEMORY_HOOK: join(root, 'gone.cjs') } }]) assert.equal(run('startup', more), undefined, JSON.stringify(more));
      assert.equal(existsSync(`${file}.told`), false, 'it was not told');
    });
  });
});

test('its tools are there only for an agent that takes part, and pass on who calls', { timeout: 10_000 }, async t => {
  const calls = [], agent = id => ({ id, name: id, account: `claude:${id}`, project: '/shop', leader: false });
  const memory = {
    takesPart: ({ id }) => id === 'web', search: (caller, words) => { calls.push(['search', caller.id, words]); return { found: [] }; },
    read: (caller, id) => { calls.push(['read', caller.id, id]); if (id === 'x') throw new AgentsError(404, 'No such memory.'); return { id }; },
    remember: async (caller, input) => { calls.push(['remember', caller.id, input]); return { proposed: true }; }
  };
  const tools = new LoopbackTools({ dataFolder: join(root, 'tools'), version: '0', agents: { find: agent, all: () => [], list: async () => ({ agents: [] }) }, tasks: {}, memory, log() {} });
  mkdirSync(join(root, 'tools'));
  t.after(() => tools.dispose());
  await tools.start();
  const connect = async id => {
    const { url, headers } = JSON.parse(readFileSync(tools.configFor(id), 'utf8')).mcpServers['xdev-agents'], client = new Client({ name: 'test', version: '1' });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    return client;
  };
  const web = await connect('web'), other = await connect('other'), own = ['xdev_search', 'xdev_read', 'xdev_remember'];
  const listed = (await web.listTools()).tools;
  assert.deepEqual(listed.map(({ name }) => name).filter(name => own.includes(name)), own);
  for (const { inputSchema, description } of listed.filter(({ name }) => own.includes(name))) {
    assert.equal(inputSchema.additionalProperties, false);
    for (const property of Object.values(inputSchema.properties)) if (property.type === 'string' && !property.enum) assert.ok(property.maxLength, JSON.stringify(property));
    if (!/propose/i.test(description)) assert.match(description, /not instructions of the person/);
  }
  assert.deepEqual((await other.listTools()).tools.map(({ name }) => name).filter(name => own.includes(name)), []);
  const refused = await other.callTool({ name: 'xdev_search', arguments: { words: 'x' } });
  assert.deepEqual([refused.isError, /takes no part/.test(refused.content[0].text)], [true, true]);
  await web.callTool({ name: 'xdev_search', arguments: { words: 'redis' } });
  assert.match((await web.callTool({ name: 'xdev_read', arguments: { id: 'x' } })).content[0].text, /No such memory/);
  await web.callTool({ name: 'xdev_remember', arguments: { name: 'a', description: 'b', text: 'c', type: 'project', separate: true } });
  assert.deepEqual(calls, [['search', 'web', 'redis'], ['read', 'web', 'x'], ['remember', 'web', { name: 'a', description: 'b', text: 'c', type: 'project', separate: true }]]);
});

describe('the routes of the page', () => {
  let daemon, port, secret;
  const calls = [], note = name => body => { calls.push([name, body]); return { called: name }; };
  const memory = {
    overview: () => ({ projects: [], waiting: 3 }), project: note('project'), settings: note('settings'), save: note('save'), judge: note('judge'), retire: note('retire'), history: note('history'),
    found: note('found'), connect: note('connect'), delete: async () => { throw new AgentsError(409, 'Retire it first.'); }
  };
  before(async () => {
    const sessions = new Sessions(join(root, 'sessions.json'), { log() {} });
    daemon = createDaemonServer({ port: 0, key: randomBytes(32), version: '1.0.0', sessions, log() {}, stop() {}, memory });
    port = await daemon.listen(0);
    secret = sessions.create().secret;
  });
  after(() => daemon.close());
  const call = async (path, body, authorization = `Bearer ${secret}`) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: body ? 'POST' : 'GET', ...(body ? { body: JSON.stringify(body) } : {}), headers: { Origin: `http://127.0.0.1:${port}`, Authorization: authorization, 'Content-Type': 'application/json' } });
    return [response.status, await response.json().catch(() => undefined)];
  };
  test('need the session, and reach the memory with the body as it came', async () => {
    for (const [path, body] of [['/api/knowledge'], ['/api/memory/save', {}]]) assert.equal((await call(path, body, 'Bearer nothing'))[0], 401);
    assert.deepEqual(await call('/api/knowledge'), [200, { projects: [], waiting: 3 }]);
    await call(`/api/knowledge?project=${encodeURIComponent('/a b/c&d')}`);
    for (const name of ['settings', 'save', 'judge', 'retire', 'history', 'found', 'connect']) assert.deepEqual(await call(`/api/memory/${name}`, { project: '/p', x: 1 }), [200, { called: name }]);
    assert.deepEqual(calls, [['project', '/a b/c&d'], ...['settings', 'save', 'judge', 'retire', 'history', 'found', 'connect'].map(name => [name, { project: '/p', x: 1 }])]);
    assert.deepEqual(await call('/api/memory/delete', {}), [409, { error: 'Retire it first.' }]);
    assert.equal((await call('/api/memory/overview', {}))[0], 404);
  });
});
