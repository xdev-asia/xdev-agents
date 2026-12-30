// What an agent is doing (src/daemon/agent-state.ts): the table of part 2 of the spec, on recorded runs and on what can go wrong in it.
const assert = require('node:assert/strict');
const { test, describe } = require('node:test');
const { maxEventLine, nextObserved, observedOf, parseAgentEvent } = require('../dist/daemon/agent-state.js');
const { recordedLines } = require('./agent-hook-lines.cjs');

const nothing = { state: 'unknown', since: 0 };
/** The states a list of events goes through. */
function run(events, from = nothing) {
  const seen = [];
  let observed = from;
  for (const event of events) { observed = nextObserved(observed, event); seen.push(observed); }
  return seen;
}
const states = (events, from) => run(events, from).map(({ state }) => state);
let clock = 1_000;
const event = (name, more = {}) => ({ at: clock += 2_000, event: name, session: 's1', ...more });
const start = (more) => event('SessionStart', { type: 'startup', ...more });
const prompt = (more) => event('UserPromptSubmit', { prompt: 'x', ...more });
const ask = (more) => event('PermissionRequest', { tool: 'Bash', detail: 'Allow "npm install"?', ...more });
const used = (more) => event('PostToolUse', { tool: 'Bash', detail: 'Allow "npm install"?', ...more });
const stop = (more) => event('Stop', { background: [], ...more });

