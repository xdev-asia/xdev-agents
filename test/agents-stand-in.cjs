// A small stand-in for the daemon, for the tests of the Agents page (test/web-agents-page.test.cjs and e2e/run-agents-web.cjs): the page
// under the daemon's own CSP, and the routes and events of docs/specs/2026-12-29-agents-app-plan.md with the shapes of
// src/daemon/agent-types.ts. It keeps lists and answers; it starts no program and knows no rule of the real one beyond what a test needs.
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { mkdtempSync, readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { WebSocketServer } = require('ws');
const { git } = require('../dist/daemon/git.js');
const { shellCsp } = require('../dist/daemon/http.js');
const { SharedMemory } = require('../dist/daemon/shared-memory.js');
const { shellHtml, webAssets } = require('../dist/daemon/web-shell.js');
const { protocols } = require('../dist/names.js');
const removeFolder = require('./remove-folder.cjs');

const session = { id: 'stand-in', secret: 'stand-in-secret' };
const minute = 60_000;

/** Agents, tasks, accounts and projects as a person would have them after an hour, with a text in every place that comes from an agent. */
function sample(now = Date.now()) {
  const shop = '/home/me/code/shop', docs = '/home/me/code/handbook', tools = '/home/me/code/tools';
  const quota = (five, week) => ({ observedAt: now - minute, windows: [{ label: '5h', used: five, resetsAt: now + 130 * minute }, { label: '7d', used: week, resetsAt: now + 3 * 1440 * minute }] });
  const work = { id: 'claude:11111111-1111-4111-8111-111111111111', provider: 'claude', name: 'Work', createdAt: now - 1e9, lastUsedAt: now - minute, quota: quota(42, 18), signedIn: true };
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

/** What the agents with a worktree changed, by agent: the files as the daemon lists them, each with the text of `git diff` from its first `@@` on. */
function sampleChanges() {
  const page = [
    '@@ -1,7 +1,8 @@', " import { useState } from 'react';", "-import { Form } from '../form';", "+import { Form, Field } from '../form';", "+import { useCards } from './cards';", ' ',
    ' export function Page({ order }) {', "   const [card, setCard] = useState('');", '   return (',
    '@@ -31,6 +32,9 @@ export function Page({ order }) {', '       <Form onSubmit={pay}>', '         <h1>Pay {order.total}</h1>',
    '+        {cards.map(item => <Field key={item.id} type="radio" name="card" label={`Card that ends with ${item.last4}, valid until ${item.month}/${item.year}`} onChange={() => setCard(item.id)} />)}',
    '+', '+        <p>Another card</p>', '         <CardFields value={card} onChange={setCard} />', '       </Form>', '     </main>'
  ].join('\n');
  return {
    'agent-web': {
      into: 'main', branch: 'xdev/agent/web', tip: '1'.repeat(40), uncommitted: true, files: [
        { path: 'src/checkout/Page.tsx', kind: 'changed', added: 5, removed: 1, text: page },
        { path: 'src/checkout/cards.ts', kind: 'added', added: 3, removed: 0, text: '@@ -0,0 +1,3 @@\n+/** <b>The</b> saved cards of the person. */\n+export const useCards = () => load(\'/api/cards\');\n+// \u202egnp.exe\u202c is a file' },
        { path: 'src/form/legacy-fields.tsx', kind: 'deleted', added: 0, removed: 2, text: '@@ -1,2 +0,0 @@\n-// Not used any more.\n-export {};\n\\ No newline at end of file' },
        { path: 'src/form/Field.tsx', from: 'src/form/Input.tsx', kind: 'renamed', added: 0, removed: 0, text: '' },
        { path: 'public/images/cards/a-long-name-of-a-picture-that-somebody-exported-from-another-program@2x.png', kind: 'added', binary: true, text: '' }
      ]
    },
    'agent-docs': {
      into: 'main', branch: 'xdev/agent/docs', tip: '2'.repeat(40), files: [
        { path: 'docs/refunds.md', kind: 'added', added: 2, removed: 0, text: '@@ -0,0 +1,2 @@\n+# Refunds\n+Support approves a refund.' },
        { path: 'docs/index.md', kind: 'changed', added: 1, removed: 0, text: '@@ -4,2 +4,3 @@ ## Money\n - [Payments](payments.md)\n+- [Refunds](refunds.md)\n - [Taxes](taxes.md)' }
      ]
    }
  };
}

const json = (response, status, value) => { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(value)); };

/**
 * The shared memory is the real one, with git, in a folder of its own: its rules are not written a second time here. `clock.now` is its time.
 * `folders`: where Claude Code keeps the things of an account, by the name of the account.
 */
function realMemory(state, emit) {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-stand-in-memory-')), clock = {};
  const memory = new SharedMemory({
    dataFolder: folder, run: git({ dataFolder: folder }), agents: () => state.agents, now: () => clock.now ?? Date.now(), log: () => {},
    projects: { known: path => { if (!state.projects.some(project => project.path === path)) throw Object.assign(new Error('No such project.'), { status: 404 }); return path; }, all: () => state.projects.map(({ path }) => path) },
    accounts: async () => state.accounts.filter(({ provider }) => provider === 'claude').map(({ id, name }) => ({ id, name, folder: join(folder, 'accounts', name) })),
    task: id => state.tasks.find(task => task.agent === id && task.column === 'doing')?.title
  });
  memory.onChange = project => emit({ type: 'knowledge.changed', ...(project === undefined ? {} : { project }) });
  return { memory, clock, folder };
}

async function startStandIn(data = sample()) {
  // `ownSignIn`: there is a `~/.claude` that no account uses. `folders`: what can be added as a project, `false` for one that is no git
  // repository. `note`: what the next agent that is made is told with.
  const state = { accounts: [], projects: [], agents: [], tasks: [], screens: {}, changes: sampleChanges(), folders: {}, ...data };
  const terminal = (id, name) => ({ id, name, shellPath: 'claude', cols: 80, rows: 24, created: Date.now(), exited: false });
  const terminals = state.agents.filter(agent => agent.terminal).map(agent => terminal(agent.terminal, agent.name));
  const calls = [], failures = new Map(), held = new Map(), typed = new Map(), pages = new Set();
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

  // ---- The commands of a project. Nothing is run: a test says how each run goes on with `endRun`.
  const commandsOf = agent => ({ setup: [], checks: [], ...state.projects.find(project => project.path === agent.project)?.commands });
  const outputs = new Map();
  const begin = (agent, kind, more = {}) => {
    const at = Date.now(), [first, ...rest] = commandsOf(agent)[kind];
    outputs.set(`${agent.id} ${kind}`, [{ command: first, text: `Output of ${first}\n` }]);
    return changeAgent(agent.id, { [kind]: { kind, state: 'running', at, commands: [{ text: first, state: 'running', at }, ...rest.map(text => ({ text, state: 'waiting' }))], ...more } });
  };
  /** The commands of a run pass up to the last one, which ends as `state` says. */
  const endRun = (id, kind, how, { code = 1, output, ...more } = {}) => {
    const run = state.agents.find(agent => agent.id === id)[kind], last = how === 'passed' ? run.commands.length - 1 : run.commands.findIndex(command => command.state === 'running');
    const commands = run.commands.map(({ text }, index) => (index > last ? { text, state: 'skipped' } : { text, at: run.at, ms: 6_000, ...(index < last || how === 'passed' ? { state: 'passed', code: 0 } : how === 'failed' ? { state: 'failed', code } : { state: 'stopped' }) }));
    outputs.set(`${id} ${kind}`, commands.slice(0, last + 1).map(({ text }, index) => ({ command: text, text: index === last && output !== undefined ? output : `Output of ${text}\n` })));
    if (kind === 'checks' && state.changes[id]) state.changes[id].checks = { tip: run.tip, ...more };
    return changeAgent(id, { [kind]: { ...run, ...(how === 'passed' ? { due: undefined } : {}), state: how, commands } });
  };

  const { memory, clock, folder: memoryFolder } = realMemory(state, emit);

  const routes = {
    'GET /api/knowledge': (_body, query) => (query.has('project') ? memory.project(query.get('project')) : memory.overview()),
    ...Object.fromEntries(['settings', 'save', 'judge', 'retire', 'delete', 'history', 'found', 'connect'].map(name => [`POST /api/memory/${name}`, body => memory[name](body)])),
    'GET /api/status': () => ({ version: '0.1.0' }),
    'GET /api/settings': () => ({ settings: [] }),
    'GET /api/agents': () => ({ agents: state.agents }),
    'GET /api/tasks': () => ({ tasks: state.tasks }),
    'GET /api/accounts': () => ({ accounts: state.accounts, ...(state.ownSignIn ? { ownSignIn: true } : {}) }),
    'GET /api/projects': () => ({ projects: state.projects, warnings: [] }),
    'GET /api/terminals': () => ({ terminals }),
    'POST /api/terminals/ticket': body => ({ terminal: body.terminal, ticket: 'a.b', port: streamPort ?? port }),
    'POST /api/projects/add': body => {
      const known = state.projects.find(item => item.path === body.path);
      if (known) return { project: known, warnings: [] };
      if (!(body.path in state.folders)) refuse(400, 'path must be a folder that exists.');
      const project = { path: body.path, name: body.path.split('/').pop(), trusted: false, missing: false };
      state.projects.push(project);
      return { project, warnings: [] };
    },
    'POST /api/accounts/open': body => {
      const account = state.accounts.find(item => item.id === body.account) ?? refuse(404, 'No such account.'), id = `sign-in-${terminals.length}`;
      terminals.push(terminal(id, `Claude Code · ${account.name}`));
      emit({ type: 'terminal.opened', terminal: id });
      return { terminal: terminals.at(-1), capture: false };
    },
    'POST /api/projects/trust': body => {
      const project = state.projects.find(item => item.path === body.path) ?? refuse(404, 'There is no such project.');
      project.trusted = body.trusted;
      return { project };
    },
    'POST /api/projects/commands': ({ path, setup, checks }) => {
      const project = state.projects.find(item => item.path === path) ?? refuse(404, 'There is no such project.');
      if (!project.trusted) refuse(403, 'Trust this project before it gets commands.');
      project.commands = { setup, checks };
      return { project };
    },
    'POST /api/agents/setup': body => ({ agent: begin(agentOf(body), 'setup', { due: true }) }),
    'POST /api/agents/output': body => ({ run: agentOf(body)[body.kind], output: outputs.get(`${body.agent} ${body.kind}`) ?? [] }),
    'POST /api/agents/checks': body => { const agent = agentOf(body); begin(agent, 'checks', { tip: state.changes[agent.id].tip }); return { checking: true }; },
    'POST /api/agents/checks/stop': body => { endRun(body.agent, 'checks', 'stopped'); return { stopped: true }; },
    'POST /api/accounts/link': body => {
      const account = { id: `${body.provider}:${randomUUID()}`, provider: body.provider, name: body.name, linked: true, ...(state.linkedSignIn === undefined ? {} : { signedIn: state.linkedSignIn }) };
      state.accounts.push(account);
      if (body.path === '~/.claude') state.ownSignIn = undefined;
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
      if (body.model !== undefined && account.provider !== 'claude') refuse(400, 'Only a Claude Code agent can have a model here.');
      if (body.worktree !== false && !trusted) refuse(403, 'Trust this project before an agent in it gets a worktree.');
      if (state.agents.some(agent => agent.name === body.name && agent.project === body.project)) refuse(409, 'An agent of this project has that name.');
      const agent = {
        id: randomUUID(), name: body.name, account: account.id, accountName: account.name, provider: account.provider, project: body.project, folder: body.project, leader: !!body.leader, bypass: !!body.bypass, createdAt: Date.now(),
        ...(body.worktree === false || state.folders[body.project] === false ? {} : { worktree: { repo: body.project, path: `/home/me/.xdev-agents/worktrees/${body.name}`, branch: `xdev/agent/${body.name}`, base: 'fcbe302' } }),
        ...(body.model === undefined ? {} : { model: body.model }), status: { state: 'stopped', since: Date.now() }
      };
      state.agents.push(agent);
      emit({ type: 'agent.changed', agent });
      const { note } = state;
      state.note = undefined;
      return { agent, ...(note ? { note } : {}) };
    },
    'POST /api/agents/start': body => {
      const agent = agentOf(body), id = `terminal-${agent.name}`;
      if (!state.projects.find(project => project.path === agent.project)?.trusted) refuse(409, 'This project is not trusted.');
      if (agent.terminal) refuse(409, `${agent.name} runs already.`);
      // Its worktree is new, or its set-up did not pass: the commands of the project go first.
      if (agent.worktree && !body.anyway && agent.setup?.state !== 'passed' && commandsOf(agent).setup.length) return { agent: begin(agent, 'setup', { due: true }) };
      terminals.push(terminal(id, agent.name));
      const out = state.accounts.find(account => account.id === agent.account)?.signedIn === false;
      return { agent: changeAgent(agent.id, { terminal: id, status: { state: out ? 'unknown' : 'idle', since: Date.now() }, setup: agent.setup && { ...agent.setup, due: undefined }, ...(out ? { signedOut: true } : {}) }) };
    },
    'POST /api/agents/stop': body => {
      if (['waiting', 'running'].includes(agentOf(body).setup?.state)) return { agent: endRun(body.agent, 'setup', 'stopped') };
      const agent = agentOf(body), index = terminals.findIndex(item => item.id === agent.terminal);
      if (index >= 0) emit({ type: 'terminal.closed', terminal: terminals.splice(index, 1)[0].id, exit: {} });
      return { agent: changeAgent(agent.id, { terminal: undefined, toolsLost: undefined, hold: undefined, status: { state: 'stopped', since: Date.now() } }) };
    },
    'POST /api/agents/change': body => ({ agent: changeAgent(agentOf(body).id, { ...(body.name === undefined ? {} : { name: body.name }), ...(body.leader === undefined ? {} : { leader: body.leader }), ...(body.model === undefined ? {} : { model: body.model ?? undefined }) }) }),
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

  // The changes of an agent and the merge. `changes[agent].conflict`: the files a merge stops at.
  const changesOf = body => {
    const agent = agentOf(body);
    if (!agent.worktree) refuse(409, `${agent.name} works in the folder of the project.`);
    return { agent, own: state.changes[agent.id] ??= { into: 'main', branch: agent.worktree.branch, tip: '0'.repeat(40), files: [] } };
  };
  Object.assign(routes, {
    'POST /api/agents/changes': body => {
      const { agent, own } = changesOf(body), { files, into, branch, tip, uncommitted } = own, all = own.total ?? files.length;
      const noMerge = !['idle', 'stopped'].includes(agent.status.state) ? { why: 'works', text: `${agent.name} works now. A merge is possible when it is idle or stopped.` }
        : uncommitted ? { why: 'commit', text: `There is work of ${agent.name} that is not committed yet, and a merge takes only what is.` }
          : files.length ? own.noMerge : { why: 'nothing', text: 'There is nothing to merge.' };
      const { checks: run } = agent, commands = commandsOf(agent).checks, old = run && !['waiting', 'running'].includes(run.state) ? (run.tip === tip ? own.checks?.spoiled : 'This is the result of an older commit.') : undefined;
      return {
        changes: {
          branch, into, tip, files: files.map(({ text: _text, cut: _cut, ...file }) => file), ...(uncommitted ? { uncommitted } : {}), ...(noMerge ? { noMerge } : {}), ...(own.behind ? { behind: own.behind } : {}),
          checks: !commands.length && !own.problem ? { commands, ...(['waiting', 'running'].includes(run?.state) ? { run } : {}) } : { commands, ...(own.problem ? { problem: own.problem } : {}), ...(run ? { run } : {}), ...(old ? { old } : {}), ...(run?.state === 'passed' && !old ? { passed: true } : {}), ...(own.noRun ? { noRun: own.noRun } : {}) },
          total: { files: all, added: files.reduce((sum, file) => sum + (file.added ?? 0), 0), removed: files.reduce((sum, file) => sum + (file.removed ?? 0), 0) }
        }
      };
    },
    'POST /api/agents/changes/file': body => {
      const file = changesOf(body).own.files.find(item => item.path === body.path && item.from === body.from) ?? refuse(404, 'This file has no changes any more.');
      return { file: { path: file.path, text: file.text, ...(file.cut ? { cut: true } : {}), ...(file.binary ? { binary: true } : {}) } };
    },
    'POST /api/agents/merge': body => {
      const { agent, own } = changesOf(body);
      if (body.tip !== own.tip) refuse(409, 'The agent has a newer commit than the one you looked at. Look at the changes again.');
      if (commandsOf(agent).checks.length && !body.anyway && !(agent.checks?.state === 'passed' && agent.checks.tip === own.tip)) refuse(409, 'The checks did not pass for this commit. Look at the changes again.');
      if (own.conflict) return { conflict: { files: own.conflict, branch: own.branch, into: own.into } };
      own.files = [];
      return { merged: { commit: '3'.repeat(40), into: own.into } };
    }
  });

  const server = createServer(async (request, response) => {
    const [path, query] = request.url.split('?'), route = `${request.method} ${path}`;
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
    try {
      const answer = await routes[route](body, new URLSearchParams(query)), holding = held.get(path);
      held.delete(path);
      if (await holding === 'lost') response.destroy(); else json(response, 200, answer);
    } catch (error) { json(response, error.status ?? 500, { error: error.message }); }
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
    /** The port in the tickets of the terminals, when it is not this one. */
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
    /** The shared memory, its time, and the folder of the accounts below it. */
    memory, clock, memoryFolder,
    /** An agent proposes a memory; the id of the proposal. */
    async remember(name, input) {
      const answer = await memory.remember(state.agents.find(agent => agent.name === name), input);
      if (!answer.proposed) throw new Error(JSON.stringify(answer));
      return answer.id.slice('proposal:'.length);
    },
    port, url: `http://127.0.0.1:${port}/#code=stand-in`, state, terminals, calls, typed, emit, changeAgent, changeTask, endRun, outputs,
    /** The next request to `path` is refused with this. */
    refuse: (path, status, error) => failures.set(path, { status, error }),
    /** The next request to `path` is done and told, but not answered before the function this gives is called; with 'lost' it never is. */
    hold(path) { let answer; held.set(path, new Promise(done => { answer = done; })); return answer; },
    /** What the next removal of an agent answers as the worktree that stays. */
    keep: worktree => { kept = worktree; },
    /** The program of a terminal ended by itself, as that of a sign-in does. */
    endTerminal: id => { terminals.splice(terminals.findIndex(item => item.id === id), 1); emit({ type: 'terminal.closed', terminal: id, exit: { reason: 'process', code: 0 } }); },
    /** Ends the sockets of the pages, as a daemon that stops does. */
    drop: () => { for (const page of pages) page.terminate(); },
    connected: () => pages.size,
    async stop() {
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      await new Promise(done => server.close(done));
      await memory.dispose();
      removeFolder(memoryFolder);
    }
  };
}

module.exports = { sample, sampleChanges, startStandIn };
