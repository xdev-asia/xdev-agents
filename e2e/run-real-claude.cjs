// The shared memory and the model of an agent with the real Claude Code, which has to be installed: the real daemon starts it with its own settings, hooks and tools, and
// only the API of the model is a stand-in on this computer. So it needs no account, costs nothing, and nothing leaves the computer. It shows
// what the tests with fake-claude.cjs cannot: that Claude Code reads the text of the hook, takes the setting for its own memory, calls the tools, and asks
// for the model that an agent has, also when its conversation goes on.
//   node e2e/run-real-claude.cjs
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const claude = execFileSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).trim();
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-real-claude-'))), home = join(root, 'home');
mkdirSync(home);
process.env.HOME = home;

const { until } = require('./browser.cjs');
const { startDaemon } = require('../dist/daemon/main.js');
const { findPtyHost, processAlive } = require('../dist/daemon/pty-client.js');
const { toolsServer } = require('../dist/daemon/agent-tools.js');

/** Answers each request with the next tool of `steps`, or with a word; keeps what it was asked. */
async function standIn() {
  const api = { asked: [], steps: [], unknown: '' };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.method !== 'POST' || !/\/messages(\?|$)/.test(request.url)) { response.writeHead(404).end('{}'); return; }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    api.asked.push(body);
    if (body.model === api.unknown) {
      response.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: `model: ${body.model}` } }));
      return;
    }
    const tool = body.tools?.length ? api.steps.shift() : undefined, id = String(api.asked.length);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const say = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    say('message_start', { message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    say('content_block_start', { index: 0, content_block: tool ? { type: 'tool_use', id: `toolu_${id}`, name: tool.name, input: {} } : { type: 'text', text: '' } });
    say('content_block_delta', { index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } : { type: 'text_delta', text: 'ok' } });
    say('content_block_stop', { index: 0 });
    say('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
    say('message_stop', {});
    response.end();
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return Object.assign(api, { port: server.address().port, stop: () => { server.closeAllConnections(); server.close(); } });
}

async function main() {
  const data = join(root, 'data'), project = join(root, 'shop'), cli = join(root, 'claude'), api = await standIn();
  for (const folder of [data, project]) mkdirSync(folder);
  const git = (...args) => execFileSync('git', ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('commit', '-qm', 'first', '--allow-empty');
  // One turn and then the end, instead of a screen: `--print` with what the daemon adds.
  writeFileSync(cli, `#!/bin/sh\nexport ANTHROPIC_BASE_URL=http://127.0.0.1:${api.port} ANTHROPIC_API_KEY=local-stand-in CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1\n# The daemon asks whether an account is signed in.\n[ "$1" = auth ] && exec "${claude}" "$@"\nexec "${claude}" -p hello "$@"\n`);
  chmodSync(cli, 0o755);
  const daemon = await startDaemon({ data, port: 0, log: () => {} });
  try {
    daemon.settings.set('claudeExecutable', cli);
    await daemon.projects.add({ path: project });
    await daemon.projects.trust({ path: project, trusted: true });
    const ids = {};
    for (const name of ['Work', 'Home', 'Third']) {
      ids[name] = (await daemon.accounts.add({ provider: 'claude', name })).id;
      writeFileSync(join((await daemon.accounts.find(ids[name])).configDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: { [project]: { hasTrustDialogAccepted: true } } }));
      writeFileSync(join((await daemon.accounts.find(ids[name])).configDir, 'settings.json'), JSON.stringify({ model: 'sonnet' }));
    }
    const { memory, agents } = daemon.parts;
    memory.settings({ project, on: true, accounts: [ids.Work, ids.Home] });

    /** Starts an agent for one turn with these tools; what Claude Code sent, and what the tools answered. */
    async function turn(name, account, steps = []) {
      const { agent } = await agents.add({ name, account: ids[account], project, worktree: false }), from = api.asked.length;
      api.steps = [...steps];
      await agents.start({ agent: agent.id });
      await until(async () => (await agents.list()).agents.find(({ id }) => id === agent.id).status.state === 'stopped' && api.asked.length > from, `the end of ${name}`, 40_000);
      const asked = api.asked.slice(from), last = asked.filter(({ tools }) => tools?.length).at(-1);
      return {
        text: JSON.stringify(asked), tools: (last?.tools ?? []).map(tool => tool.name),
        answers: (last?.messages ?? []).flatMap(({ content }) => (Array.isArray(content) ? content : [])).filter(({ type }) => type === 'tool_result').map(({ content }) => (typeof content === 'string' ? content : content.map(({ text }) => text).join('')))
      };
    }
    const own = /persistent file-based memory/, prefix = `mcp__${toolsServer}__`;
    const description = 'The tests need Redis on port 6380';

    const third = await turn('third', 'Third');
    assert.match(third.text, own, 'an agent that takes no part keeps the own memory of Claude Code');
    assert.deepEqual(third.tools.filter(name => /xdev_(search|read|remember)$/.test(name)), [], 'and has none of the tools');

    const web = await turn('web', 'Work', [{ name: `${prefix}xdev_remember`, input: { name: 'tests-need-redis', description, text: 'Port 6379 is taken.', type: 'project' } }]);
    assert.doesNotMatch(web.text, own, 'the own memory of Claude Code is off');
    const { proposals } = memory.project(project);
    assert.deepEqual(proposals.map(one => [one.description, one.by.agent, one.by.account]), [[description, 'web', 'Work']], `the proposal; the tool said: ${web.answers}`);
    assert.doesNotMatch((await turn('early', 'Home')).text, /Redis on port 6380/, 'nobody gets it before the person accepted it');
    await memory.judge({ project, items: [{ proposal: proposals[0].id, accept: true }] });

    const api2 = await turn('api', 'Home', [{ name: `${prefix}xdev_search`, input: { words: 'redis' } }, { name: `${prefix}xdev_read`, input: { id: 'memory:tests-need-redis' } }]);
    assert.match(api2.text, /Redis on port 6380/, 'the agent of the other account starts with it');
    assert.equal(api2.answers.length, 2);
    assert.match(api2.answers[0], /memory:tests-need-redis/);
    assert.match(api2.answers[1], /Port 6379 is taken\./);

    // The model, with the screen of Claude Code and messages of the app: that of the account, one of its own, another in the same conversation,
    // and one that does not exist.
    const screen = join(root, 'claude-screen'), state = join((await daemon.accounts.find(ids.Third)).configDir, '.claude.json');
    writeFileSync(screen, readFileSync(cli, 'utf8').replace(' -p hello', ''));
    chmodSync(screen, 0o755);
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), customApiKeyResponses: { approved: ['local-stand-in'], rejected: [] } }));
    daemon.settings.set('claudeExecutable', screen);
    const { agent: fast } = await agents.add({ name: 'fast', account: ids.Third, project, worktree: false });
    const shown = async () => (await agents.list()).agents.find(({ id }) => id === fast.id);
    /** A start with this model and one task; the model it was asked for, and how many messages of the conversation came along. */
    const asks = async (words, model) => {
      if (model !== undefined) await agents.change({ agent: fast.id, model });
      await agents.start({ agent: fast.id });
      await until(async () => (await shown()).status.state === 'idle', `the start for ${words}`, 20_000);
      daemon.parts.tasks.add({ project, title: words, text: words, agent: fast.id }, { kind: 'person' });
      const asked = await until(() => api.asked.find(({ tools, messages }) => tools?.length && JSON.stringify(messages).includes(words)), `the turn of ${words}`, 20_000);
      const used = await until(async () => { const { modelUsed, status } = await shown(); return status.state === 'idle' && modelUsed; }, `the model on the page after ${words}`, 20_000);
      const { status } = await shown();
      await agents.stop({ agent: fast.id });
      await until(async () => (await shown()).status.state === 'stopped', `the end after ${words}`, 20_000);
      return { model: asked.model, used, messages: asked.messages.length, status };
    };
    const first = await asks('the first task');
    assert.match(first.model, /^claude-sonnet-/, 'the model of the account');
    const small = await asks('the second task', 'haiku');
    assert.match(small.model, /^claude-haiku-/);
    assert.ok(small.messages > first.messages, 'the conversation goes on');
    const big = await asks('the third task', 'claude-opus-5-6');
    assert.equal(big.model, 'claude-opus-5-6');
    for (const { model, used } of [first, small, big]) assert.equal(used, model, 'the page says the model of the last turn');
    api.unknown = 'claude-no-such-model';
    const wrong = await asks('the last task', api.unknown);
    assert.match(JSON.stringify(wrong.status), /issue with the selected model/, 'the page says why there is no answer');
    console.log(`The shared memory and the model of an agent work with ${execFileSync(claude, ['--version'], { encoding: 'utf8' }).trim()}: ${api.asked.length} requests, all to this computer.`);
  } finally {
    const host = findPtyHost(data);
    await daemon.stop();
    if (host) { try { process.kill(host.pid); } catch { /* gone */ } await until(() => !processAlive(host.pid), 'the end of the terminal host'); }
    api.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
