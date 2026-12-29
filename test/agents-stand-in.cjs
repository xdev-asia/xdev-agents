// A small stand-in for the daemon, for the tests of the Agents page (test/web-agents-page.test.cjs and e2e/run-agents-web.cjs): the page
// under the daemon's own CSP, and the routes and events of docs/specs/2026-12-29-agents-app-plan.md with the shapes of
// src/daemon/agent-types.ts. It keeps lists and answers; it starts no program and knows no rule of the real one beyond what a test needs.
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { WebSocketServer } = require('ws');
const { shellCsp } = require('../dist/daemon/http.js');
const { shellHtml, webAssets } = require('../dist/daemon/web-shell.js');
const { protocols } = require('../dist/names.js');

const session = { id: 'stand-in', secret: 'stand-in-secret' };
const minute = 60_000;

/** Agents, tasks, accounts and projects as a person would have them after an hour, with a text in every place that comes from an agent. */
function sample(now = Date.now()) {
  const shop = '/home/me/code/shop', docs = '/home/me/code/handbook', tools = '/home/me/code/tools';
  const quota = (five, week) => ({ observedAt: now - minute, windows: [{ label: '5h', used: five, resetsAt: now + 130 * minute }, { label: '7d', used: week, resetsAt: now + 3 * 1440 * minute }] });
  const work = { id: 'claude:11111111-1111-4111-8111-111111111111', provider: 'claude', name: 'Work', createdAt: now - 1e9, lastUsedAt: now - minute, quota: quota(42, 18) };
  const personal = { id: 'claude:22222222-2222-4222-8222-222222222222', provider: 'claude', name: 'Personal', createdAt: now - 1e9, lastUsedAt: now - minute, quota: quota(23, 74), linked: true };
  const codex = { id: 'codex:33333333-3333-4333-8333-333333333333', provider: 'codex', name: 'Codex', createdAt: now - 1e9 };
  const agent = (name, account, project, status, more = {}) => ({
    id: `agent-${name}`, name, account: account.id, accountName: account.name, provider: account.provider, ...(account.quota ? { quota: account.quota } : {}), project, folder: project,
    ...(more.worktree === false ? {} : { worktree: { repo: project, path: `/home/me/.xdev-agents/worktrees/${name}`, branch: `xdev/agent/${name}`, base: 'fcbe302' } }),
    leader: !!more.leader, bypass: !!more.bypass, createdAt: now - 90 * minute, ...(status.state === 'stopped' ? {} : { terminal: `terminal-${name}` }), status, ...(more.hold ? { hold: more.hold } : {}), ...(more.toolsLost ? { toolsLost: true } : {})
  });
  const task = (id, title, column, name, more = {}) => ({
    id: `task-${id}`, project: shop, title, text: more.text ?? title, ...(name ? { agent: `agent-${name}` } : {}), by: more.by ?? { kind: 'person' }, column,
    ...(more.report ? { report: { at: now - (more.minutes ?? 5) * minute, ...more.report } } : {}),
    messages: (more.messages ?? (column === 'todo' ? [] : ['delivered'])).map((state, index) => ({ id: `${id}-${index}`, text: index ? `Message ${index}` : more.text ?? title, at: now - (30 - index) * minute, state })),
    createdAt: now - (more.age ?? 40) * minute, changedAt: now - (more.minutes ?? 5) * minute, ...(more.dropped ? { dropped: true } : {})
  });
  const leader = { kind: 'agent', id: 'agent-leader', name: 'leader' };
  return {
    accounts: [work, personal, codex],
    projects: [{ path: shop, name: 'shop', trusted: true, missing: false }, { path: docs, name: 'handbook', trusted: true, missing: false }, { path: tools, name: 'tools', trusted: false, missing: false }],
    agents: [
      agent('leader', work, shop, { state: 'working', since: now - 40_000 }, { leader: true, worktree: false }),
      agent('backend', work, shop, { state: 'needs', since: now - 2 * minute, detail: 'Allow "npm install stripe"?' }),
      agent('web', personal, shop, { state: 'working', since: now - 3 * minute, detail: 'Edit src/checkout/Page.tsx' }),
      agent('docs', personal, docs, { state: 'idle', since: now - 12 * minute }, { hold: 'typed' }),
      agent('tests', codex, shop, { state: 'unknown', since: now - 20 * minute, outputAt: now - 3_000 }),
      agent('release', work, tools, { state: 'stopped', since: now - 26 * 60 * minute, detail: 'Claude Code ended with code 1.' }, { worktree: false })
    ],
    tasks: [
      task(1, 'Checkout with a saved card', 'doing', 'leader', { text: 'Split the checkout work and give it to backend and web.', minutes: 9 }),
      task(2, 'Payment endpoint', 'needs', 'backend', { by: leader, minutes: 2, text: 'Add POST /api/payments. It takes the id of a saved card and answers with the state of the payment.' }),
      task(3, 'Checkout page', 'doing', 'web', { by: leader, minutes: 3, text: 'Build the page for a saved card.\nUse the form of the address page.' }),
      task(4, 'Error texts of the payment form', 'todo', 'web', { by: leader }),
      task(5, 'Look for unused packages', 'todo', undefined, { age: 20 }),
      { ...task(6, 'Describe the refund process', 'check', 'docs', { minutes: 12, messages: ['delivered', 'waiting'], report: { kind: 'last', text: 'I wrote docs/refunds.md with the three cases you named. One thing is open: who approves a refund above 500 euros? The old page says support, the policy says finance.' } }), project: docs },
      { ...task(7, 'Glossary', 'check', 'docs', { minutes: 25, report: { kind: 'done', text: '41 terms, sorted, with links from the pages that use them.' } }), project: docs },
      task(8, 'Move the cart to the server', 'done', 'web', { minutes: 70, report: { kind: 'done', text: 'Moved, with tests.' } }),
      task(9, 'Try a new date picker', 'done', 'web', { minutes: 200, dropped: true })
    ],
    screens: {
      'terminal-backend': [
        '\x1b[1m> \x1b[0mAdd POST /api/payments. It takes the id of a saved card and answers', '  with the state of the payment.', '',
        '\x1b[32m●\x1b[0m I will use the official client for the payment provider.', '',
        '\x1b[34m───────────────────────────────────────────────\x1b[0m', ' \x1b[1mBash command\x1b[0m', '', '   npm install stripe', '   Install the client of the payment provider', '',
        ' Do you want to proceed?', ' \x1b[36m❯ 1. Yes\x1b[0m', '   2. Yes, and do not ask again for npm install', '   3. No, and tell the agent what to do differently', ''
      ]
    }
  };
}

