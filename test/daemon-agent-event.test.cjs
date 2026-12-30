// media/agent-event.cjs, the program the hooks of an agent run: one line for each event, and never a word or an error to Claude Code.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe, beforeEach, afterEach } = require('node:test');
const { promptHash } = require('../dist/daemon/agent-prompt.js');
const { program, recorded, runHook } = require('./agent-hook-lines.cjs');
const removeFolder = require('./remove-folder.cjs');

const session = '00000000-0000-4000-8000-000000000001';
const input = (event, more = {}) => ({ session_id: session, cwd: '/work/shop', hook_event_name: event, ...more });

describe('the program of the hooks', () => {
  let folder, file;
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'xdev-agent-event-')); file = join(folder, 'agent one.jsonl'); });
  afterEach(() => removeFolder(folder));
  const lines = (path = file) => readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const quiet = result => assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
  const write = (event, more) => { quiet(runHook(input(event, more), file)); return lines().at(-1); };

  test('writes a line that ends with a new line, in a file only its owner can read', () => {
    const before = Date.now();
    quiet(runHook(input('SessionStart', { source: 'startup' }), file));
    const text = readFileSync(file, 'utf8');
    assert.match(text, /^[^\n]+\n$/);
    const { at, ...line } = JSON.parse(text);
    assert.ok(at >= before - 1_000 && at <= Date.now(), 'the time the event came');
    assert.deepEqual(line, { event: 'SessionStart', type: 'startup', session });
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  test('says and does nothing without a file, with a relative one, with a folder that is gone and with input that is no event', () => {
    quiet(runHook(input('Stop'), undefined, { XDEV_AGENTS_EVENT_FILE: '' }));
    quiet(runHook(input('Stop'), 'agent.jsonl'));
    quiet(runHook(input('Stop'), join(folder, 'gone', 'agent.jsonl')));
    for (const text of ['', '{ no json', 'null', '[]', '"Stop"', '{}', JSON.stringify({ hook_event_name: 'two\nlines' }), JSON.stringify({ hook_event_name: 5 })]) {
      quiet(runHook(text, file));
    }
    assert.equal(existsSync(file), false);
  });

  test('the type of an event is that of its own field, and the text of an error is not taken for one', () => {
    assert.equal(write('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' }).type, 'permission_prompt');
    assert.equal(lines()[0].detail, 'Claude needs your permission');
    assert.equal(write('SessionEnd', { reason: 'clear' }).type, 'clear');
    assert.equal(write('Interrupt', { source: 'user', reason: 'permission_denied', via: 'terminal' }).type, 'permission_denied');
    const failure = write('StopFailure', { error: 'rate_limit', error_details: '429', last_assistant_message: 'API Error: Rate limit reached' });
    assert.deepEqual([failure.type, failure.last, 'model' in failure], ['rate_limit', 'API Error: Rate limit reached', false]);
    assert.equal(write('StopFailure', { error: 'model_not_found', model: 'no-such-model' }).model, 'no-such-model');
    assert.equal(write('Stop', { model: 'claude-opus-5-6' }).model, 'claude-opus-5-6');
    assert.equal('model' in write('SessionStart', { source: 'startup', model: 'claude-opus-5-6' }), false, 'only the end of a turn says which one it had');
    const failed = write('PostToolUseFailure', { tool_name: 'Bash', tool_input: { command: 'npm install' }, error: 'Exit code 1\nsecret output' });
    assert.deepEqual([failed.type, failed.tool, JSON.stringify(failed).includes('secret')], [undefined, 'Bash', false]);
  });

  test('what a permission is about, on one line of at most 200 characters', () => {
    const ask = (tool_name, tool_input) => write('PermissionRequest', { tool_name, tool_input }).detail;
    assert.equal(ask('Bash', { command: 'npm install' }), 'Allow "npm install"?');
    assert.equal(ask('Bash', { command: 'cat <<A\n\u001b[2J\u202Ehi\tthere\r\nA' }), 'Allow "cat <<A [2Jhi there A"?');
    assert.equal(ask('Write', { file_path: '/work/shop/src/a.txt', content: 'secret' }), `Allow Write "${join('src', 'a.txt')}"?`);
    assert.equal(ask('Write', { file_path: '/etc/hosts', content: '' }), 'Allow Write "/etc/hosts"?');
    assert.equal(ask('WebFetch', { url: 'https://example.com/' }), 'Allow WebFetch "https://example.com/"?');
    assert.equal(ask('mcp__shop__order', { count: 2 }), 'Allow mcp__shop__order?');
    assert.equal(ask('AskUserQuestion', { questions: [{ question: 'Red or blue?' }, { question: 'Big?' }] }), 'Red or blue?');
    assert.equal(ask('ExitPlanMode', { plan: 'x' }), 'Approve the plan?');
    assert.equal(ask('Bash', 'no object'), 'Allow Bash?');
    const long = ask('Bash', { command: `echo ${'😀'.repeat(300)}` });
    assert.ok(long.length <= 200 && /^Allow "echo 😀+…"\?$/u.test(long), long);
  });

  test('the prompt and the last message are cut, and the hash is that of the whole prompt', () => {
    const prompt = `${'đ'.repeat(199)}😀${'x'.repeat(100_000)}`;
    const line = write('UserPromptSubmit', { prompt });
    assert.equal(line.prompt, 'đ'.repeat(199), 'no half of a character');
    assert.equal(line.hash, promptHash(prompt));
    assert.equal(write('Stop', { last_assistant_message: 'x'.repeat(9_000) }).last.length, 8_000);
  });

  test('a Stop names what still runs in the background, and an event of a subagent its agent', () => {
    const line = write('Stop', { background_tasks: [{ id: 'a1', type: 'subagent' }, { id: 'b1', type: 'shell', command: 'npm run dev' }, null, { id: 5, type: 'x' }] });
    assert.deepEqual(line.background, ['subagent:a1', 'shell:b1']);
    assert.deepEqual(write('Stop', { background_tasks: [] }).background, []);
    assert.equal('background' in write('Stop'), false, 'an older Claude Code does not say');
    assert.equal(write('PostToolUse', { agent_id: 'a1', tool_name: 'Bash', tool_input: { command: 'ls' } }).agent, 'a1');
  });

  test('the hash in the file is the one of promptHash for every recorded prompt and for the texts a person sends', () => {
    const prompts = ['answers-and-dialogs', 'background-agent'].flatMap(recorded).map(({ input: { prompt } }) => prompt).filter(Boolean);
    assert.equal(prompts.length, 6);
    const texts = [...prompts, '\n\n', ' x ', '\ta\tb', 'a\r\nb', '<pasted_content id="1">\n</pasted_content id="1">', '<pasted_content id="1">\n\n</pasted_content id="1">', '\ud800 half'];
    for (const prompt of texts) assert.equal(write('UserPromptSubmit', { prompt }).hash, promptHash(prompt), JSON.stringify(prompt.slice(0, 80)));
  });

  test('half a line that a killed hook left does not spoil the next one', () => {
    writeFileSync(file, '{"at":1,"event":"SessionStart"}\n{"at":2,"ev');
    quiet(runHook(input('Stop'), file));
    const text = readFileSync(file, 'utf8').split('\n');
    assert.equal(text[1], '{"at":2,"ev');
    assert.equal(JSON.parse(text[2]).event, 'Stop');
  });

  test('thirty hooks at once write thirty whole lines, also while the file is cut', async () => {
    const filler = `${JSON.stringify({ at: 1, event: 'PostToolUse', last: 'x'.repeat(1_000) })}\n`;
    writeFileSync(file, filler.repeat(Math.floor(480 * 1024 / filler.length)));
    const kept = lines().length;
    await Promise.all(Array.from({ length: 30 }, (_, index) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [program], { env: { ...process.env, XDEV_AGENTS_EVENT_FILE: file }, stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', reject).on('exit', resolve);
      child.stdin.end(JSON.stringify(input('Stop', { last_assistant_message: `${index} ${'y'.repeat(5_000)}` })));
    })));
    // Hooks that all had the file open before it was put aside leave no new one: their lines are in the old one.
    const all = [...lines(`${file}.old`), ...(existsSync(file) ? lines() : [])];
    assert.equal(all.length, kept + 30, 'nothing is lost and no line is broken');
    assert.equal(new Set(all.slice(kept).map(({ last }) => last.split(' ')[0])).size, 30);
    assert.ok(statSync(file, { throwIfNoEntry: false }) === undefined || statSync(file).size < 200_000, 'the file began again');
    assert.ok(statSync(`${file}.old`).size < 1024 * 1024);
    assert.equal(existsSync(`${file}.lock`), false);
  });

  test('a lock that a killed hook left does not keep the file from being cut for ever', () => {
    writeFileSync(file, `${'x'.repeat(1023)}\n`.repeat(500));
    writeFileSync(`${file}.lock`, '');
    quiet(runHook(input('Stop'), file));
    assert.equal(existsSync(`${file}.old`), false, 'another hook may be at it');
    const old = Date.now() / 1000 - 60;
    utimesSync(`${file}.lock`, old, old);
    quiet(runHook(input('Stop'), file));
    quiet(runHook(input('Stop'), file));
    assert.equal(existsSync(`${file}.old`), true);
  });
});
