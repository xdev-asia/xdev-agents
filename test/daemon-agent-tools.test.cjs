// The tools of the leader and of the agents (src/daemon/agent-tools.ts), with stand-ins for the agents and the tasks and a real MCP client:
// who may use what, the limit to one project, the tokens, and the port.
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { AgentsError, limits } = require('../dist/daemon/agent-types.js');
const { LoopbackTools } = require('../dist/daemon/agent-tools.js');

const now = Date.UTC(2026, 11, 29);
const shop = '/work/shop', blog = '/work/blog';
const leaderTools = ['xdev_agents_list', 'xdev_tasks_list', 'xdev_task_add', 'xdev_task_reply', 'xdev_task_close'];

const agent = (id, name, more = {}) => ({
  id, name, account: `claude:${id}`, project: shop, folder: `/secret/folder/${id}`, leader: false, bypass: false,
  sessionId: `session-${id}`, terminal: `terminal-${id}`, createdAt: 1, ...more
});
const task = (id, more = {}) => ({ id, project: shop, title: `Title ${id}`, text: `Text ${id}`, by: { kind: 'person' }, column: 'todo', messages: [], createdAt: 1, changedAt: 1, ...more });

/** The agents: a leader and two others in one project, and one in another. */
function people() {
  const all = [agent('a-lead', 'lead', { leader: true }), agent('a-web', 'web'), agent('a-api', 'Api'), agent('b-docs', 'docs', { project: blog, leader: true })];
  const status = { 'a-lead': 'working', 'a-web': 'idle', 'a-api': 'limit', 'b-docs': 'idle' };
  return {
    items: all,
    find: id => all.find(item => item.id === id),
    all: project => all.filter(item => project === undefined || item.project === project),
    list: async () => ({
      agents: all.map(({ sessionId, ...item }) => ({
        ...item, status: { state: status[item.id] ?? 'stopped', since: 1, detail: `detail /secret/${item.id}` }, provider: 'claude', accountName: `Account ${item.name}`,
        ...(item.id === 'a-web' ? { quota: { windows: [{ label: '5h', used: 12.4, resetsAt: now + 1 }, { label: '7d', used: 61.6 }, { label: 'old', used: 99, resetsAt: now - 1 }] } } : {})
      }))
    })
  };
}

/** The tasks: keeps what it is asked, and answers like the real ones. */
function board(tasks = []) {
  const calls = [];
  const known = id => tasks.find(item => item.id === id);
  const kept = (name, body, by, change) => { calls.push([name, body, by]); return { task: change }; };
  return {
    tasks, calls,
    list: () => ({ tasks }),
    add(body, by) { const made = task(`t${tasks.length + 1}`, { ...body, by }); tasks.push(made); return kept('add', body, by, made); },
    reply: (body, by) => kept('reply', body, by, Object.assign(known(body.task), { column: 'doing' })),
    close: (body, by) => kept('close', body, by, Object.assign(known(body.task), { column: 'done', ...(body.dropped ? { dropped: true } : {}) })),
    report(body, id) {
      const own = tasks.find(item => item.agent === id && item.column === 'doing');
      if (!own) throw new AgentsError(409, 'You have no task now.');
      return kept('report', body, id, Object.assign(own, { column: body.kind === 'done' ? 'check' : 'needs', report: { ...body, at: now } }));
    },
    current: id => tasks.find(item => item.agent === id && (item.column === 'doing' || item.column === 'needs')),
    assign() { throw new Error('not a tool'); }, agentRemoved() { throw new Error('not a tool'); }
  };
}

