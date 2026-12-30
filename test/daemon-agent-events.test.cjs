// The files of the hooks (src/daemon/agent-events.ts): read once, in order, whatever becomes of them.
const assert = require('node:assert/strict');
const { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test, describe, beforeEach, afterEach } = require('node:test');
const { AgentEventFiles } = require('../dist/daemon/agent-events.js');
const { recordedLines, runHook } = require('./agent-hook-lines.cjs');

const agent = 'c0ffee00-0000-4000-8000-000000000001';

describe('the event files', () => {
  let data, files, now, events, states, logged;
  /** Without the poll and the watcher: a test says when the files are looked at. */
  const make = (more = {}) => {
    const made = new AgentEventFiles({ dataFolder: data, now: () => now, log: line => logged.push(line), pollMs: 0, watch: false, ...more });
    made.onEvent = (id, event, observed) => events.push([id, event.event, observed.state]);
    made.onState = (id, observed) => states.push([id, observed.state]);
    return made;
  };
  beforeEach(() => {
    data = mkdtempSync(join(tmpdir(), 'xdev-agent-events-'));
    now = 5_000_000; events = []; states = []; logged = [];
    files = make();
  });
  afterEach(() => { files.dispose(); rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

  const line = (event, more = {}) => `${JSON.stringify({ at: now, event, session: 's1', ...more })}\n`;
  const append = text => { mkdirSync(dirname(files.file(agent)), { recursive: true }); appendFileSync(files.file(agent), text); };
  const seen = () => events.splice(0).map(([, event, state]) => `${event} ${state}`);

  test('a file is in the data folder, and an id that is no file name stays in it too', () => {
    const folder = join(data, 'state', 'agent-events');
    assert.equal(files.file(agent), join(folder, `${agent}.jsonl`));
    const names = ['../../daemon.key', '..', '', 'a/b', 'a\\b', 'con', 'NUL', 'A', 'x'.repeat(300), 'a\0b', 'é'].map(id => files.file(id));
    for (const path of names) assert.match(path.slice(folder.length + 1), /^x-[0-9a-f]{64}\.jsonl$/);
    assert.equal(new Set(names).size, names.length);
    files.follow('../../x');
    assert.equal(files.observed('../../x').state, 'unknown');
    files.forget('../../x');
  });

  test('events written while the daemon was stopped give the state, but are told to nobody', () => {
    for (const text of recordedLines('answers-and-dialogs').slice(0, 7)) append(`${text}\n`);
    files.follow(agent);
    const observed = files.observed(agent);
    assert.deepEqual([observed.state, observed.detail], ['needs', 'Allow Write "hello.txt"?']);
    assert.deepEqual(Object.keys(observed).sort(), ['detail', 'last', 'model', 'promptAt', 'session', 'since', 'state']);
    assert.deepEqual([events, states], [[], []]);
    append(line('Interrupt', { session: undefined }));
    assert.equal(files.refresh(agent).state, 'idle');
    assert.deepEqual([events, states], [[[agent, 'Interrupt', 'idle']], [[agent, 'idle']]]);
  });

  test('the folder of the events is made for its owner only', { skip: process.platform === 'win32' }, () => {
    files.follow(agent);
    assert.equal(statSync(dirname(files.file(agent))).mode & 0o777, 0o700);
    assert.equal(statSync(join(data, 'state')).mode & 0o777, 0o700);
  });

  test('half a line waits for its other half, also in the middle of a character', () => {
    files.follow(agent);
    const text = Buffer.from(line('Stop', { last: 'tiếng Việt 😀' }));
    const middle = text.indexOf(Buffer.from('😀')) + 2;
    append(text.subarray(0, middle));
    files.refresh(agent);
    files.refresh(agent);
    assert.deepEqual(events, []);
    append(text.subarray(middle));
    append(line('UserPromptSubmit').slice(0, 10));
    assert.equal(files.refresh(agent).last, 'tiếng Việt 😀');
    append(line('UserPromptSubmit').slice(10));
    files.refresh(agent);
    assert.deepEqual(seen(), ['Stop idle', 'UserPromptSubmit working']);
  });

  test('bad lines are passed over', () => {
    files.follow(agent);
    append(`\n{"at":1,"ev\n${line('SessionStart')}null\n${'x'.repeat(300_000)}`);
    files.refresh(agent);
    append(`\n${line('UserPromptSubmit')}`);
    files.refresh(agent);
    assert.deepEqual(seen(), ['SessionStart idle', 'UserPromptSubmit working']);
  });

  test('a file that was cut is read from its start, a missing one is waited for', () => {
    files.follow(agent);
    append(line('SessionStart') + line('UserPromptSubmit', { prompt: 'a longer line than the next' }));
    files.refresh(agent);
    truncateSync(files.file(agent), 0);
    append(line('Stop'));
    assert.equal(files.refresh(agent).state, 'idle');
    rmSync(files.file(agent));
    assert.equal(files.refresh(agent).state, 'idle');
    append(line('UserPromptSubmit'));
    assert.equal(files.refresh(agent).state, 'working');
    assert.deepEqual(seen(), ['SessionStart idle', 'UserPromptSubmit working', 'Stop idle', 'UserPromptSubmit working']);
    assert.deepEqual(logged, []);
  });

  test('nothing is lost or told twice when the hook puts the full file aside', () => {
    files.follow(agent);
    const path = files.file(agent);
    append(line('SessionStart'));
    files.refresh(agent);
    append(line('UserPromptSubmit'));
    renameSync(path, `${path}.old`);
    append(line('PostToolUse', { at: now + 1 }));
    files.refresh(agent);
    appendFileSync(`${path}.old`, line('Notification', { at: now + 2 }));
    files.refresh(agent);
    append(line('Stop', { at: now + 3 }));
    renameSync(path, `${path}.old`);
    append(line('UserPromptSubmit', { at: now + 4 }));
    files.refresh(agent);
    files.refresh(agent);
    assert.deepEqual(seen(), ['SessionStart idle', 'UserPromptSubmit working', 'PostToolUse working', 'Notification working', 'Stop idle', 'UserPromptSubmit working']);
    const again = make();
    again.follow(agent);
    assert.equal(again.observed(agent).state, 'working', 'a new daemon reads both');
    again.dispose();
  });

  test('with the real hook a file of 1 MB is cut and the state goes on', () => {
    files.follow(agent);
    runHook({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's1' }, files.file(agent));
    append(line('PostToolUse', { at: Date.now(), last: 'x'.repeat(7_000) }).repeat(80));
    files.refresh(agent);
    runHook({ hook_event_name: 'UserPromptSubmit', prompt: 'x', session_id: 's1' }, files.file(agent));
    runHook({ hook_event_name: 'Stop', session_id: 's1' }, files.file(agent));
    assert.equal(existsSync(`${files.file(agent)}.old`), true);
    events.length = 0;
    files.refresh(agent);
    assert.deepEqual(seen(), ['UserPromptSubmit working', 'Stop idle']);
  });

  test('an event that is written late is put where its time belongs, and told once', () => {
    files.follow(agent);
    append(line('SessionStart', { at: now - 5_000 }) + line('UserPromptSubmit', { at: now }));
    files.refresh(agent);
    append(line('Stop', { at: now - 300, last: 'before' }));
    const observed = files.refresh(agent);
    assert.deepEqual([observed.state, observed.last], ['working', 'before'], 'the Stop was that of the turn before');
    append(line('SessionStart', { at: now + 100, type: 'clear', session: 's2' }) + line('SessionEnd', { at: now + 60, type: 'clear' }));
    assert.deepEqual([files.refresh(agent).state, files.observed(agent).session], ['idle', 's2']);
    assert.deepEqual(seen(), ['SessionStart idle', 'UserPromptSubmit working', 'Stop working', 'SessionStart idle', 'SessionEnd idle']);
  });

  test('a question that is written late is never put in front of an end that was read: the agent is not taken for idle', () => {
    files.follow(agent);
    append(line('SessionStart', { at: now - 5_000 }) + line('UserPromptSubmit', { at: now - 4_000, turn: 'p1' }) + line('Stop', { at: now, turn: 'p1' }));
    assert.equal(files.refresh(agent).state, 'idle');
    append(line('PermissionRequest', { at: now - 20, tool: 'Bash', detail: 'Allow?', turn: 'p1' }));
    assert.deepEqual([files.refresh(agent).state, files.observed(agent).detail], ['needs', 'Allow?']);
    append(line('Stop', { at: now + 50, turn: 'p1', background: [] }) + line('Notification', { at: now - 100, type: 'permission_prompt', detail: 'Again?' }));
    assert.equal(files.refresh(agent).state, 'needs');
  });

  test('a turn whose prompt is written after its end, or has a later time, is over', () => {
    for (const [late, at] of [['written late', now - 10], ['later by its time', now + 10]]) {
      files.follow(agent);
      append(line('SessionStart', { at: now - 5_000 }) + line('StopFailure', { at: now, turn: 'p1', type: 'server_error', last: 'API Error' }));
      files.refresh(agent);
      append(line('UserPromptSubmit', { at, turn: 'p1', prompt: 'x' }));
      const { state, ended, promptAt } = files.refresh(agent);
      assert.deepEqual([state, ended, promptAt], ['idle', 'error', at], late);
      files.forget(agent);
    }
  });

  test('while the file cannot be read the state is unknown: a question may stand in it', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
    files.follow(agent);
    append(line('SessionStart'));
    assert.equal(files.refresh(agent).state, 'idle');
    append(line('PermissionRequest', { tool: 'Bash', detail: 'Allow?' }));
    chmodSync(files.file(agent), 0);
    now += 100;
    const { state, since, detail } = files.refresh(agent);
    assert.deepEqual([state, since], ['unknown', now]);
    assert.match(detail, /cannot be read/);
    now += 100;
    assert.equal(files.refresh(agent).since, now - 100);
    chmodSync(files.file(agent), 0o600);
    assert.deepEqual([files.refresh(agent).state, files.observed(agent).detail], ['needs', 'Allow?']);
    assert.deepEqual(states.map(([, state]) => state), ['idle', 'unknown', 'needs']);
    assert.equal(logged.length, 1);
  });

  test('a clock that was set back does not stop the state', () => {
    files.follow(agent);
    append(line('SessionStart') + line('UserPromptSubmit', { at: now + 1_000 }) + line('Stop', { at: now - 3_600_000 }));
    assert.equal(files.refresh(agent).state, 'idle');
  });

  test('without an event within 15 s after the start the state is unknown, until one comes', () => {
    files.started(agent);
    assert.equal(files.refresh(agent).state, 'stopped');
    now += 14_999;
    assert.equal(files.refresh(agent).state, 'stopped');
    now += 1;
    assert.equal(files.refresh(agent).state, 'unknown');
    assert.match(files.observed(agent).detail, /may ask for something in its terminal/);
    assert.deepEqual(states, [[agent, 'stopped'], [agent, 'unknown']]);
    append(line('SessionStart'));
    assert.deepEqual([files.refresh(agent).state, files.observed(agent).detail], ['idle', undefined]);
    now += 60_000;
    assert.equal(files.refresh(agent).state, 'idle');
  });

  test('what the file says of a terminal before does not count for the one that starts', () => {
    append(line('SessionStart', { at: now - 60_000 }) + line('Stop', { at: now - 50_000, last: 'done' }));
    files.follow(agent);
    assert.equal(files.observed(agent).state, 'idle');
    files.started(agent);
    assert.deepEqual([files.observed(agent).state, files.observed(agent).session, files.observed(agent).last], ['stopped', 's1', 'done']);
    append(line('Stop'));
    assert.equal(files.refresh(agent).state, 'stopped', 'a late line of the one before: the new one is not at its prompt yet');
    append(line('SessionStart', { at: now + 1 }));
    assert.equal(files.refresh(agent).state, 'idle');
  });

  test('a late line of the terminal before does not end the wait for the first event', () => {
    files.started(agent);
    append(line('Stop'));
    assert.equal(files.refresh(agent).state, 'stopped');
    now += 15_000;
    assert.equal(files.refresh(agent).state, 'unknown');
  });

  test('a session that began before the daemon was told of the start counts', () => {
    files.follow(agent);
    append(line('SessionStart', { at: now - 200, type: 'startup' }) + line('UserPromptSubmit', { at: now - 100 }));
    files.started(agent);
    assert.equal(files.observed(agent).state, 'working');
    now += 20_000;
    assert.equal(files.refresh(agent).state, 'working');
  });

  test('the end of the terminal is the end, whatever is written after it', () => {
    files.started(agent);
    append(line('SessionStart') + line('UserPromptSubmit'));
    files.ended(agent);
    assert.deepEqual(seen(), ['SessionStart idle', 'UserPromptSubmit working'], 'what was in the file is told first');
    assert.equal(files.observed(agent).state, 'stopped');
    now += 1_000;
    append(line('PermissionRequest', { tool: 'Bash' }));
    assert.equal(files.refresh(agent).state, 'stopped');
    assert.deepEqual(states.map(([, state]) => state), ['stopped', 'idle', 'working', 'stopped']);
    now += 1_000;
    files.started(agent);
    append(line('SessionStart'));
    assert.equal(files.refresh(agent).state, 'idle');
  });

  test('a listener that asks again or fails gets every event once and in order', () => {
    files.follow(agent);
    const order = [];
    files.onEvent = (id, event) => {
      if (event.event === 'SessionStart') {
        append(line('Stop'));
        assert.equal(files.refresh(id).state, 'idle', 'up to this moment');
      }
      order.push(event.event);
      throw new Error('broken');
    };
    append(line('SessionStart') + line('UserPromptSubmit', { prompt: 'a secret' }));
    files.refresh(agent);
    assert.deepEqual(order, ['SessionStart', 'UserPromptSubmit', 'Stop']);
    assert.equal(logged.length, 3);
    assert.doesNotMatch(logged.join(), /secret/);
  });

  test('a second question under the first is told, since what the agent asks changed', () => {
    files.follow(agent);
    const details = [];
    files.onState = (_, { state, detail }) => details.push([state, detail]);
    append(line('PermissionRequest', { tool: 'Bash', detail: 'one' }) + line('PermissionRequest', { tool: 'Bash', detail: 'two' }) + line('PostToolUse', { tool: 'Bash', detail: 'one' }));
    files.refresh(agent);
    assert.deepEqual(details, [['needs', 'one'], ['needs', 'two']]);
  });

  test('to forget an agent deletes its files, also those a last hook writes again', async () => {
    files.dispose();
    files = make({ forgetMs: 30 });
    files.follow(agent);
    append(line('SessionStart'));
    writeFileSync(`${files.file(agent)}.old`, '');
    const folder = dirname(files.file(agent));
    files.forget(agent);
    assert.deepEqual(readdirSync(folder), []);
    append(line('SessionEnd'));
    await new Promise(done => setTimeout(done, 80));
    assert.deepEqual(readdirSync(folder), []);
    assert.equal(files.refresh(agent).state, 'unknown');
    assert.deepEqual(events, []);
  });

  for (const [name, options] of [['the poll alone', { pollMs: undefined, watch: false }], ['the watcher alone', { pollMs: 0, watch: true }]]) {
    // How a system reports a change of a file differs, which is why there are two; on Linux each of them must do.
    test(`${name} shows an event by itself`, { skip: options.watch && process.platform !== 'linux', timeout: 10_000 }, async () => {
      files.dispose();
      files = make(options);
      files.follow(agent);
      const came = new Promise(done => { files.onEvent = (id, event) => done([id, event.event]); });
      append(line('SessionStart'));
      const kept = setTimeout(() => undefined, 9_000);
      assert.deepEqual(await came, [agent, 'SessionStart']);
      clearTimeout(kept);
    });
  }
});
