// Stands in for Claude Code in the test of all parts together (test/daemon-agents-wired.test.cjs). It does what the parts rely on, as it was
// measured with Claude Code 2.1.358: it runs the hooks of the file of `--settings` with the inputs of the recorded runs, takes a bracketed
// paste and an Enter as a prompt, keeps a conversation that `--resume` goes on with, and has a permission dialog in which Enter means yes.
// What it does with a prompt is in the prompt: ASK opens a dialog first, SLOW works for a second, LEAD gives a task to every other agent of the
// project and closes them when they are done, FAIL ends the turn with an error, QUIET ends it without a report, QUICK takes no time. Any other
// task is reported as done.
// REMEMBER <json> proposes a memory and RECALL <words> looks for one; what the start hook tells goes to the log as `told`.
// `auth status` says that the account is signed in, unless its folder has a file `signed-out`.
// Each key it gets goes to the file of FAKE_CLAUDE_LOG with what it was doing at that moment.
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { appendFileSync, existsSync, mkdirSync, readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');

/** The folder of the sign-in. The daemon leaves the variable out for `~/.claude`, which is where Claude Code looks without it. */
const home = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');

if (process.argv[2] === 'auth' && process.argv[3] === 'status') {
  const loggedIn = !existsSync(join(home, 'signed-out'));
  process.stdout.write(`${JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none' }, null, 2)}\n`);
  process.exit(loggedIn ? 0 : 1);
}

const argument = name => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
const settings = JSON.parse(readFileSync(argument('--settings'), 'utf8'));
const tools = argument('--mcp-config') && JSON.parse(readFileSync(argument('--mcp-config'), 'utf8')).mcpServers['xdev-agents'];
const session = argument('--resume') ?? argument('--session-id');
const out = text => process.stdout.write(`${text}\r\n`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let state = 'starting', field = '', pasting = false, answer, promptId;
const log = entry => process.env.FAKE_CLAUDE_LOG && appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ session, state, ...entry })}\n`);

function hook(event, more = {}) {
  const input = JSON.stringify({ session_id: session, transcript_path: '/home/user/file', cwd: process.cwd(), prompt_id: promptId, hook_event_name: event, ...more });
  const matches = matcher => !matcher || new RegExp(`^(?:${matcher})$`).test(more.notification_type ?? '');
  return Promise.all((settings.hooks?.[event] ?? []).filter(group => matches(group.matcher)).flatMap(group => group.hooks).map(({ command, shell, async: background }) => new Promise(resolve => {
    const child = shell === 'powershell' ? spawn('powershell.exe', ['-NoProfile', '-Command', command]) : spawn(command, { shell: process.platform === 'win32' ? 'bash' : '/bin/sh' });
    let said = '';
    child.stdout.setEncoding('utf8').on('data', text => { said += text; });
    child.once('close', () => {
      const context = !background && said ? JSON.parse(said).hookSpecificOutput?.additionalContext : undefined;
      if (context) log({ told: context, source: more.source, ownMemory: settings.autoMemoryEnabled });
      resolve();
    });
    child.once('error', resolve);
    child.stdin.end(input);
    if (background) resolve();
  })));
}

async function call(name, args = {}) {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'fake-claude', version: '1' });
  // The daemon may be stopped: the agent then goes on without the tool.
  try { await fetch(tools.url); } catch { log({ tool: name, isError: true, text: 'unreachable' }); return undefined; }
  await client.connect(new StreamableHTTPClientTransport(new URL(tools.url), { requestInit: { headers: tools.headers } }));
  try {
    const { content, isError } = await client.callTool({ name, arguments: args });
    log({ tool: name, isError, text: content[0].text });
    return isError ? undefined : JSON.parse(content[0].text);
  } finally {
    await client.close();
  }
}

async function lead() {
  const { agents } = await call('xdev_agents_list');
  const mine = [];
  for (const { name, you } of agents) if (!you) mine.push((await call('xdev_task_add', { title: `Part of ${name}`, text: 'Write your part.', agent: name })).task.id);
  for (let open = mine; open.length; await sleep(50)) {
    const { tasks } = await call('xdev_tasks_list');
    for (const task of tasks) if (open.includes(task.id) && task.state === 'check' && task.report?.kind === 'done') await call('xdev_task_close', { task: task.id });
    open = tasks.filter(task => open.includes(task.id)).map(task => task.id);
  }
}

async function turn(prompt) {
  state = 'working';
  promptId = randomUUID();
  // The file of the conversation, by which a start knows that it can be resumed.
  const conversation = join(home, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(conversation, { recursive: true });
  appendFileSync(join(conversation, `${session}.jsonl`), `${JSON.stringify({ type: 'user', sessionId: session, message: { content: prompt } })}\n`);
  await hook('UserPromptSubmit', { prompt });
  log({ prompt });
  out(`> ${prompt.split('\n')[0]}`);
  // A model needs its time before it asks or ends. Without it the hooks of the prompt and of what follows start in the same moment, and on a
  // busy computer in either order.
  if (!/\bQUICK\b/.test(prompt)) await sleep(300);
  if (/\bASK\b/.test(prompt)) {
    state = 'dialog';
    out('Allow "npm install"? 1 or Enter: yes, Escape: no');
    const tool = { tool_name: 'Bash', tool_input: { command: 'npm install' } };
    await hook('PermissionRequest', tool);
    const yes = await new Promise(resolve => { answer = resolve; });
    state = 'working';
    log({ answered: yes });
    if (!yes) { state = 'idle'; await hook('Interrupt', { reason: 'permission_denied' }); return; }
    await hook('PostToolUse', tool);
  }
  if (/\bSLOW\b/.test(prompt)) await sleep(1_000);
  if (/\bFAIL\b/.test(prompt)) { state = 'idle'; await hook('StopFailure', { error: 'authentication_failed', last_assistant_message: 'Please run /login' }); return; }
  if (/\bLEAD\b/.test(prompt)) await lead();
  const [, fact] = /\bREMEMBER (\{.*\})/.exec(prompt) ?? [], [, words] = /\bRECALL (.+)/.exec(prompt) ?? [];
  if (fact) await call('xdev_remember', JSON.parse(fact));
  if (words) for (const { id } of (await call('xdev_search', { words }))?.found ?? []) await call('xdev_read', { id });
  if (tools && /^Task: /.test(prompt) && !/\bQUIET\b/.test(prompt)) await call('xdev_task_report', { kind: 'done', text: 'It is done.' });
  state = 'idle';
  out('ready');
  await hook('Stop', { last_assistant_message: `Finished: ${prompt.split('\n')[0]}`, background_tasks: [] });
}

function key(text) {
  log({ key: text });
  if (state === 'dialog') {
    if (text === '\r' || text === '1') answer(true);
    if (text === '\x1b') answer(false);
  } else if (text === '\r') {
    const prompt = field;
    field = '';
    if (prompt.trim() && state === 'idle') void turn(prompt);
  } else if (text === '\x03') {
    void hook('SessionEnd', { reason: 'prompt_input_exit' }).then(() => process.exit(0));
  } else {
    field += text;
  }
}

process.stdin.setRawMode?.(true);
let pending = '';
process.stdin.on('data', chunk => {
  pending += chunk.toString('utf8');
  while (pending) {
    const mark = pasting ? '\x1b[201~' : '\x1b[200~', at = pending.indexOf(mark);
    if (pasting) {
      if (at < 0) return;
      log({ paste: pending.slice(0, at) });
      field += pending.slice(0, at).replaceAll('\r', '\n');
      pending = pending.slice(at + mark.length);
      pasting = false;
    } else if (at === 0) {
      pending = pending.slice(mark.length);
      pasting = true;
    } else {
      const character = String.fromCodePoint(pending.codePointAt(0));
      pending = pending.slice(character.length);
      key(character);
    }
  }
});
process.stdout.write('\x1b[?2004h');
out(`fake claude ${argument('--resume') ? 'resumes' : 'begins'} ${session ?? randomUUID()}`);
state = 'idle';
void hook('SessionStart', { source: argument('--resume') ? 'resume' : 'startup' }).then(() => out('ready'));