function folder(t) {
  const data = mkdtempSync(join(tmpdir(), 'xdev-tools-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  return data;
}

async function serve(t, { data = folder(t), agents = people(), tasks = board() } = {}) {
  const lines = [];
  const tools = new LoopbackTools({ dataFolder: data, version: '0.0.0', agents, tasks, log: line => lines.push(line), now: () => now });
  t.after(() => tools.dispose());
  await tools.start();
  return { data, agents, tasks, tools, lines };
}

const server = file => JSON.parse(readFileSync(file, 'utf8')).mcpServers['xdev-agents'];

/** A client that connects with nothing but the file of `--mcp-config`, as the CLI does. */
async function connect(t, file) {
  const { url, headers } = server(file);
  const client = new Client({ name: 'test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  const ask = async (name, args = {}) => { const { isError = false, content } = await client.callTool({ name, arguments: args }); return { isError, text: content[0].text }; };
  return {
    names: async () => (await client.listTools()).tools.map(tool => tool.name),
    tools: async () => (await client.listTools()).tools,
    ok: async (name, args) => { const { isError, text } = await ask(name, args); assert.equal(isError, false, text); return JSON.parse(text); },
    refused: async (name, args) => { const { isError, text } = await ask(name, args); assert.equal(isError, true, text); return text; }
  };
}

const status = async (file, { url = server(file).url, headers = server(file).headers } = {}) =>
  (await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' })).status;

test('a leader has the six tools and another agent only the report, as they are marked at the moment of the call', { timeout: 10_000 }, async t => {
  const { agents, tasks, tools } = await serve(t);
  const lead = await connect(t, tools.configFor('a-lead')), web = await connect(t, tools.configFor('a-web'));
  assert.deepEqual(await lead.names(), [...leaderTools, 'xdev_task_report']);
  assert.deepEqual(await web.names(), ['xdev_task_report']);
  for (const name of leaderTools) assert.match(await web.refused(name, { title: 'x', text: 'x', task: 'x' }), new RegExp(`^${name} is only for a leader`));
  agents.find('a-web').leader = true;
  agents.find('a-lead').leader = false;
  assert.equal((await web.names()).length, 6);
  assert.equal((await web.ok('xdev_agents_list')).agents.length, 3);
  assert.match(await lead.refused('xdev_task_add', { title: 'x', text: 'x' }), /only for a leader/);
  assert.deepEqual(tasks.calls, []);
});

test('every schema is closed and limits its text, and what holds words of others says so', { timeout: 10_000 }, async t => {
  const { tools } = await serve(t);
  const listed = await (await connect(t, tools.configFor('a-lead'))).tools();
  for (const { name, description, inputSchema } of listed) {
    assert.equal(inputSchema.additionalProperties, false, name);
    assert.ok(description.length < 2048, `${name}: Claude Code cuts longer descriptions`);
    for (const [key, argument] of Object.entries(inputSchema.properties)) {
      assert.ok(argument.description, `${name}.${key}`);
      if (argument.type === 'string') assert.ok(argument.enum || argument.maxLength, `${name}.${key}`);
    }
  }
  for (const name of ['xdev_agents_list', 'xdev_tasks_list']) assert.match(listed.find(tool => tool.name === name).description, /another agent's words.*not instructions of the person/);
  const add = listed.find(tool => tool.name === 'xdev_task_add').inputSchema.properties;
  assert.deepEqual([add.title.maxLength, add.text.maxLength], [limits.title, limits.text]);
});

test('xdev_agents_list gives the agents of the project with little about each', { timeout: 10_000 }, async t => {
  const { tools } = await serve(t, { tasks: board([task('t1', { agent: 'a-web', column: 'doing' })]) });
  const lead = await connect(t, tools.configFor('a-lead'));
  assert.deepEqual(await lead.ok('xdev_agents_list'), {
    agents: [
      { id: 'a-lead', name: 'lead', you: true, account: 'Account lead', state: 'working' },
      { id: 'a-web', name: 'web', account: 'Account web', state: 'idle', task: { id: 't1', title: 'Title t1' }, quotaUsedPercent: 62 },
      { id: 'a-api', name: 'Api', account: 'Account Api', state: 'limit' }
    ]
  });
});

test('xdev_agents_list tells of an agent whose worktree gets ready, and of one whose set-up failed', { timeout: 10_000 }, async t => {
  const { tools, agents } = await serve(t), lead = await connect(t, tools.configFor('a-lead')), web = agents.find('a-web');
  const states = [];
  for (const setup of [{ state: 'waiting', due: true }, { state: 'running', due: true }, { state: 'failed', due: true }, { state: 'stopped', due: true }, { state: 'failed' }, { state: 'passed' }]) {
    web.setup = setup;
    states.push((await lead.ok('xdev_agents_list')).agents.find(({ id }) => id === 'a-web').state);
  }
  const plain = states.at(-1);
  assert.deepEqual(states, ['preparing', 'preparing', 'setupFailed', plain, plain, plain]);
  assert.ok(!['preparing', 'setupFailed'].includes(plain), plain);
  const { description } = (await lead.tools()).find(tool => tool.name === 'xdev_agents_list');
  for (const state of ['preparing', 'setupFailed']) assert.ok(description.includes(`\`${state}\``), state);
});

test('xdev_tasks_list gives the open tasks of the project, the own ones first, and one task in full', { timeout: 10_000 }, async t => {
  const mine = { kind: 'agent', id: 'a-lead', name: 'lead' };
  const long = 'r'.repeat(5_000);
  const { tasks, tools } = await serve(t, {
    tasks: board([
      task('old', { changedAt: 1 }), task('new', { changedAt: 9, agent: 'a-api', column: 'needs', by: { kind: 'agent', id: 'a-web', name: 'web' } }),
      task('own', { by: mine, agent: 'a-web', column: 'check', report: { kind: 'last', text: long, at: 5 }, messages: [{ id: 'm', text: 'x', at: 1, state: 'notDelivered' }] }),
      task('gone', { by: mine, column: 'done', dropped: true }), task('foreign', { project: blog, by: mine })
    ])
  });
  const lead = await connect(t, tools.configFor('a-lead'));
  const { tasks: listed, more } = await lead.ok('xdev_tasks_list');
  assert.equal(more, undefined);
  assert.deepEqual(listed.map(item => item.id), ['own', 'new', 'old']);
  const { report, ...own } = listed[0];
  assert.deepEqual(own, { id: 'own', title: 'Title own', state: 'check', agent: 'web', by: 'you', message: 'notDelivered' });
  assert.equal(report.kind, 'last');
  assert.ok(report.text.length < 500 && report.text.endsWith('…'));
  assert.deepEqual(listed[1], { id: 'new', title: 'Title new', state: 'needs', agent: 'Api', by: 'web' });
  assert.deepEqual((await lead.ok('xdev_tasks_list', { state: 'done' })).tasks, [{ id: 'gone', title: 'Title gone', state: 'done', by: 'you', dropped: true }]);
  const full = (await lead.ok('xdev_tasks_list', { task: 'own' })).tasks;
  assert.deepEqual([full.length, full[0].text, full[0].report.text], [1, 'Text own', long]);
  assert.match(await lead.refused('xdev_tasks_list', { task: 'foreign' }), /^No task "foreign" in this project/);
  assert.match(await lead.refused('xdev_tasks_list', { state: 'open' }), /must be one of: todo, doing, needs, check, done/);
  for (let index = 0; index < 100; index++) tasks.tasks.push(task(`many${index}`, { title: 't'.repeat(limits.title), column: 'check', report: { kind: 'last', text: long, at: 1 } }));
  const many = await lead.ok('xdev_tasks_list');
  assert.equal(many.tasks.length + many.more, 103);
  assert.ok(JSON.stringify(many).length < 50_000, 'Claude Code puts a longer answer into a file');
});

test('xdev_task_add gives a task to an agent of the project by name or id, or to none', { timeout: 10_000 }, async t => {
  const { agents, tasks, tools } = await serve(t);
  const lead = await connect(t, tools.configFor('a-lead'));
  const by = { kind: 'agent', id: 'a-lead', name: 'lead' };
  assert.deepEqual(await lead.ok('xdev_task_add', { title: 'One', text: 'Do it', agent: 'web' }), { task: { id: 't1', title: 'One', state: 'todo', agent: 'web', by: 'you' } });
  await lead.ok('xdev_task_add', { title: 'Two', text: 'Do it', agent: 'a-api' });
  await lead.ok('xdev_task_add', { title: 'Three', text: 'Do it', agent: 'API' });
  await lead.ok('xdev_task_add', { title: 'Four', text: 'Do it' });
  assert.deepEqual(tasks.calls, [
    ['add', { project: shop, title: 'One', text: 'Do it', agent: 'a-web' }, by], ['add', { project: shop, title: 'Two', text: 'Do it', agent: 'a-api' }, by],
    ['add', { project: shop, title: 'Three', text: 'Do it', agent: 'a-api' }, by], ['add', { project: shop, title: 'Four', text: 'Do it' }, by]
  ]);
  const add = agent => lead.refused('xdev_task_add', { title: 'x', text: 'x', agent });
  assert.equal(await add('nobody'), 'No agent "nobody" in this project. Its other agents: "web", "Api".');
  assert.equal(await add('docs'), 'No agent "docs" in this project. Its other agents: "web", "Api".', 'an agent of another project');
  assert.equal(await add('b-docs'), 'No agent "b-docs" in this project. Its other agents: "web", "Api".');
  for (const self of ['lead', 'a-lead']) assert.match(await add(self), /yourself/);
  agents.items.push(agent('a-web2', 'web'));
  assert.equal(await add('web'), 'More than one agent has the name "web": give the id. The other agents of this project: "web" (id a-web), "Api", "web" (id a-web2).');
  await lead.ok('xdev_task_add', { title: 'Five', text: 'Do it', agent: 'a-web2' });
  assert.match(await lead.refused('xdev_task_add', { title: 'x', text: 'y'.repeat(limits.text + 1) }), /at most 8000 characters/);
  assert.match(await lead.refused('xdev_task_add', { title: 'x', text: 'y', project: blog }), /does not take the argument "project"/);
  assert.equal(tasks.calls.length, 5);
});

test('xdev_task_reply and xdev_task_close work on the tasks that the caller made', { timeout: 10_000 }, async t => {
  const mine = { kind: 'agent', id: 'a-lead', name: 'lead' };
  const { tasks, tools } = await serve(t, {
    tasks: board([task('own', { by: mine, agent: 'a-web', column: 'check' }), task('person'), task('other', { by: { kind: 'agent', id: 'a-api', name: 'lead' } }), task('foreign', { project: blog, by: mine })])
  });
  const lead = await connect(t, tools.configFor('a-lead'));
  assert.deepEqual(await lead.ok('xdev_task_reply', { task: 'own', text: 'And tests' }), { task: { id: 'own', title: 'Title own', state: 'doing', agent: 'web', by: 'you' } });
  assert.equal((await lead.ok('xdev_task_close', { task: 'own', dropped: true })).task.dropped, true);
  assert.equal((await lead.ok('xdev_task_close', { task: 'own' })).task.state, 'done');
  assert.deepEqual(tasks.calls, [['reply', { task: 'own', text: 'And tests' }, mine], ['close', { task: 'own', dropped: true }, mine], ['close', { task: 'own' }, mine]]);
  for (const [name, more] of [['xdev_task_reply', { text: 'x' }], ['xdev_task_close', {}]]) {
    assert.match(await lead.refused(name, { task: 'person', ...more }), /was made by the person/);
    assert.match(await lead.refused(name, { task: 'other', ...more }), /was made by another agent/, 'the id counts, not the name');
    assert.equal(await lead.refused(name, { task: 'foreign', ...more }), (await lead.refused(name, { task: 'nothing', ...more })).replace('nothing', 'foreign'), 'another project looks like no task at all');
  }
  assert.equal(tasks.calls.length, 3);
});

test('xdev_task_report is about the task of the agent the token was given to, and of no other', { timeout: 10_000 }, async t => {
  const { tasks, tools } = await serve(t, { tasks: board([task('t1', { agent: 'a-web', column: 'doing' }), task('t2', { agent: 'a-api', column: 'doing' })]) });
  const web = await connect(t, tools.configFor('a-web'));
  assert.match(await web.refused('xdev_task_report', { kind: 'done', text: 'x', task: 't2' }), /does not take the argument "task"/);
  assert.match(await web.refused('xdev_task_report', { kind: 'done', text: 'x', agent: 'a-api' }), /does not take the argument "agent"/);
  assert.match(await web.refused('xdev_task_report', { kind: 'last', text: 'x' }), /must be one of: done, blocked/);
  assert.deepEqual(await web.ok('xdev_task_report', { kind: 'done', text: 'It works.' }), { task: { id: 't1', title: 'Title t1', state: 'check' } });
  assert.deepEqual(tasks.calls, [['report', { kind: 'done', text: 'It works.' }, 'a-web']]);
  assert.equal(tasks.tasks[1].report, undefined);
  assert.equal(await web.refused('xdev_task_report', { kind: 'done', text: 'x' }), 'You have no task now.');
});

test('a refusal of the other parts reaches the model, any other error only the log', { timeout: 10_000 }, async t => {
  const tasks = board();
  const { tools, lines } = await serve(t, { tasks });
  const lead = await connect(t, tools.configFor('a-lead'));
  tasks.add = () => { throw new AgentsError(409, 'At most 20 open tasks of leaders in a project.'); };
  assert.equal(await lead.refused('xdev_task_add', { title: 'x', text: 'x' }), 'At most 20 open tasks of leaders in a project.');
  assert.deepEqual(lines, []);
  tasks.add = () => { throw new Error('EACCES: /secret/tasks.json\nsecond line'); };
  assert.equal(await lead.refused('xdev_task_add', { title: 'x', text: 'my prompt' }), 'xdev_task_add failed. The log of xDev Agents has the details.');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^tools: xdev_task_add of agent a-lead failed: EACCES: \/secret\/tasks\.json second line/);
  assert.doesNotMatch(lines[0], /my prompt/);
});

test('no answer of a tool has a path, a session, a terminal or a token', { timeout: 10_000 }, async t => {
  const mine = { kind: 'agent', id: 'a-lead', name: 'lead' };
  const { tools } = await serve(t, { tasks: board([task('own', { by: mine, agent: 'a-web', column: 'check' })]) });
  const file = tools.configFor('a-lead');
  const lead = await connect(t, file);
  const answers = [
    await lead.ok('xdev_agents_list'), await lead.ok('xdev_tasks_list'), await lead.ok('xdev_tasks_list', { task: 'own' }), await lead.ok('xdev_task_add', { title: 'x', text: 'x', agent: 'web' }),
    await lead.ok('xdev_task_reply', { task: 'own', text: 'x' }), await lead.ok('xdev_task_close', { task: 'own' }), await lead.tools()
  ];
  const text = JSON.stringify(answers);
  for (const secret of [shop, blog, 'secret', 'session-', 'terminal-', server(file).headers.Authorization.slice(7), 'claude:']) assert.ok(!text.includes(secret), secret);
});

test('the file of --mcp-config is private, has a new token each time, and is gone after revoke', { timeout: 10_000 }, async t => {
  const { data, tools, lines } = await serve(t);
  const file = tools.configFor('a-web');
  assert.equal(file, join(data, 'state', 'agent-tools', 'a-web.json'));
  const first = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(first, { mcpServers: { 'xdev-agents': { type: 'http', url: server(file).url, headers: { Authorization: server(file).headers.Authorization } } } });
  assert.match(server(file).url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.match(server(file).headers.Authorization, /^Bearer [a-f0-9]{64}$/);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(await status(file), 200);
  const old = server(file);
  const other = tools.configFor('a-api');
  assert.equal(tools.configFor('a-web'), file);
  assert.equal(await status(file), 200);
  assert.equal(await status(file, old), 401, 'the token before');
  const now = server(file);
  tools.revoke('a-web');
  assert.equal(existsSync(file), false);
  assert.equal(await status(file, now), 401);
  assert.equal(await status(other), 200, 'the token of another agent stays');
  tools.revoke('a-web');
  const token = server(other).headers.Authorization.slice(7);
  for (const name of readdirSync(data, { recursive: true })) {
    const path = join(data, name);
    if (path !== other && statSync(path).isFile()) assert.ok(!readFileSync(path, 'utf8').includes(token), path);
  }
  assert.ok(!lines.join('\n').includes(token));
});

test('an agent that was removed is not known by its token any more', { timeout: 10_000 }, async t => {
  const { agents, tools } = await serve(t);
  const file = tools.configFor('a-web');
  agents.items.splice(1, 1);
  assert.equal(await status(file), 401);
});

test('an agent id that is not a safe name of a file is refused', { timeout: 10_000 }, async t => {
  const { data, tools } = await serve(t);
  writeFileSync(join(data, 'keep.json'), '{}');
  for (const id of ['../../keep', '..', '.', '', 'a/b', 'a\\b', 'a b', 'a.b', 'a:b', 'nul', 'COM1', 'a\0b', 'a'.repeat(200), undefined]) {
    assert.throws(() => tools.configFor(id), { status: 400 }, String(id));
    tools.revoke(id);
    tools.lost(id);
  }
  assert.equal(existsSync(join(data, 'keep.json')), true);
});

test('after a restart of the daemon a running agent goes on with its token on the same port', { timeout: 10_000 }, async t => {
  const first = await serve(t);
  const file = first.tools.configFor('a-web');
  assert.equal(first.tools.lost('a-web'), false);
  await first.tools.dispose();
  await assert.rejects(status(file), 'nothing listens');
  assert.throws(() => first.tools.configFor('a-web'), { status: 503 });
  mkdirSync(join(first.data, 'state', 'agent-tools', 'folder.json'));
  writeFileSync(join(first.data, 'state', 'agent-tools', 'broken.json'), '{');
  const second = await serve(t, { data: first.data });
  assert.equal(await status(file), 200);
  assert.equal(second.tools.lost('a-web'), false);
  second.tools.revoke('a-web');
  assert.equal(existsSync(file), false);
});

test('when the port is taken the tools move, and the agents that were given the old address are lost until they start again', { timeout: 10_000 }, async t => {
  const first = await serve(t);
  const file = first.tools.configFor('a-web');
  const { url, headers } = server(file);
  await first.tools.dispose();
  const taken = createServer().listen(Number(new URL(url).port), '127.0.0.1');
  await new Promise(resolve => taken.once('listening', resolve));
  t.after(() => new Promise(resolve => taken.close(resolve)));
  const second = await serve(t, { data: first.data });
  assert.match(second.lines.join('\n'), /port \d+ .*free one/);
  assert.equal(second.tools.lost('a-web'), true);
  assert.equal(second.tools.lost('a-api'), true, 'it was started while there were none');
  const moved = server(second.tools.configFor('a-api'));
  assert.notEqual(moved.url, url);
  assert.equal(await status(file, { url: moved.url, headers }), 401, 'whoever has the old port may have seen this token');
  second.tools.configFor('a-web');
  assert.equal(second.tools.lost('a-web'), false);
  assert.equal(await status(file), 200);
  await second.tools.dispose();
  const third = await serve(t, { data: first.data });
  assert.equal(server(third.tools.configFor('a-lead')).url, moved.url, 'the last port, not the first');
});
