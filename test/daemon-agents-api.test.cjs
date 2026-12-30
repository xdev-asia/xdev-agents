// The routes of the agents and their tasks over HTTP, with stand-ins behind them: who may call them, what reaches the parts, and how
// their refusals come out. What the parts do is tested in their own files.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { after, before, describe, test } = require('node:test');
const { createDaemonServer } = require('../dist/daemon/http.js');
const { Sessions } = require('../dist/daemon/auth.js');
const { AgentsError } = require('../dist/daemon/agent-types.js');
const { AccountsError } = require('../dist/daemon/accounts.js');

const calls = [];
const note = name => (...args) => { calls.push([name, ...args]); return { called: name }; };
const agents = {
  list: async () => ({ agents: [{ id: 'a1', name: 'backend' }] }), find: id => (id === 'a1' ? { id } : undefined),
  add: note('add'), stop: note('stop'), change: note('change'), remove: note('remove'),
  setUp: note('setUp'), output: note('output'),
  start: async () => { throw new AccountsError(409, 'Claude Code was not found.'); }
};
const tasks = {
  list: () => ({ tasks: [] }), add: note('task.add'), assign: note('task.assign'), reply: note('task.reply'),
  close: () => { throw new AgentsError(404, 'No such task.'); }
};
const changes = { changes: note('changes'), file: note('file'), check: note('check'), stopChecks: note('stopChecks'), merge: () => { throw new AgentsError(500, 'The merge stopped halfway.'); } };

describe('the agents API', () => {
  let folder, daemon, port, secret, lines;
  before(async () => {
    folder = mkdtempSync(join(tmpdir(), 'xdev-agents-api-'));
    lines = [];
    const log = line => lines.push(line), sessions = new Sessions(join(folder, 'sessions.json'), { log });
    daemon = createDaemonServer({ port: 0, key: randomBytes(32), version: '1.0.0', sessions, log, stop() {}, agents, tasks, changes, sender: { sendNow: note('sendNow') } });
    port = await daemon.listen(0);
    secret = sessions.create().secret;
  });
  after(async () => { await daemon.close(); rmSync(folder, { recursive: true, force: true }); });

  async function call(path, body, headers = {}) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? 'GET' : 'POST', ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: { Origin: `http://127.0.0.1:${port}`, Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json', ...headers }
    });
    return { status: response.status, json: await response.json().catch(() => undefined) };
  }

  test('the lists and the actions reach the parts with the body as it came; what the page asks of a task is asked by the person', async () => {
    calls.length = 0;
    assert.deepEqual((await call('/api/agents')).json, { agents: [{ id: 'a1', name: 'backend' }] });
    assert.deepEqual((await call('/api/tasks')).json, { tasks: [] });
    for (const name of ['add', 'stop', 'change', 'remove']) assert.deepEqual(await call(`/api/agents/${name}`, { agent: 'a1', x: 1 }), { status: 200, json: { called: name } });
    // A body cannot say who asks.
    const claim = { task: 't1', by: { kind: 'agent', id: 'a1', name: 'x' } };
    for (const name of ['add', 'assign', 'reply']) assert.equal((await call(`/api/tasks/${name}`, claim)).status, 200);
    assert.deepEqual(calls.slice(0, 4).map(([name, body]) => [name, body]), ['add', 'stop', 'change', 'remove'].map(name => [name, { agent: 'a1', x: 1 }]));
    assert.deepEqual(calls.slice(4).map(([name, body, by]) => [name, body, by]), ['add', 'assign', 'reply'].map(name => [`task.${name}`, claim, { kind: 'person' }]));
  });

  test('Send now is for an agent that exists, and answers with it', async () => {
    calls.length = 0;
    assert.deepEqual((await call('/api/agents/send-now', { agent: 'a1' })).json, { agent: { id: 'a1', name: 'backend' } });
    assert.deepEqual(calls, [['sendNow', 'a1']]);
    for (const agent of ['a2', undefined, 5]) assert.equal((await call('/api/agents/send-now', { agent })).status, 404);
    assert.equal(calls.length, 1);
  });

  test('the changes of an agent and the merge have a route each', async () => {
    calls.length = 0;
    const file = { agent: 'a1', path: 'src/a.js' };
    assert.deepEqual((await call('/api/agents/changes', { agent: 'a1' })).json, { called: 'changes' });
    assert.deepEqual((await call('/api/agents/changes/file', file)).json, { called: 'file' });
    assert.deepEqual(calls, [['changes', { agent: 'a1' }], ['file', file]]);
    assert.deepEqual(await call('/api/agents/merge', { agent: 'a1', tip: 'x' }), { status: 500, json: { error: 'The merge stopped halfway.' } });
  });

  test('the set-up, the checks and what they wrote have a route each', async () => {
    calls.length = 0;
    for (const [path, name] of [['setup', 'setUp'], ['output', 'output'], ['checks', 'check'], ['checks/stop', 'stopChecks']]) {
      assert.deepEqual(await call(`/api/agents/${path}`, { agent: 'a1', kind: 'setup' }), { status: 200, json: { called: name } });
      assert.equal((await call(`/api/agents/${path}`, { agent: 'a1' }, { Authorization: 'Bearer wrong' })).status, 401, path);
      assert.equal((await call(`/api/agents/${path}`, { agent: 'a1' }, { Origin: 'http://evil.example' })).status, 403, path);
    }
    assert.deepEqual(calls.map(([name, body]) => [name, body.agent]), ['setUp', 'output', 'check', 'stopChecks'].map(name => [name, 'a1']));
  });

  test('a refusal keeps its status and sentence, also one of a part that the agents use', async () => {
    assert.deepEqual(await call('/api/agents/start', { agent: 'a1' }), { status: 409, json: { error: 'Claude Code was not found.' } });
    assert.deepEqual(await call('/api/tasks/close', { task: 't9' }), { status: 404, json: { error: 'No such task.' } });
  });

  test('a text of 8,000 characters fits in whatever way JSON writes it, and a body over 64 KB does not', async () => {
    assert.equal((await call('/api/tasks/reply', { task: 't1', text: '\u0001'.repeat(8_000) })).status, 200);
    assert.equal((await call('/api/tasks/reply', { task: 't1', text: 'x'.repeat(70_000) })).status, 413);
  });

  test('nothing is done without the secret or for another origin', async () => {
    calls.length = 0;
    for (const [path, body] of [['/api/agents'], ['/api/agents/remove', { agent: 'a1' }], ['/api/agents/merge', { agent: 'a1' }], ['/api/tasks/add', {}]]) {
      assert.equal((await call(path, body, { Authorization: 'Bearer wrong' })).status, 401, path);
      assert.equal((await call(path, body, { Origin: 'http://evil.example' })).status, 403, path);
    }
    assert.deepEqual(calls, []);
  });
});