describe('recorded runs', () => {
  const read = name => recordedLines(name).map(line => parseAgentEvent(line));

  test('answers, a permission that was allowed, and a question that was left with Escape', () => {
    const events = read('answers-and-dialogs');
    const seen = run(events);
    assert.deepEqual(seen.map(({ state }, index) => `${events[index].event} ${state}`), [
      'SessionStart idle', 'UserPromptSubmit working', 'Stop idle', 'UserPromptSubmit working', 'Stop idle',
      'UserPromptSubmit working', 'PermissionRequest needs', 'PostToolUse working', 'Stop idle',
      'UserPromptSubmit working', 'PermissionRequest needs', 'Interrupt idle', 'SessionEnd stopped'
    ]);
    assert.equal(seen[2].last, 'ONE\n\tDòng thứ hai có ký tự tab và tiếng Việt.');
    assert.equal(seen[6].detail, 'Allow Write "hello.txt"?');
    assert.equal(seen[7].detail, undefined);
    assert.equal(seen[10].detail, 'Which colour do you like, red or blue?');
    assert.equal(seen[12].session, '00000000-0000-4000-8000-000000000001');
    assert.equal(seen[1].since, 1_001_441, 'since the event');
  });

  test('an agent whose subagent goes on after its Stop still works, and is idle when the report of it was read', () => {
    const events = read('background-agent');
    assert.deepEqual(run(events).map(({ state }, index) => `${events[index].event} ${state}`), [
      'SessionStart idle', 'UserPromptSubmit working', 'PostToolUse working',
      'Stop working', 'PostToolUse working', 'PermissionRequest needs', 'PostToolUse working',
      'SubagentStop working', 'PostToolUse working', 'UserPromptSubmit working', 'PostToolUse working', 'Stop idle', 'SessionEnd stopped'
    ]);
  });

  test('a turn that a typed ! command began, and /clear, which ends no agent', () => {
    const events = read('typed-commands');
    const seen = run(events);
    assert.deepEqual(seen.map(({ state }, index) => `${events[index].event} ${state}`), [
      'SessionStart idle', 'PostToolUse working', 'Stop idle', 'SessionEnd idle', 'SessionStart idle', 'SessionEnd stopped'
    ]);
    assert.deepEqual([seen[3].session, seen[4].session], ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000004']);
  });
});

describe('permissions', () => {
  test('only the tool that was asked about ends the question', () => {
    const seen = run([start(), prompt(), ask(), used({ tool: 'Read', detail: 'Allow Read "a.txt"?' }), used({ detail: 'Allow "ls"?' }), used()]);
    assert.deepEqual(seen.map(({ state }) => state), ['idle', 'working', 'needs', 'needs', 'needs', 'working']);
    assert.equal(seen[2].since, seen[4].since);
  });

  test('a tool that was allowed and failed, and an event that does not say what it is about', () => {
    assert.equal(states([start(), prompt(), ask(), { ...used(), event: 'PostToolUseFailure' }]).at(-1), 'working');
    assert.equal(states([start(), prompt(), ask(), event('PostToolUse', { tool: 'Bash' })]).at(-1), 'working');
  });

  test('of two questions the second is left when the first was answered', () => {
    const seen = run([start(), prompt(), ask(), ask({ detail: 'Allow "git push"?' }), used(), used({ detail: 'Allow "git push"?' })]);
    assert.deepEqual(seen.slice(2).map(({ state, detail }) => [state, detail]), [
      ['needs', 'Allow "npm install"?'], ['needs', 'Allow "npm install"?'], ['needs', 'Allow "git push"?'], ['working', undefined]
    ]);
  });

  test('a question of a subagent stays open when the agent itself goes on, stops or reads a report', () => {
    const others = { background: ['subagent:a1', 'subagent:a2'] };
    const open = [start(), prompt(), ask({ agent: 'a1' }), stop(others), prompt(), stop({ background: ['subagent:a1'] })];
    assert.deepEqual(states(open).slice(2), ['needs', 'needs', 'needs', 'needs'], 'Enter would answer it');
    assert.equal(states([...open, used({ agent: 'a2' })]).at(-1), 'needs', 'another subagent');
    assert.equal(states([...open, used({ agent: 'a1' })]).at(-1), 'working');
    assert.equal(states([...open, event('SubagentStop', { agent: 'a1' })]).at(-1), 'working');
    assert.equal(states([...open, stop()]).at(-1), 'idle', 'nothing runs in the background any more');
    assert.equal(states([start(), prompt(), ask({ agent: 'a1' }), event('Interrupt', { type: 'permission_denied' })]).at(-1), 'idle');
    assert.equal(states([start(), prompt(), ask({ agent: 'a1' }), ask({ agent: 'a2' }), event('Interrupt', { type: 'permission_denied' })]).at(-1), 'needs');
  });

  test('a notification is a question where none is known, and nothing new where one is', () => {
    const note = more => event('Notification', { type: 'permission_prompt', detail: 'Claude needs your permission', ...more });
    const seen = run([start(), prompt(), ask(), note(), used()]);
    assert.deepEqual([seen[3].detail, seen[4].state], ['Allow "npm install"?', 'working']);
    assert.deepEqual(states([start(), prompt(), note(), used()]).slice(2), ['needs', 'working']);
    assert.equal(states([start(), prompt(), note({ type: 'elicitation_dialog' })]).at(-1), 'needs');
    assert.equal(states([start(), prompt(), note({ type: 'idle_prompt' })]).at(-1), 'working');
  });
});

describe('the end of a turn', () => {
  test('a shell in the background does not keep an agent from being idle, a workflow does', () => {
    assert.equal(states([start(), prompt(), stop({ background: ['shell:b1', 'monitor:m1'] })]).at(-1), 'idle');
    assert.equal(states([start(), prompt(), stop({ background: ['workflow:w1'] })]).at(-1), 'working');
    assert.equal(states([start(), prompt(), event('Stop')]).at(-1), 'idle', 'an older Claude Code does not say');
  });

  test('the model of the last turn stays until another one ends, and that of a subagent is none of it', () => {
    const seen = run([
      start(), prompt(), stop({ model: 'claude-opus-5-6' }), prompt(), stop({ agent: 'sub', model: 'claude-haiku-5-5' }), stop(), prompt(),
      event('StopFailure', { type: 'model_not_found', last: 'There is an issue', model: 'no-such-model' }), event('SessionEnd', { type: 'other' })
    ]);
    assert.deepEqual(seen.map(({ model }) => model), [undefined, undefined, 'claude-opus-5-6', 'claude-opus-5-6', 'claude-opus-5-6', 'claude-opus-5-6', 'claude-opus-5-6', 'no-such-model', 'no-such-model']);
    assert.equal(observedOf(seen.at(-1)).model, 'no-such-model');
    assert.equal(parseAgentEvent(JSON.stringify({ at: 1, event: 'Stop', model: ` a\n${'b'.repeat(300)}` })).model, `a ${'b'.repeat(98)}`);
    assert.equal('model' in parseAgentEvent(JSON.stringify({ at: 1, event: 'Stop', model: 5 })), false);
  });

  test('a rate limit is a limit, another error ends the turn', () => {
    const limited = run([start(), prompt(), event('StopFailure', { type: 'rate_limit', last: 'API Error:\nRate limit reached' })]).at(-1);
    assert.deepEqual([limited.state, limited.detail], ['limit', 'API Error: Rate limit reached']);
    assert.deepEqual(states([prompt(), stop()], limited), ['working', 'idle']);
    const failed = run([start(), prompt(), event('StopFailure', { type: 'server_error', last: 'API Error: 529' })]).at(-1);
    assert.deepEqual([failed.state, failed.detail, failed.last], ['idle', 'API Error: 529', 'API Error: 529']);
    assert.equal(run([prompt()], failed)[0].detail, undefined);
  });

  test('a tool that ended just before the turn did does not make the agent work again; one of a new turn does', () => {
    const ended = [start(), prompt(), stop()];
    const { at } = ended[2];
    assert.equal(states([...ended, { ...used(), at: at + 40 }]).at(-1), 'idle');
    assert.equal(states([...ended, { ...used(), at: at + 3_000 }]).at(-1), 'working', 'a hook of the project sent the agent on');
    assert.equal(states([...ended, { ...used({ agent: 'a1' }), at: at + 3_000 }]).at(-1), 'idle', 'a subagent is not the agent');
  });

  test('the hooks of one moment come in any order: the ids of the prompts tell which turn ended', () => {
    const at = clock += 5_000;
    const before = run([start(), prompt({ at, turn: 'a' })]).at(-1);
    // The next prompt followed at once, and its hook was quicker than that of the end before it.
    const next = [prompt({ at: at + 3_000, turn: 'b' }), stop({ at: at + 3_020, turn: 'a', last: 'A' })];
    assert.deepEqual(states(next, before), ['working', 'working']);
    assert.deepEqual(states([...next, stop({ at: at + 3_100, turn: 'b' })], before).at(-1), 'idle');
    for (const [name, more] of [['StopFailure', { type: 'rate_limit' }], ['Interrupt', { type: 'user_interrupt' }]]) {
      assert.deepEqual(states([next[0], event(name, { at: at + 3_020, turn: 'a', ...more })], before), ['working', 'working'], name);
    }
    // A text that was typed into a running turn: whichever id the end has, it is the end.
    assert.deepEqual(states([next[0], stop({ at: at + 9_000, turn: 'a' })], before), ['working', 'idle']);
    // One turn that was over within the time its first hook took to start.
    const short = run([start(), stop({ at, turn: 'c', last: 'C' }), prompt({ at: at + 5, turn: 'c' })]).at(-1);
    assert.deepEqual([short.state, short.ended, short.last, short.promptAt, short.since], ['idle', 'answer', 'C', at + 5, at], 'idle since this turn');
    // Without ids, as an older Claude Code may write them, the times decide.
    assert.deepEqual(states([start(), stop({ at }), prompt({ at: at + 5 })]), ['idle', 'idle', 'working']);
  });

  test('says how the last turn ended, and when a person or the daemon last sent something', () => {
    const at = clock += 5_000;
    const seen = run([
      start(), prompt({ at, turn: 'a' }), stop({ turn: 'a' }), prompt({ turn: 'b', prompt: '<agent-message from="x">\nDone' }), event('StopFailure', { type: 'server_error', turn: 'b' }),
      prompt({ at: at + 90_000, turn: 'c' }), event('Interrupt', { type: 'user_interrupt', turn: 'c' }), start({ type: 'clear' })
    ]);
    assert.deepEqual(seen.map(({ ended }) => ended), [undefined, undefined, 'answer', undefined, 'error', undefined, 'interrupt', 'interrupt']);
    assert.deepEqual(seen.map(({ promptAt }) => promptAt && promptAt - at), [undefined, 0, 0, 0, 0, 90_000, 90_000, 90_000]);
    assert.equal(run([prompt(), stop({ background: ['subagent:1'] })]).at(-1).ended, undefined, 'the agent goes on by itself');
  });

  test('compacting the conversation starts a session in the middle of a turn', () => {
    assert.deepEqual(states([start(), prompt(), start({ type: 'compact' }), stop(), start({ type: 'compact' })]), ['idle', 'working', 'working', 'idle', 'idle']);
  });
});

describe('sessions', () => {
  test('/clear and /resume go on in another session, however late the end of the first is told', () => {
    const begin = [start(), prompt(), stop()];
    for (const type of ['clear', 'resume']) {
      assert.deepEqual(run([...begin, event('SessionEnd', { type }), start({ type, session: 's2' })]).slice(3).map(({ state, session }) => [state, session]), [['idle', 's1'], ['idle', 's2']]);
      const turned = run([...begin, start({ type, session: 's2' }), event('SessionEnd', { type }), event('SessionEnd', { type: 'other' })]);
      assert.deepEqual([turned.at(-1).state, turned.at(-1).session], ['idle', 's2']);
    }
    assert.equal(states([...begin, start({ type: 'clear', session: 's2' }), prompt({ session: 's2' }), stop()]).at(-1), 'working', 'a Stop of the session before');
  });

  test('after the end only a new session or a sign of life counts', () => {
    const over = [start(), prompt(), event('SessionEnd', { type: 'prompt_input_exit' })];
    assert.deepEqual(states([...over, stop(), event('Interrupt', { type: 'stop' }), used(), event('Notification', { type: 'permission_prompt' })]).slice(2), Array(5).fill('stopped'));
    assert.equal(states([...over, start({ type: 'resume' })]).at(-1), 'idle');
    assert.equal(states([...over, prompt()]).at(-1), 'working');
  });

  test('events nobody knows change nothing, and the function changes nothing it was given', () => {
    const before = Object.freeze(run([start(), prompt(), ask()]).at(-1));
    Object.freeze(before.dialogs);
    assert.deepEqual(nextObserved(before, event('PreCompact')), before);
    assert.equal(nextObserved(before, stop()).state, 'idle');
    assert.equal(before.state, 'needs');
    assert.equal(nextObserved({ state: 'needs', since: 5, detail: 'Allow?' }, used()).state, 'working', 'a plain Observed will do');
  });
});

describe('a line of the file', () => {
  const parse = value => parseAgentEvent(typeof value === 'string' ? value : JSON.stringify(value));

  test('gives the event, with nothing in it that is not known', () => {
    const whole = { at: 5, event: 'Stop', type: 't', tool: 'Bash', detail: 'd', session: 's-1', prompt: 'p', hash: 'a'.repeat(64), last: 'two\nlines', agent: 'a1', background: ['shell:1'] };
    assert.deepEqual(parse({ ...whole, more: 1, __proto__x: 2 }), whole);
    assert.deepEqual(parse({ at: 5, event: 'Stop' }), { at: 5, event: 'Stop' });
  });

  test('is refused when it is no event', () => {
    for (const bad of ['', ' ', '{', 'null', '5', '[]', '"x"', { event: 'Stop' }, { at: '5', event: 'Stop' }, { at: -1, event: 'Stop' }, { at: 1.5, event: 'Stop' },
      { at: 1e300, event: 'Stop' }, { at: 5 }, { at: 5, event: '' }, { at: 5, event: 'a b' }, { at: 5, event: 'x'.repeat(65) }, `{"at":5,"event":"Stop","last":"${'x'.repeat(maxEventLine)}"}`]) {
      assert.equal(parse(bad), undefined, JSON.stringify(bad).slice(0, 60));
    }
  });

  test('texts are cut, a detail is one line, and what has the wrong shape is left out', () => {
    const { detail, prompt: first, last, ...rest } = parse({ at: 5, event: 'Stop', detail: `a\n\u001b[31m\u202Eb${'x'.repeat(500)}`, prompt: 'x'.repeat(900), last: 'x'.repeat(9_000),
      tool: 5, type: null, session: '--dangerously-skip-permissions', hash: 'no hash', background: 'all', agent: { a: 1 } });
    assert.match(detail, /^a \[31mbx+$/);
    assert.deepEqual([detail.length, first.length, last.length], [200, 200, 8_000]);
    assert.deepEqual(rest, { at: 5, event: 'Stop' }, 'a session is given to the CLI as an argument, so it must look like one');
    assert.deepEqual(parse({ at: 5, event: 'Stop', background: [1, 'a:1', ...Array(200).fill('b:1')] }).background.length, 50);
  });
});