const json = (response, status, value) => { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(value)); };

async function startStandIn(data = sample()) {
  const state = { accounts: [], projects: [], agents: [], tasks: [], screens: {}, ...data };
  const terminal = (id, name) => ({ id, name, shellPath: 'claude', cols: 80, rows: 24, created: Date.now(), exited: false });
  const terminals = state.agents.filter(agent => agent.terminal).map(agent => terminal(agent.terminal, agent.name));
  const calls = [], failures = new Map(), typed = new Map(), pages = new Set();
  let port = 0, kept, streamPort;

  const emit = event => { for (const page of pages) page.send(JSON.stringify({ channel: 'events', ...event })); };
  const change = (list, event, key) => (id, patch) => {
    const index = state[list].findIndex(item => item.id === id), next = { ...state[list][index], ...patch };
    for (const name of Object.keys(next)) if (next[name] === undefined) delete next[name];
    state[list][index] = next;
    emit({ type: event, [key]: next });
    return next;
  };
  const changeAgent = change('agents', 'agent.changed', 'agent');
  const changeTask = (id, patch) => change('tasks', 'task.changed', 'task')(id, { changedAt: Date.now(), ...patch });
  const refuse = (status, message) => { throw Object.assign(new Error(message), { status }); };
  const agentOf = body => state.agents.find(agent => agent.id === body.agent) ?? refuse(404, 'There is no such agent.');
  const taskOf = body => state.tasks.find(task => task.id === body.task) ?? refuse(404, 'There is no such task.');
  const message = (text, how) => ({ id: randomUUID(), text, at: Date.now(), state: how });

  const routes = {
    'GET /api/status': () => ({ version: '0.1.0' }),
    'GET /api/settings': () => ({ settings: [] }),
    'GET /api/agents': () => ({ agents: state.agents }),
    'GET /api/tasks': () => ({ tasks: state.tasks }),
    'GET /api/accounts': () => ({ accounts: state.accounts }),
    'GET /api/projects': () => ({ projects: state.projects, warnings: [] }),
    'GET /api/terminals': () => ({ terminals }),
    'POST /api/terminals/ticket': body => ({ terminal: body.terminal, ticket: 'a.b', port: streamPort ?? port }),
    'POST /api/projects/trust': body => {
      const project = state.projects.find(item => item.path === body.path) ?? refuse(404, 'There is no such project.');
      project.trusted = body.trusted;
      return { project };
    },
    'POST /api/accounts/link': body => {
      const account = { id: `${body.provider}:${randomUUID()}`, provider: body.provider, name: body.name, linked: true };
      state.accounts.push(account);
      return account;
    },
    'POST /api/accounts/remove': body => {
      state.accounts = state.accounts.filter(account => account.id !== body.account);
      // As in the daemon the terminals of the account close, and its agents stay without it.
      for (const agent of state.agents.filter(item => item.account === body.account)) changeAgent(agent.id, { accountName: undefined, quota: undefined, terminal: undefined, hold: undefined, status: { state: 'stopped', since: Date.now() } });
      return { removed: true };
    },
    'POST /api/projects/remove': body => { state.projects = state.projects.filter(project => project.path !== body.path); return { removed: true }; },
    'POST /api/agents/add': body => {
      const account = state.accounts.find(item => item.id === body.account) ?? refuse(404, 'There is no such account.');
      const trusted = state.projects.find(project => project.path === body.project)?.trusted;
      if (body.bypass && !trusted) refuse(403, 'Trust this project before an agent in it gets the bypass mode.');
      if (body.worktree !== false && !trusted) refuse(403, 'Trust this project before an agent in it gets a worktree.');
      if (state.agents.some(agent => agent.name === body.name && agent.project === body.project)) refuse(409, 'An agent of this project has that name.');
      const agent = {
        id: randomUUID(), name: body.name, account: account.id, accountName: account.name, provider: account.provider, project: body.project, folder: body.project, leader: !!body.leader, bypass: !!body.bypass, createdAt: Date.now(),
        ...(body.worktree === false ? {} : { worktree: { repo: body.project, path: `/home/me/.xdev-agents/worktrees/${body.name}`, branch: `xdev/agent/${body.name}`, base: 'fcbe302' } }),
        status: { state: 'stopped', since: Date.now() }
      };
      state.agents.push(agent);
      emit({ type: 'agent.changed', agent });
      return { agent };
    },
    'POST /api/agents/start': body => {
      const agent = agentOf(body), id = `terminal-${agent.name}`;
      if (!state.projects.find(project => project.path === agent.project)?.trusted) refuse(409, 'This project is not trusted.');
      terminals.push(terminal(id, agent.name));
      return { agent: changeAgent(agent.id, { terminal: id, status: { state: 'idle', since: Date.now() } }) };
    },
    'POST /api/agents/stop': body => {
      const agent = agentOf(body), index = terminals.findIndex(item => item.id === agent.terminal);
      if (index >= 0) emit({ type: 'terminal.closed', terminal: terminals.splice(index, 1)[0].id, exit: {} });
      return { agent: changeAgent(agent.id, { terminal: undefined, toolsLost: undefined, hold: undefined, status: { state: 'stopped', since: Date.now() } }) };
    },
    'POST /api/agents/change': body => ({ agent: changeAgent(agentOf(body).id, { ...(body.name === undefined ? {} : { name: body.name }), ...(body.leader === undefined ? {} : { leader: body.leader }) }) }),
    'POST /api/agents/send-now': body => ({ agent: changeAgent(agentOf(body).id, { hold: undefined }) }),
    'POST /api/agents/remove': body => {
      const agent = agentOf(body);
      state.agents = state.agents.filter(item => item !== agent);
      emit({ type: 'agent.removed', agent: agent.id });
      for (const task of state.tasks.filter(item => item.agent === agent.id && item.column !== 'done')) changeTask(task.id, { agent: undefined, column: 'todo' });
      return { removed: true, ...(kept ? { kept } : {}) };
    },
    'POST /api/tasks/add': body => {
      const now = Date.now(), open = state.tasks.some(task => task.agent === body.agent && ['doing', 'needs'].includes(task.column));
      // An idle agent without another task gets it at once.
      const begins = body.agent && !open && state.agents.find(agent => agent.id === body.agent)?.status.state === 'idle';
      const task = {
        id: randomUUID(), project: body.project, title: body.title, text: body.text, ...(body.agent ? { agent: body.agent } : {}), by: { kind: 'person' },
        column: begins ? 'doing' : 'todo', messages: begins ? [message(body.text, 'waiting')] : [], createdAt: now, changedAt: now
      };
      state.tasks.push(task);
      emit({ type: 'task.changed', task });
      return { task };
    },
    'POST /api/tasks/assign': body => ({ task: changeTask(taskOf(body).id, { agent: body.agent ?? undefined }) }),
    'POST /api/tasks/reply': body => { const task = taskOf(body); return { task: changeTask(task.id, { column: ['needs', 'limit'].includes(state.agents.find(agent => agent.id === task.agent)?.status.state) ? 'needs' : 'doing', dropped: undefined, messages: [...task.messages, message(body.text, 'waiting')] }) }; },
    'POST /api/tasks/close': body => ({ task: changeTask(taskOf(body).id, { column: 'done', ...(body.dropped ? { dropped: true } : {}) }) })
  };

  const server = createServer(async (request, response) => {
    const path = request.url.split('?')[0], route = `${request.method} ${path}`;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (route === 'GET /') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': shellCsp(port) }); response.end(shellHtml); return; }
    if (webAssets.some(name => path === `/web/${name}`)) {
      response.writeHead(200, { 'Content-Type': `${path.endsWith('.css') ? 'text/css' : 'text/javascript'}; charset=utf-8` });
      response.end(readFileSync(join(__dirname, '..', 'dist', path.slice(1))));
      return;
    }
    if (path === '/favicon.ico') { response.writeHead(204); response.end(); return; }
    if (route === 'POST /api/session') return json(response, 200, session);
    if (route === 'POST /api/session/verify') {
      const key = createHash('sha256').update(session.secret).digest();
      return json(response, 200, { proof: createHmac('sha256', key).update(['session', port, body.id, body.challenge].join('|')).digest('base64url') });
    }
    if (request.headers.authorization !== `Bearer ${session.secret}`) return json(response, 401, { error: 'Not signed in.' });
    if (request.method === 'POST') calls.push({ path, body });
    const failure = failures.get(path);
    if (failure) { failures.delete(path); return json(response, failure.status, { error: failure.error }); }
    if (!routes[route]) return json(response, 404, { error: 'Not found.' });
    try { json(response, 200, routes[route](body)); } catch (error) { json(response, error.status ?? 500, { error: error.message }); }
  });

  const sockets = new WebSocketServer({ noServer: true, handleProtocols: () => protocols.page });
  server.on('upgrade', (request, socket, head) => sockets.handleUpgrade(request, socket, head, client => {
    if (request.url === '/ws') {
      pages.add(client);
      client.on('close', () => pages.delete(client));
      client.send(JSON.stringify({ channel: 'events', type: 'hello', version: '0.1.0' }));
      return;
    }
    const id = decodeURIComponent(request.url.replace('/term/', '')), shown = terminals.find(item => item.id === id);
    client.on('message', (bytes, binary) => {
      if (binary) { typed.set(id, (typed.get(id) ?? '') + bytes.toString('utf8')); return; }
      const size = JSON.parse(bytes.toString('utf8'));
      if (shown && size.type === 'size') Object.assign(shown, { cols: size.cols, rows: size.rows });
    });
    client.send(JSON.stringify({ type: 'screen', cols: shown?.cols ?? 80, rows: shown?.rows ?? 24, data: (state.screens[id] ?? [`The terminal of ${shown?.name}.`, '> ']).join('\r\n') }));
  }));

  await new Promise(done => server.listen(0, '127.0.0.1', done));
  port = server.address().port;
  return {
    /** The port in the tickets of the terminals, when it is not this one: the CSP of the page does not allow it. */
    streamsOn: other => { streamPort = other; },
    /** What the daemon tells of a turn of `agent` on `task` that ended with an error (`StopFailure`), or with a report that it is blocked. */
    failTurn(agent, task, text) {
      changeTask(task, { column: 'needs', report: { kind: 'last', text, at: Date.now() } });
      changeAgent(agent, { status: { state: 'idle', since: Date.now(), detail: text } });
    },
    block(agent, task, text) {
      changeTask(task, { column: 'needs', report: { kind: 'blocked', text, at: Date.now() } });
      changeAgent(agent, { status: { state: 'idle', since: Date.now() } });
    },
    port, url: `http://127.0.0.1:${port}/#code=stand-in`, state, terminals, calls, typed, emit, changeAgent, changeTask,
    /** The next request to `path` is refused with this. */
    refuse: (path, status, error) => failures.set(path, { status, error }),
    /** What the next removal of an agent answers as the worktree that stays. */
    keep: worktree => { kept = worktree; },
    /** Ends the sockets of the pages, as a daemon that stops does. */
    drop: () => { for (const page of pages) page.terminate(); },
    connected: () => pages.size,
    async stop() {
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    }
  };
}

module.exports = { sample, startStandIn };
