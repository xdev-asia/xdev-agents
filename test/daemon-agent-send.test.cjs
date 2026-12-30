// The sender of messages (src/daemon/agent-send.ts) on a stand-in for a CLI in a terminal: it has an input field, a permission dialog in
// which Enter means yes, and hooks that report late; it counts every key it gets in each state. Acceptance checks 5 and 6 of the spec.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test, describe } = require('node:test');

const { ownPrompt } = require('../dist/daemon/agent-prompt.js');
const { AgentSender, deliveryMs, settleMs, typedText } = require('../dist/daemon/agent-send.js');
const { keysOf } = require('../dist/daemon/pty-protocol.js');

/** As a hash that ignores what the CLI changes of a pasted text. */
const hash = text => createHash('sha256').update(text.replace(/\t/g, '    ').trim()).digest('hex');
const pasted = text => `\x1b[200~${text}\x1b[201~`;

class Clock {
  constructor() { this.time = 1_000_000; this.timers = []; this.count = 0; }
  after(ms, run) {
    const timer = { at: this.time + ms, order: this.count++, run };
    this.timers.push(timer);
    return () => { this.timers = this.timers.filter(item => item !== timer); };
  }
  async pass(ms) {
    const end = this.time + ms;
    for (;;) {
      for (let i = 0; i < 12; i++) await undefined;
      const next = this.timers.filter(timer => timer.at <= end).sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (!next) break;
      this.timers = this.timers.filter(item => item !== next);
      this.time = Math.max(this.time, next.at);
      next.run();
    }
    this.time = end;
  }
}

/** The CLI on the screen. What it does is reported to `lines`, the file of its events, `hookMs` later. */
class Program {
  constructor(clock, hookMs) {
    Object.assign(this, { clock, hookMs, screen: 'idle', field: '', queue: [], prompts: [], byDaemon: [], lines: [], approved: [], emptyEnters: 0, swallow: 0, openedAt: 0, toolMs: 0, lost: false, muted: false, unclear: false, touched: false });
    /** What the daemon wrote, by the state of the screen when it came. */
    this.keys = { idle: [], working: [], dialog: [], stopped: [] };
  }
  /** Muted: the hooks cannot write any more. The end of a tool is told before anything that comes after it. */
  report(event, more = {}) {
    if (this.tool) { this.tool(); this.tool = undefined; this.report('PostToolUse'); }
    if (!this.muted) this.lines.push({ at: this.clock.time + this.hookMs, event, ...more });
  }
  submit(text, by = 'person') {
    this.prompts.push(text);
    if (by === 'daemon' && !this.unclear) this.byDaemon.push(text);
    this.screen = 'working';
    this.report('UserPromptSubmit', { prompt: text.slice(0, 200), hash: hash(text) });
  }
  input(data, by) {
    if (by === 'daemon') this.keys[this.screen].push(data);
    if (this.screen === 'stopped') return;
    const paste = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data);
    // Measured: a paste in a dialog answers nothing and stays in the field.
    if (paste) this.field += paste[1];
    else for (const key of data.match(/\x1b\[[A-D]|[^]/g)) this.key(key, by);
  }
  key(key, by) {
    if (this.screen === 'dialog') {
      if (key === '\r' || key === '1') {
        this.approved.push({ by, after: this.clock.time - this.openedAt, muted: this.dialogMuted });
        this.screen = 'working';
        if (this.toolMs) this.tool = this.clock.after(this.toolMs, () => { this.tool = undefined; this.report('PostToolUse'); });
        else this.report('PostToolUse');
      } else if (key === '\x1b') this.interrupt();
      else this.lost = true;
    } else if (key === '\r') {
      // An Enter that takes a suggestion or makes a new line. One of a person behind a prompt that was typed ahead is left out: when that
      // prompt comes, nobody can tell which of the two Enters it was sent with, and the sender takes the field for empty. So is one while the
      // events say that a dialog is open: the rule is that keys which end with an Enter hold nothing then.
      if (this.swallow > 0 && !(by === 'person' && (this.queue.length || this.asked))) this.swallow--;
      else if (this.field.trim()) {
        const text = this.field;
        this.field = '';
        if (this.screen === 'working') this.queue.push({ text, by });
        else this.submit(text, by);
      }
    } else if (key === '\x1b') { if (this.screen === 'working') this.interrupt(); }
    else if (key === '\x15') this.field = '';
    else if (key.length > 1) { /* An arrow moves the cursor. */ }
    else this.field += key;
  }
  interrupt() {
    // Nobody reports that they stand in the field again.
    if (this.muted && this.queue.length) this.unclear = this.lost = true;
    this.field += this.queue.splice(0).map(item => item.text).join('\n');
    this.screen = 'idle';
    this.report('Interrupt');
  }
  dialog(detail) {
    this.report('PermissionRequest', { detail });
    Object.assign(this, { screen: 'dialog', openedAt: this.clock.time, dialogMuted: this.muted });
  }
  /** A prompt the CLI makes itself, for the report of a background agent. */
  ownPrompt() {
    this.screen = 'working';
    const text = '<agent-message from="agent_1">\ndone\n</agent-message>';
    this.report('UserPromptSubmit', { prompt: text, hash: hash(text) });
  }
  endTurn() {
    this.screen = 'idle';
    this.report('Stop');
    if (this.queue.length) this.clock.after(20, () => { const next = this.screen === 'idle' && this.queue.shift(); if (next) this.submit(next.text, next.by); });
  }
  limit() { this.screen = 'idle'; this.report('StopFailure'); }
  stop() { this.screen = 'stopped'; this.field = ''; this.queue = []; this.report('SessionEnd'); }
  start(type = 'startup') { this.screen = 'idle'; this.report('SessionStart', { type }); }
}

const states = { UserPromptSubmit: 'working', PermissionRequest: 'needs', Stop: 'idle', Interrupt: 'idle', SessionStart: 'idle', StopFailure: 'limit', SessionEnd: 'stopped' };
const next = (state, event) => (event === 'PostToolUse' ? (state === 'needs' ? 'working' : state) : states[event] ?? state);

/** The program, the reader of its events, the terminal host, the tasks and the sender, as the daemon wires them. */
function stage({ hookMs = 0, pollMs = 5, writeMs = 0, arriveMs = 0, reports = true, counts = true, stateFirst = false, idle = true } = {}) {
  const clock = new Clock();
  const program = new Program(clock, hookMs);
  const observed = { state: 'unknown', since: 0 };
  const s = {
    clock, program, observed, writes: [], keptBack: [], messages: [], holds: [], silences: [], logs: [], reports, writeMs, broken: false, refuse: undefined,
    violations: [], tasks: new Map(), down: false, tries: 0
  };

  // The daemon is one process: while it is busy its timers and what comes over its sockets wait, and then the timers are first.
  let busyUntil = 0, inbox = [];
  const timer = (ms, run) => {
    const fire = () => { if (clock.time < busyUntil) cancel = clock.after(busyUntil - clock.time, fire); else run(); };
    let cancel = clock.after(ms, fire);
    return () => cancel();
  };
  const hear = run => { if (inbox.length || clock.time < busyUntil) inbox.push(run); else run(); };
  const empty = () => { if (clock.time <= busyUntil) return; while (inbox.length) inbox.shift()(); };
  s.busy = ms => { busyUntil = Math.max(busyUntil, clock.time + ms); clock.after(busyUntil + 1 - clock.time, empty); };

  /** Send now of the page, which a busy daemon reads before or after what waits in its other sockets. */
  s.sendNow = async first => {
    if (clock.time < busyUntil && first) timer(0, () => s.sender.sendNow('a'));
    else hear(() => s.sender.sendNow('a'));
    if (clock.time < busyUntil) await clock.pass(busyUntil + 1 - clock.time);
  };

  let read = 0;
  const take = tell => {
    while (read < program.lines.length && program.lines[read].at <= clock.time) {
      const line = program.lines[read++];
      const state = next(observed.state, line.event);
      const changed = state !== observed.state;
      if (changed) Object.assign(observed, { state, since: line.at, detail: line.detail });
      if (line.event === 'UserPromptSubmit' && !ownPrompt(line.prompt)) observed.promptAt = line.at;
      if (!tell) continue;
      const after = { ...observed };
      // The state is told as it is by then, as the wiring does.
      const told = [() => s.sender.event('a', line, after), () => { if (changed) s.sender.state('a', stateFirst ? state : observed.state); }];
      for (const each of stateFirst ? told.reverse() : told) each();
    }
  };
  const refresh = () => {
    if (s.broken) throw new Error('the file cannot be read');
    take(true);
    return { ...observed };
  };
  /** What the file says at this moment, whoever has read it. */
  s.said = () => program.lines.filter(line => line.at <= clock.time).reduce((state, line) => next(state, line.event), 'unknown');

  // The terminal host: it tells of keys at once, then at most once a second, and of an untold one before a write of the daemon. It does not
  // write for a daemon that does not know of a key, and it keeps the last message.
  let input, untold = false, keys = [], toldAt = -Infinity, answering = false;
  // What the daemon wrote reaches the program later, and still ahead of a key that was written after it.
  const onWay = [], arrive = () => { while (onWay.length) program.input(onWay.shift(), 'daemon'); };
  const taken = () => {
    const { at, open } = input, all = keys;
    untold = false;
    keys = [];
    return { at, open, ...(counts ? { keys: all } : {}) };
  };
  const tell = () => {
    toldAt = clock.time;
    const report = taken();
    if (s.reports && !s.down) hear(() => s.sender.typed('a', report));
  };
  const judged = (agent, { at, typed, left }) => {
    if (untold || input?.at > at) return;
    if (typed) input = { ...input, at, open: true };
    else input = input?.message && { at: 0, open: false, message: { ...input.message, ...(left ? {} : { over: true }) } };
  };
  s.key = data => {
    input = { ...input, at: clock.time, open: !data.endsWith('\r') };
    keys.push(...keysOf(Buffer.from(data)).map(key => ({ at: clock.time, ...key })));
    if (!untold) {
      untold = true;
      if (clock.time - toldAt >= 1_000) tell();
      else clock.after(toldAt + 1_000 - clock.time, () => { if (untold && clock.time - toldAt >= 1_000) tell(); });
    }
    arrive();
    const answer = answering = program.screen === 'dialog';
    // A key counts as the answer to a dialog when the events say that one is open. Where the hooks were silent on it, only the person knows
    // what became of the field: they have to look at it before they press Send now.
    const asked = program.asked = s.said() === 'needs';
    if (program.dialogMuted ? answer || asked : answer && !asked) program.unclear = program.lost = true;
    program.input(data, 'person');
    if (!answer) program.touched = !!program.field;
  };
  const write = (agent, data, { after, message }) => {
    assert.equal(agent, 'a');
    s.tries++;
    if (s.refuse) return Promise.reject(new Error(s.refuse));
    const before = untold && taken();
    toldAt = -Infinity;
    const written = !(s.reports && input && (input.at > after || (before && input.at === after)));
    if (written) {
      if (s.paused) s.violations.push(`${JSON.stringify(data)} was written while the checks ran`);
      if (s.said() !== 'idle') s.violations.push(`${JSON.stringify(data)} was written while the events said ${s.said()}`);
      const last = s.writes.findLast(item => item.data === '\r');
      if (last && !program.lines.some(line => line.at >= last.at && line.at <= clock.time)) s.violations.push(`${JSON.stringify(data)} was written although nothing was heard since the last Enter`);
      s.writes.push({ data, at: clock.time });
      if (message) program.touched = false;
      if (message && !program.field) program.unclear = false;
      if (message) input = { at: 0, open: false, message: { ...message, at: clock.time } };
      else input = input?.message && { at: 0, open: false, message: { ...input.message, enteredAt: clock.time } };
      // Counted when it is written: what a person does while it is on its way nobody can know.
      if (data === '\r' && program.screen !== 'stopped' && !program.unclear && !program.field.trim()) program.emptyEnters++;
      onWay.push(data);
      if (arriveMs) clock.after(arriveMs, arrive); else arrive();
    } else s.keptBack.push(data);
    return Promise.resolve().then(() => {
      if (before && s.reports) hear(() => s.sender.typed('a', before));
      return new Promise(resolve => {
        const answer = () => hear(() => resolve(written));
        if (s.writeMs === Infinity) return;
        if (s.writeMs) clock.after(s.writeMs, answer); else answer();
      });
    });
  };

  s.start = () => {
    s.sender = new AgentSender({
      write, judged, events: { refresh, observed: () => ({ ...observed }) }, hash, reportsTyping: () => s.reports, log: line => s.logs.push(line),
      now: () => clock.time, after: timer
    });
    s.sender.onMessage = (agent, id, state) => { s.messages.push(`${id} ${state}`); s.tasks.delete(id); };
    s.sender.onHold = (agent, hold) => s.holds.push(hold);
    s.sender.onSilent = agent => s.silences.push(s.sender.silent(agent));
  };
  /** Another daemon, which reads what the one before it has left: the terminal host first, then the events, then the tasks that wait. */
  s.restart = async ({ crash = false, downMs = 0 } = {}) => {
    if (crash) s.sender.onMessage = undefined;
    s.sender.dispose();
    s.down = true;
    inbox = [];
    busyUntil = 0;
    await clock.pass(downMs);
    s.down = false;
    s.paused = false;
    s.start();
    for (const key of Object.keys(observed)) delete observed[key];
    Object.assign(observed, { state: 'unknown', since: 0 });
    // An Enter that answered a dialog looks like one for the field when the daemon ended before it had heard of it.
    if (input?.at && !input.open && answering) program.unclear = program.lost = true;
    // Whether the key after the message answered a dialog or edited the field is known to nobody any more, so the person has to look.
    if (input?.message && input.at) program.lost = true;
    if (input && s.reports) s.sender.typed('a', { ...input });
    s.sender.hostChanged();
    read = 0;
    take(false);
    for (const [id, text] of [...s.tasks]) s.sender.send('a', { id, text });
  };
  /** The same daemon connects to the terminal host again. */
  s.again = () => s.sender.typed('a', { ...input });
  /** The agent is started again, in a new terminal. */
  s.terminal = async () => {
    program.muted = false;
    program.stop();
    input = undefined;
    untold = false;
    keys = [];
    await clock.pass(1_200);
    program.start();
    // A key from before the hook reports the start counts as one from before the start.
    await clock.pass(program.hookMs + 1);
  };
  const poll = () => { if (!s.broken && !s.down) refresh(); timer(pollMs, poll); };
  /** The checks of the agent begin, when the sender lets them, and end. */
  s.pause = () => (s.paused = s.sender.pause('a'));
  s.resume = () => { s.paused = false; s.sender.resume('a'); };
  s.start();
  poll();
  if (idle) program.start();
  s.pass = ms => clock.pass(ms);
  s.data = () => s.writes.map(item => item.data);
  s.send = (id, text = `text of ${id}`) => { s.tasks.set(id, text); s.sender.send('a', { id, text }); };
  s.drop = id => { const dropped = s.sender.drop('a', id); if (dropped) s.tasks.delete(id); return dropped; };
  return s;
}

/** Events by hand: `said` is what the reader answers, and `found` runs during a look. */
function byHand() {
  const clock = new Clock();
  const h = { clock, said: { state: 'idle', since: 1 }, found: undefined, writes: [], messages: [] };
  const refresh = () => { const { found } = h; h.found = undefined; found?.(); return h.said; };
  h.sender = new AgentSender({
    write: async (_agent, data) => { h.writes.push(data); }, events: { refresh, observed: () => h.said }, hash, reportsTyping: () => true, log: () => {},
    now: () => clock.time, after: (ms, run) => clock.after(ms, run)
  });
  h.sender.onMessage = (_agent, id, state) => h.messages.push(`${id} ${state}`);
  h.prompt = text => h.sender.event('a', { at: clock.time, event: 'UserPromptSubmit', prompt: text, hash: hash(text) });
  return h;
}

/** Ready: the agent is idle and the daemon knows it. */
async function ready(options) {
  const s = stage(options);
  await s.pass(100 + (options?.hookMs ?? 0) + (options?.pollMs ?? 0));
  assert.equal(s.observed.state, 'idle');
  return s;
}

/** Withheld: its text stands in the field, behind a dialog that a person then answers with yes, and the turn ended. */
async function withheld(s, id) {
  s.send(id);
  await s.pass(50);
  s.program.dialog();
  await s.pass(500);
  assert.equal(s.messages.at(-1), `${id} withheld`);
  assert.equal(s.sender.hold('a'), 'left');
  s.key('\r');
  await s.pass(500);
  s.program.endTurn();
  await s.pass(2_000);
}

describe('sending into an idle agent', () => {
  test('the text is a bracketed paste, Enter comes 150 ms after it was written, and the prompt with the same hash means delivered', async () => {
    const s = await ready({ writeMs: 30 });
    const begun = s.clock.time;
    s.send('m1', 'one\ntwo\tthree');
    assert.deepEqual(s.data(), [pasted('one\ntwo\tthree')], 'pasted at once');
    await s.pass(30 + settleMs - 1);
    assert.equal(s.writes.length, 1);
    assert.deepEqual(s.messages, []);
    await s.pass(1);
    assert.deepEqual(s.writes[1], { data: '\r', at: begun + 30 + settleMs });
    await s.pass(20);
    assert.deepEqual(s.messages, ['m1 sent', 'm1 delivered']);
    assert.deepEqual(s.program.prompts, ['one\ntwo\tthree']);
    assert.equal(s.sender.hold('a'), undefined);
    assert.deepEqual(s.holds, []);
  });

  test('the text cannot end the paste or press a key', () => {
    assert.equal(typedText('a\x1b[201~b\x9b201~c\x1b[200~d'), 'abcd');
    assert.equal(typedText('a\x1b[2\x1b[201~01~b\r'), 'a[201~b\n', 'a mark in a mark is no mark afterwards');
    assert.equal(typedText('one\r\ntwo\rthree\n\tfour'), 'one\ntwo\nthree\n\tfour');
    let all = '';
    for (let code = 0; code < 0x100; code++) all += String.fromCharCode(code);
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(typedText(all), /[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    assert.equal(typedText('Tiếng Việt 😀'), 'Tiếng Việt 😀');
    assert.equal(typedText('see C:\\work\\'), 'see C:\\work\\ ', 'Enter after a backslash is a new line');
    assert.equal(typedText('read @README.md'), 'read @README.md ', 'Enter after it can take a suggestion');
    assert.equal(typedText('a@b.c or 1/2'), 'a@b.c or 1/2');
  });

  test('a text of which nothing is left is not typed: Enter in an empty field may send a suggestion', async () => {
    const s = await ready();
    s.send('m1', '\x1b\x00\r\n ');
    s.send('m2');
    await s.pass(settleMs + 20);
    assert.deepEqual(s.messages, ['m1 notDelivered', 'm2 sent', 'm2 delivered']);
    assert.equal(s.program.emptyEnters, 0);
  });

  test('one message at a time: the next one waits for the end of the turn, also between the Enter and the prompt', async () => {
    const s = await ready({ hookMs: 400, pollMs: 1_000 });
    for (const id of ['m1', 'm2', 'm3']) s.send(id);
    await s.pass(settleMs + 10);
    assert.equal(s.observed.state, 'idle', 'the hook has not reported yet');
    s.send('m4');
    await s.pass(5_000);
    assert.deepEqual(s.data(), [pasted('text of m1'), '\r']);
    assert.deepEqual(s.messages, ['m1 sent', 'm1 delivered']);
    for (const id of ['m2', 'm3', 'm4']) {
      s.program.endTurn();
      await s.pass(5_000);
      assert.equal(s.program.prompts.at(-1), `text of ${id}`);
    }
    assert.equal(s.program.prompts.length, 4);
    assert.deepEqual(s.violations, []);
  });

  test('a message that waits can be taken back, one on its way cannot; the same one twice is one', async () => {
    const s = await ready();
    s.send('m1');
    s.send('m1');
    s.send('m2');
    s.send('m2');
    s.send('m3');
    assert.equal(s.sender.drop('a', 'm1'), false);
    assert.equal(s.sender.drop('a', 'm2'), true);
    assert.equal(s.sender.drop('a', 'm2'), false);
    assert.equal(s.sender.drop('b', 'm2'), false);
    await s.pass(500);
    s.program.endTurn();
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['text of m1', 'text of m3']);
  });
});

describe('while the checks of an agent run', () => {
  test('no key goes out, by Send now neither, and what waited goes out afterwards, one after the other', async () => {
    const s = await ready();
    assert.equal(s.pause(), true);
    assert.equal(s.sender.hold('a'), 'checks');
    for (const id of ['m1', 'm2']) s.send(id);
    s.sender.sendNow('a');
    s.sender.hostChanged();
    s.key('x');
    s.key('\r');
    await s.pass(2_000);
    s.program.endTurn();
    await s.pass(60_000);
    assert.deepEqual([s.writes, s.observed.state, s.sender.hold('a')], [[], 'idle', 'checks']);
    s.resume();
    await s.pass(500);
    assert.equal(s.program.prompts.at(-1), 'text of m1');
    s.program.endTurn();
    await s.pass(500);
    assert.equal(s.program.prompts.at(-1), 'text of m2');
    assert.deepEqual([s.violations, s.sender.hold('a'), s.holds], [[], undefined, ['checks', undefined]]);
  });

  test('they do not begin while a message is on its way, until its prompt was seen or it was given up', async () => {
    const s = await ready({ hookMs: 400 });
    s.send('m1');
    assert.equal(s.pause(), false, 'pasted');
    await s.pass(settleMs + 5);
    assert.deepEqual([s.observed.state, s.pause()], ['idle', false], 'the Enter was pressed, and the hook has not reported yet');
    await s.pass(1_000);
    s.program.endTurn();
    await s.pass(1_000);
    assert.deepEqual([s.messages.at(-1), s.pause(), s.sender.hold('a')], ['m1 delivered', true, 'checks']);
  });

  test('text that a person typed is still held when they are over; another agent is not touched', async () => {
    const s = await ready();
    s.key('x');
    s.pause();
    s.send('m1');
    assert.equal(s.sender.hold('b'), undefined);
    await s.pass(2_000);
    s.resume();
    await s.pass(2_000);
    assert.deepEqual([s.sender.hold('a'), s.writes], ['typed', []]);
    s.sender.resume('nobody');
    s.pause();
    s.sender.forget('a');
    assert.equal(s.sender.hold('a'), undefined, 'gone with the agent');
  });
});

describe('no key outside idle', () => {
  const situations = {
    unknown: s => s,
    working: s => { s.program.start(); s.program.submit('x'); },
    needs: s => { s.program.start(); s.program.dialog(); },
    limit: s => { s.program.start(); s.program.limit(); },
    stopped: s => { s.program.start(); s.program.stop(); }
  };
  for (const [state, arrange] of Object.entries(situations)) {
    test(`nothing is written in the state ${state}, also not with Send now`, async () => {
      const s = stage({ idle: false });
      arrange(s);
      await s.pass(100);
      assert.equal(s.observed.state, state);
      s.send('m1');
      s.sender.sendNow('a');
      s.sender.hostChanged();
      await s.pass(60_000);
      assert.deepEqual(s.writes, []);
      assert.deepEqual(s.messages, [], 'it waits');
      assert.deepEqual(s.program.keys, { idle: [], working: [], dialog: [], stopped: [] });
    });
  }

  test('the file is read before the paste: a dialog that no look has found yet is found', async () => {
    const s = await ready({ pollMs: 10_000 });
    s.program.dialog();
    s.send('m1');
    await s.pass(5_000);
    assert.deepEqual(s.writes, []);
    assert.equal(s.program.screen, 'dialog');
  });

  test('a dialog that opens at any millisecond between the paste and the Enter gets no Enter; the message is withheld and the agent held', async () => {
    for (const writeMs of [0, 40]) {
      for (let at = 0; at <= writeMs + settleMs; at++) {
        // The reader looks rarely, so it is the second look of the sender that has to find the dialog.
        const s = await ready({ pollMs: 700, writeMs });
        s.clock.after(at, () => s.program.dialog());
        s.send('m1');
        s.send('m2');
        await s.pass(20_000);
        assert.deepEqual(s.data(), [pasted('text of m1')], `at ${at} ms`);
        assert.deepEqual(s.program.keys.dialog, []);
        assert.deepEqual(s.program.approved, []);
        assert.deepEqual(s.messages, ['m1 withheld']);
        assert.equal(s.sender.hold('a'), 'left');
        assert.deepEqual(s.holds, ['left']);
      }
    }
  });

  test('every other change in that time withholds it too, also one that ended before the Enter', async () => {
    const changes = {
      'a turn begins': s => s.program.ownPrompt(),
      'a short turn': s => { s.program.ownPrompt(); s.clock.after(20, () => s.program.endTurn()); },
      'a dialog that was answered': s => { s.program.dialog(); s.clock.after(20, () => s.program.key('\x1b', 'someone')); },
      'the limit': s => s.program.limit(),
      'the end of the session': s => s.program.stop(),
      'a key': s => s.key('x'),
      'the prompt of a person': s => s.key('\r'),
      'the terminal host goes': s => { s.reports = false; s.sender.hostChanged(); }
    };
    for (const [name, change] of Object.entries(changes)) {
      for (const pollMs of [5, 700]) {
        for (const stateFirst of [false, true]) {
          const s = await ready({ pollMs, stateFirst });
          s.clock.after(60, () => change(s));
          s.send('m1');
          await s.pass(20_000);
          assert.deepEqual(s.data(), [pasted('text of m1')], name);
          assert.equal(s.messages[0], 'm1 withheld', name);
          assert.deepEqual(s.messages.slice(1), name === 'the prompt of a person' ? ['m1 delivered'] : [], name);
        }
      }
    }
  });

  test('events that cannot be read are no idle: neither a paste nor an Enter', async () => {
    const s = await ready({ pollMs: 10_000 });
    s.broken = true;
    s.send('m1');
    await s.pass(1_000);
    assert.deepEqual(s.writes, []);
    s.broken = false;
    s.sender.hostChanged();
    assert.equal(s.writes.length, 1);
    s.broken = true;
    await s.pass(1_000);
    assert.equal(s.writes.length, 1);
    assert.deepEqual(s.messages, ['m1 withheld']);
    assert.ok(!s.logs.join().includes('text of'), 'no text of a message in the log');
  });
});

describe('a person types', () => {
  test('a key holds the messages until the prompt it is sent with, and the turn of that prompt ended', async () => {
    const s = await ready({ hookMs: 20 });
    s.key('h');
    assert.equal(s.sender.hold('a'), 'typed');
    s.send('m1');
    await s.pass(300);
    s.key('i');
    await s.pass(30_000);
    assert.deepEqual(s.writes, []);
    s.key('\r');
    await s.pass(1_100);
    assert.deepEqual(s.program.prompts, ['hi']);
    assert.equal(s.sender.hold('a'), undefined);
    assert.deepEqual(s.holds, ['typed', undefined]);
    assert.deepEqual(s.writes, []);
    s.program.endTurn();
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['hi', 'text of m1']);
  });

  test('what was typed after the Enter stands in the field: the prompt before it does not end the hold', async () => {
    const s = await ready({ hookMs: 200 });
    s.program.submit('x');
    await s.pass(500);
    s.send('m1');
    // Typed ahead while the agent works: a whole message and the begin of another.
    for (const key of 'next\r') s.key(key);
    await s.pass(100);
    for (const key of 'also') s.key(key);
    await s.pass(3_000);
    s.program.endTurn();
    await s.pass(3_000);
    assert.deepEqual(s.program.prompts, ['x', 'next'], 'the message typed ahead went out');
    s.program.endTurn();
    await s.pass(3_000);
    assert.equal(s.program.field, 'also');
    assert.equal(s.sender.hold('a'), 'typed');
    assert.deepEqual(s.writes, []);
    s.key('\r');
    await s.pass(3_000);
    s.program.endTurn();
    await s.pass(3_000);
    assert.deepEqual(s.program.prompts, ['x', 'next', 'also', 'text of m1']);
  });

  test('a prompt that the CLI makes itself, for a background agent, does not end the hold: the text still stands there', async () => {
    const s = await ready();
    s.key('half a sentence');
    s.send('m1');
    s.program.ownPrompt();
    await s.pass(2_000);
    s.program.endTurn();
    await s.pass(20_000);
    assert.equal(s.sender.hold('a'), 'typed');
    assert.deepEqual(s.writes, []);
  });

  test('Send now ends the hold at once when idle, otherwise at the end of the turn; keys from before it do not hold again, later ones do', async () => {
    const s = await ready();
    s.key('x');
    await s.pass(200);
    s.key('\x15');
    await s.pass(10);
    s.send('m1');
    s.sender.sendNow('a');
    await s.pass(2_000);
    assert.deepEqual(s.program.prompts, ['text of m1'], 'also after the late report of the second key');
    assert.deepEqual(s.keptBack, [], 'it was their word on that key too');
    assert.equal(s.sender.hold('a'), undefined);
    s.key('y');
    s.key('\x15');
    await s.pass(10);
    s.send('m2');
    s.sender.sendNow('a');
    s.program.endTurn();
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['text of m1', 'text of m2']);
    s.key('z');
    s.send('m3');
    s.program.endTurn();
    await s.pass(20_000);
    assert.equal(s.program.prompts.length, 2);
    assert.equal(s.sender.hold('a'), 'typed');
  });

  test('without a time, as the interface has it, the next prompt ends the hold', async () => {
    const s = await ready();
    s.sender.typed('a');
    assert.equal(s.sender.hold('a'), 'typed');
    await s.pass(10);
    s.program.submit('by the person');
    await s.pass(10);
    assert.equal(s.sender.hold('a'), undefined);
  });

  test('a host that does not report typing: each message waits for a Send now of its own', async () => {
    const s = await ready({ reports: false });
    assert.equal(s.sender.hold('a'), 'typed');
    s.sender.sendNow('a');
    s.send('m1');
    s.send('m2');
    await s.pass(20_000);
    assert.deepEqual(s.writes, [], 'a Send now from before the message does not count');
    s.sender.sendNow('a');
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['text of m1']);
    assert.equal(s.sender.hold('a'), 'typed');
    s.sender.sendNow('a');
    s.program.endTurn();
    await s.pass(20_000);
    assert.equal(s.program.prompts.length, 1, 'nor one while the agent worked');
    s.reports = true;
    s.sender.hostChanged();
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['text of m1', 'text of m2'], 'a host that reports it took over');
    assert.deepEqual(s.holds, ['typed', undefined]);
  });
});

describe('a person answers a dialog', () => {
  /** A turn with a question that is answered with these keys; then the turn ends. */
  const asked = async (keys, { gapMs = 100, before = '', toolMs = 0, ...options } = {}) => {
    const s = await ready(options);
    s.program.toolMs = toolMs;
    s.program.submit('the task');
    await s.pass(500);
    for (const key of before) s.key(key);
    s.program.dialog('Write a.txt');
    await s.pass(2_000);
    s.send('m1');
    for (const key of keys) { s.key(key); await s.pass(gapMs); }
    await s.pass(2_000);
    if (s.program.screen === 'dialog') s.program.key('1', 'someone');
    if (s.program.screen === 'working') s.program.endTurn();
    await s.pass(20_000);
    return s;
  };
  const goesOut = (s, label) => {
    assert.equal(s.sender.hold('a'), undefined, label);
    assert.equal(s.program.prompts.at(-1), 'text of m1', label);
  };
  const holds = (s, label, hold = 'typed') => {
    assert.equal(s.sender.hold('a'), hold, label);
    assert.deepEqual(s.writes, [], label);
  };
  const arrow = '\x1b[B';

  test('one key, or keys that end with an Enter, hold nothing', async () => {
    for (const keys of [['1'], ['\r'], ['\x1b'], [arrow, '\r'], [arrow, arrow, '\r'], ['y', 'e', 's', '\r'], ['yes\r']]) {
      for (const options of [{}, { toolMs: 1_500 }, { hookMs: 60, pollMs: 1_000 }]) goesOut(await asked(keys, options), JSON.stringify([keys, options]));
    }
  });

  test('several keys without an Enter at the end hold: the last one can stand in the field', async () => {
    for (const keys of [['1', 'x'], ['\r', 'x'], ['1x'], ['n', 'o'], [arrow, arrow], ['1', 'x', '\r', 'y']]) {
      for (const options of [{ gapMs: 10, hookMs: 60 }, { toolMs: 1_500 }, { toolMs: 1_500, pollMs: 1_000 }]) holds(await asked(keys, options), JSON.stringify([keys, options]));
    }
    // Known as a key outside of the dialog when the hook was faster.
    holds(await asked(['1', 'x']), 'after the dialog');
    holds(await asked(['\x1b', 'x'], { gapMs: 10, hookMs: 60 }), 'Escape');
  });

  test('the hold of a key after the answer ends with their prompt, and with Send now', async () => {
    const sent = await ready();
    sent.program.toolMs = 1_000;
    sent.program.dialog();
    await sent.pass(500);
    sent.key('1');
    await sent.pass(100);
    sent.key('x');
    await sent.pass(3_000);
    assert.equal(sent.sender.hold('a'), 'typed');
    sent.program.endTurn();
    await sent.pass(100);
    sent.key('\r');
    await sent.pass(1_500);
    assert.deepEqual(sent.program.prompts, ['x']);
    assert.equal(sent.sender.hold('a'), undefined);

    const now = await asked(['1', 'x'], { toolMs: 1_500 });
    now.sender.sendNow('a');
    await now.pass(500);
    assert.deepEqual(now.program.prompts, ['the task', 'xtext of m1']);
    assert.equal(now.sender.hold('a'), undefined);
  });

  test('a paste is no answer: its text stays in the field, whatever comes after it', async () => {
    for (const keys of [[pasted('text')], [pasted('t')], [pasted('text'), '\r'], [pasted('text\r')]]) holds(await asked(keys), JSON.stringify(keys));
  });

  test('what was typed before the dialog holds as before', async () => {
    for (const keys of [['1'], ['\r'], [arrow, '\r']]) holds(await asked(keys, { before: 'abc' }), JSON.stringify(keys));
  });

  test('a message that was withheld for the dialog holds as before', async () => {
    for (const key of ['1', '\r', '\x1b']) {
      const s = await ready();
      s.send('m1');
      await s.pass(50);
      s.program.dialog();
      await s.pass(500);
      s.send('m2');
      s.key(key);
      await s.pass(500);
      if (s.program.screen === 'working') s.program.endTurn();
      await s.pass(20_000);
      assert.equal(s.sender.hold('a'), 'left', JSON.stringify(key));
      assert.deepEqual(s.data(), [pasted('text of m1')]);
      s.sender.sendNow('a');
      await s.pass(500);
      s.program.endTurn();
      await s.pass(500);
      assert.deepEqual(s.program.prompts, ['text of m1', 'text of m2']);
    }
  });

  test('a text left in the field, with Send now during the dialog: it goes out after an answer, and is held again after more keys', async () => {
    const left = async keys => {
      const s = await ready();
      s.send('m1');
      await s.pass(50);
      s.program.dialog();
      await s.pass(500);
      s.sender.sendNow('a');
      s.program.toolMs = 1_000;
      for (const key of keys) { s.key(key); await s.pass(50); }
      await s.pass(2_000);
      assert.equal(s.sender.hold('a'), keys.length === 1 || keys[0] === arrow ? undefined : 'left', JSON.stringify(keys));
      s.program.endTurn();
      await s.pass(5_000);
      assert.equal(s.program.emptyEnters, 0);
      return s;
    };
    for (const keys of [['1'], ['\r'], [arrow, '\r'], [arrow, arrow, '\r']]) assert.deepEqual((await left(keys)).program.prompts, ['text of m1']);
    // Sent by themselves, alone or with something behind it.
    const alone = await left(['1', '\r']);
    assert.deepEqual([alone.program.prompts, alone.messages, alone.sender.hold('a')], [['text of m1'], ['m1 withheld', 'm1 delivered'], undefined]);
    const more = await left(['1', ...'mine', '\r']);
    assert.deepEqual([more.program.prompts, more.data()], [['text of m1mine'], [pasted('text of m1')]]);

    // The turn ends before the keys behind the answer are told: the terminal host refuses the Enter, and the text is not known to stand there.
    const quick = await ready();
    quick.send('m1');
    await quick.pass(50);
    quick.program.dialog();
    await quick.pass(500);
    quick.sender.sendNow('a');
    quick.program.toolMs = 200;
    for (const key of ['1', ...'mine', '\r']) { quick.key(key); await quick.pass(5); }
    await quick.pass(300);
    quick.program.endTurn();
    await quick.pass(500);
    assert.deepEqual(quick.keptBack, ['\r']);
    assert.equal(quick.sender.hold('a'), 'left');
    quick.program.endTurn();
    await quick.pass(500);
    quick.sender.sendNow('a');
    await quick.pass(500);
    assert.deepEqual([quick.program.emptyEnters, quick.data()], [0, [pasted('text of m1')]]);
  });

  test('a terminal host that does not tell every key: each key holds, in a dialog too', async () => {
    for (const keys of [['1'], ['\r'], [arrow, '\r']]) holds(await asked(keys, { counts: false }), JSON.stringify(keys));
  });

  test('a key of the moment in which the question is reported is not known to be for it', async () => {
    const s = await ready();
    s.program.submit('the task');
    s.program.dialog();
    s.key('1');
    await s.pass(500);
    assert.equal(s.sender.hold('a'), 'typed');
  });

  test('two keys of one moment in two reports, the first of which looks like an answer alone', async () => {
    const s = await ready();
    s.program.toolMs = 3_000;
    s.program.dialog();
    await s.pass(500);
    s.key('1');
    s.key('x');
    await s.pass(2_000);
    s.program.endTurn();
    await s.pass(500);
    assert.equal(s.sender.hold('a'), 'typed');
    await s.restart();
    s.send('m1');
    await s.pass(20_000);
    assert.deepEqual([s.sender.hold('a'), s.writes], ['typed', []]);

    // The dialog was over for the daemon between the two reports.
    const late = await ready();
    late.program.toolMs = 200;
    late.program.dialog();
    await late.pass(500);
    late.busy(2_000);
    late.key('1');
    late.key('x');
    await late.pass(3_000);
    assert.equal(late.sender.hold('a'), 'typed');
    await late.restart();
    assert.equal(late.sender.hold('a'), 'typed');
  });

  test('the hold for a prompt that was put back is not lost by an older key that is told later', async () => {
    const h = byHand();
    const event = (at, name, state) => { h.said = { state, since: at }; h.sender.event('a', { at, event: name, prompt: 'x', hash: hash('x') }, h.said); h.sender.state('a', state); };
    const { time } = h.clock;
    event(time, 'UserPromptSubmit', 'working');
    await h.clock.pass(100);
    h.sender.typed('a', { at: time + 100, open: false, keys: [{ at: time + 100, open: false }] });
    // Typed ahead twice. The report of the second Enter and of the Escape is what makes the daemon read of all that came since.
    await h.clock.pass(900);
    h.found = () => {
      event(time + 300, 'Stop', 'idle');
      event(time + 320, 'UserPromptSubmit', 'working');
      event(time + 400, 'PermissionRequest', 'needs');
      event(time + 600, 'Interrupt', 'idle');
    };
    h.sender.typed('a', { at: time + 590, open: true, keys: [{ at: time + 200, open: false }, { at: time + 590, open: true }] });
    assert.equal(h.sender.hold('a'), 'typed');
  });

  test('a key that comes in one piece behind an Enter was not sent with it', async () => {
    const s = await ready();
    s.key('mine\rx');
    await s.pass(500);
    s.program.endTurn();
    s.send('m1');
    await s.pass(20_000);
    assert.deepEqual([s.program.prompts, s.program.field, s.sender.hold('a')], [['mine'], 'x', 'typed']);
    s.key('\r');
    await s.pass(1_500);
    s.program.endTurn();
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['mine', 'x', 'text of m1']);
  });

  test('one question after the other: an answer to each holds nothing when the events tell them apart, and holds when they do not', async () => {
    const h = byHand();
    const event = (name, state, detail) => { h.said = { state, since: h.clock.time, detail }; h.sender.event('a', { at: h.clock.time, event: name }, h.said); h.sender.state('a', state); };
    const key = async open => { await h.clock.pass(100); h.sender.typed('a', { at: h.clock.time, open, keys: [{ at: h.clock.time, open }] }); await h.clock.pass(100); };
    event('PermissionRequest', 'needs', 'Read a');
    await key(true);
    event('PostToolUse', 'needs', 'Read b');
    await key(true);
    event('PostToolUse', 'working');
    assert.equal(h.sender.hold('a'), undefined);

    event('PermissionRequest', 'needs', 'Read a');
    await key(true);
    // The second one is on the screen already, but the first tool still runs.
    await key(true);
    event('PostToolUse', 'needs', 'Read b');
    event('PostToolUse', 'working');
    assert.equal(h.sender.hold('a'), 'typed');

    // Asked while the first tool still runs: the text between the two answers stands in the field, and the Enter was for the second one.
    h.sender.sendNow('a');
    event('PermissionRequest', 'needs', 'Read a');
    await key(true);
    event('PermissionRequest', 'needs', 'Read a');
    await key(true);
    event('PostToolUse', 'working');
    assert.equal(h.sender.hold('a'), undefined, 'one key in each');
    event('PermissionRequest', 'needs', 'Read a');
    await key(true);
    await key(true);
    event('PermissionRequest', 'needs', 'Read a');
    await key(false);
    event('PostToolUse', 'working');
    assert.equal(h.sender.hold('a'), 'typed');

    // Another event during the question, as the notification some seconds later, does not begin a new count.
    h.sender.sendNow('a');
    event('PermissionRequest', 'needs', 'Read a');
    await key(true);
    event('Notification', 'needs', 'Read a');
    await key(true);
    event('PostToolUse', 'working');
    assert.equal(h.sender.hold('a'), 'typed');
  });

  test('an interrupt puts what was typed ahead back into the field: that holds, also after Send now', async () => {
    for (const sendNow of [false, true]) {
      const s = await ready();
      s.program.submit('the task');
      await s.pass(500);
      for (const key of 'mine\r') s.key(key);
      await s.pass(1_500);
      s.program.dialog();
      await s.pass(500);
      if (sendNow) s.sender.sendNow('a');
      s.send('m1');
      s.key('\x1b');
      await s.pass(20_000);
      assert.equal(s.program.field, 'mine');
      assert.equal(s.sender.hold('a'), 'typed', `Send now: ${sendNow}`);
      assert.deepEqual(s.writes, []);
    }
  });

  test('an Enter from before the end of a turn whose begin was not told is one for a prompt typed ahead', async () => {
    const h = byHand();
    const key = async open => { h.sender.typed('a', { at: h.clock.time, open, keys: [{ at: h.clock.time, open }] }); await h.clock.pass(100); };
    const event = async (name, state, since) => { h.said = { state, since }; h.sender.event('a', { at: h.clock.time, event: name, prompt: 'x', hash: hash('x') }, h.said); h.sender.state('a', state); await h.clock.pass(100); };
    await event('SessionStart', 'idle', h.clock.time);
    const { since } = h.said;
    for (const open of [true, false, true, false]) await key(open);
    await event('Stop', 'idle', since);
    await event('UserPromptSubmit', 'working', h.clock.time);
    await event('PermissionRequest', 'needs', h.clock.time);
    await key(true);
    await event('Interrupt', 'idle', h.clock.time);
    assert.equal(h.sender.hold('a'), 'typed', 'the second prompt is in the field again');
  });

  test('a daemon that starts later holds for it too', async () => {
    const s = await ready();
    s.program.submit('the task');
    await s.pass(500);
    for (const key of 'mine\r') s.key(key);
    await s.pass(1_500);
    s.program.dialog();
    await s.pass(500);
    s.sender.sendNow('a');
    s.send('m1');
    await s.restart();
    await s.pass(500);
    s.key('\x1b');
    await s.pass(20_000);
    assert.deepEqual([s.program.field, s.sender.hold('a'), s.writes], ['mine', 'typed', []]);

    // Of the Enter for that prompt the later one hears nothing, because an answer came after it.
    const other = await ready();
    other.program.submit('the task');
    await other.pass(500);
    for (const key of 'mine\r') other.key(key);
    await other.pass(1_500);
    other.program.dialog('one');
    await other.pass(500);
    other.key('\r');
    await other.pass(1_500);
    await other.restart();
    other.sender.sendNow('a');
    other.send('m1');
    other.program.dialog('two');
    await other.pass(500);
    other.key('\x1b');
    await other.pass(20_000);
    assert.deepEqual([other.program.field, other.sender.hold('a'), other.writes], ['mine', 'typed', []]);
  });

  test('what was typed ahead went out before a message of the daemon, and is gone with the terminal: nothing is put back', async () => {
    const s = await ready();
    s.program.submit('the task');
    await s.pass(500);
    for (const key of 'mine\r') s.key(key);
    await s.pass(1_500);
    s.program.endTurn();
    await s.pass(500);
    s.program.endTurn();
    s.send('m1');
    await s.pass(1_000);
    s.program.dialog();
    s.send('m2');
    await s.pass(500);
    s.key('\x1b');
    await s.pass(1_000);
    assert.deepEqual(s.program.prompts, ['the task', 'mine', 'text of m1', 'text of m2']);

    for (const key of 'mine\r') s.key(key);
    await s.pass(1_500);
    await s.terminal();
    s.program.submit('another task');
    s.program.dialog();
    s.send('m3');
    await s.pass(500);
    s.key('\x1b');
    await s.pass(1_000);
    assert.equal(s.program.prompts.at(-1), 'text of m3');
  });

  test('a dialog ends with the terminal, also when only its end is known: a key after it is for something else', async () => {
    const h = byHand();
    const known = state => { h.said = { state, since: h.clock.time }; };
    known('needs');
    h.sender.event('a', { at: h.clock.time, event: 'PermissionRequest' }, h.said);
    await h.clock.pass(1_000);
    known('stopped');
    h.sender.state('a', 'stopped');
    await h.clock.pass(1_000);
    h.sender.typed('a', { at: h.clock.time, open: true, keys: [{ at: h.clock.time, open: true }] });
    assert.equal(h.sender.hold('a'), 'typed');
  });

  test('typed ahead after the answer, sent by the CLI or put back by the next question', async () => {
    const s = await ready();
    s.program.toolMs = 1_000;
    s.program.submit('the task');
    s.program.dialog('one');
    await s.pass(500);
    for (const key of ['1', ...'mine', '\r']) { s.key(key); await s.pass(50); }
    await s.pass(2_000);
    assert.equal(s.sender.hold('a'), undefined, 'the field is empty');
    s.program.dialog('two');
    await s.pass(500);
    s.send('m1');
    s.key('\x1b');
    await s.pass(20_000);
    assert.equal(s.program.field, 'mine');
    assert.equal(s.sender.hold('a'), 'typed');
    assert.deepEqual(s.writes, []);
  });

  test('a prompt of theirs that went out is not put back: Escape in a dialog of its turn holds nothing', async () => {
    for (const gapMs of [0, 100, 400]) {
      const s = await ready();
      for (const key of 'mine\r') { s.key(key); await s.pass(gapMs); }
      await s.pass(3_000);
      s.program.dialog();
      await s.pass(500);
      s.send('m1');
      s.key('\x1b');
      await s.pass(2_000);
      assert.deepEqual(s.program.prompts, ['mine', 'text of m1'], `${gapMs}`);
    }
  });

  test('an answer that is told late, after the paste of the next message, still counts with the key behind it', async () => {
    const h = byHand();
    const told = (event, state) => { h.said = { state, since: h.clock.time }; h.sender.event('a', { at: h.clock.time, event }, h.said); h.sender.state('a', state); };
    told('PermissionRequest', 'needs');
    await h.clock.pass(100);
    const at = h.clock.time;
    await h.clock.pass(100);
    told('PostToolUse', 'working');
    told('Stop', 'idle');
    h.sender.send('a', { id: 'm1', text: 'one' });
    await h.clock.pass(50);
    h.sender.typed('a', { at: at + 1, open: true, keys: [{ at, open: true }, { at: at + 1, open: true }] });
    await h.clock.pass(20_000);
    assert.deepEqual([h.writes, h.messages], [[pasted('one')], ['m1 withheld']]);
  });

  test('a daemon that starts later, or connects again, does not hold for the answer; for a key after it, it does', async () => {
    const answered = await asked(['1']);
    await answered.restart();
    answered.program.endTurn();
    answered.send('m2');
    await answered.pass(1_000);
    assert.equal(answered.program.prompts.at(-1), 'text of m2');

    const open = await ready();
    open.program.toolMs = 5_000;
    open.program.dialog();
    await open.pass(500);
    open.key('1');
    await open.pass(100);
    open.again();
    assert.equal(open.sender.hold('a'), undefined, 'the same daemon has judged it already');
    await open.restart();
    assert.equal(open.sender.hold('a'), 'typed', 'whether a second key came after it is not known to this one');

    // The report of the key is what makes the daemon find the end of the turn.
    const found = await ready({ pollMs: 1_000 });
    found.program.submit('the task');
    await found.pass(1_500);
    found.program.endTurn();
    found.key('x');
    await found.pass(50);
    await found.restart();
    assert.equal(found.sender.hold('a'), 'typed');

    // The Enter that answered the dialog did not send what was pasted before it, whatever prompt comes next.
    const paste = await ready();
    paste.program.submit('the task');
    await paste.pass(500);
    for (const key of 'mine\r') paste.key(key);
    await paste.pass(1_500);
    paste.program.dialog();
    await paste.pass(500);
    paste.key(pasted('pp'));
    await paste.pass(100);
    paste.key('\r');
    await paste.pass(1_500);
    await paste.restart();
    paste.program.endTurn();
    await paste.pass(500);
    paste.program.endTurn();
    await paste.pass(500);
    assert.deepEqual([paste.program.prompts, paste.program.field, paste.sender.hold('a')], [['the task', 'mine'], 'pp', 'typed']);

    const more = await asked(['1', 'x'], { toolMs: 1_500 });
    await more.restart();
    await more.pass(500);
    holds(more);
  });
});

describe('text left in the field', () => {
  test('Send now sends it first and alone, by its Enter; the next message is a prompt of its own', async () => {
    const s = await ready();
    await withheld(s, 'm1');
    s.send('m2');
    await s.pass(20_000);
    assert.equal(s.program.field, 'text of m1');
    assert.deepEqual(s.data(), [pasted('text of m1')], 'by itself nothing goes out');
    s.sender.sendNow('a');
    assert.deepEqual(s.data().slice(1), ['\r']);
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['text of m1']);
    assert.equal(s.sender.hold('a'), undefined);
    s.program.endTurn();
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['text of m1', 'text of m2']);
    assert.deepEqual(s.messages, ['m1 withheld', 'm1 sent', 'm1 delivered', 'm2 sent', 'm2 delivered']);
    assert.deepEqual(s.data(), [pasted('text of m1'), '\r', pasted('text of m2'), '\r'], 'each text was pasted once');
  });

  test('the answer to a dialog that nothing was read of yet is no edit of the text that stands in the field', async () => {
    const s = await ready({ pollMs: 3_000 });
    s.send('m1');
    await s.pass(50);
    s.program.ownPrompt();
    await s.pass(4_000);
    assert.deepEqual(s.messages, ['m1 withheld']);
    s.program.dialog();
    await s.pass(500);
    assert.equal(s.observed.state, 'working', 'the dialog is not known');
    s.key('\r');
    await s.pass(4_000);
    s.program.endTurn();
    await s.pass(4_000);
    s.send('m2');
    s.sender.sendNow('a');
    await s.pass(4_000);
    assert.deepEqual(s.program.prompts, ['text of m1']);
  });

  test('Send now while the agent works or asks waits for the end of the turn, and its Enter is given up when a person takes the field', async () => {
    const s = await ready();
    s.send('m1');
    await s.pass(50);
    s.program.ownPrompt();
    await s.pass(50);
    s.send('m2');
    s.sender.sendNow('a');
    assert.equal(s.sender.hold('a'), undefined);
    await s.pass(5_000);
    assert.equal(s.writes.length, 1);
    s.key('\x15');
    for (const key of 'my own') s.key(key);
    await s.pass(2_000);
    s.program.endTurn();
    await s.pass(5_000);
    assert.equal(s.writes.length, 1, 'the person typed');
    s.key('\r');
    await s.pass(2_000);
    s.program.endTurn();
    await s.pass(2_000);
    assert.deepEqual(s.program.prompts, ['my own', 'text of m2']);
    assert.deepEqual(s.messages, ['m1 withheld', 'm2 sent', 'm2 delivered']);
  });

  test('when a person edited the field, or the paste failed, Send now is their word: no Enter alone, the next message is pasted', async () => {
    const edited = await ready();
    await withheld(edited, 'm1');
    edited.key('\x15');
    await edited.pass(2_000);
    edited.sender.sendNow('a');
    await edited.pass(2_000);
    assert.equal(edited.writes.length, 1, 'nothing waits, so no key: the field may be empty');
    edited.send('m2');
    await edited.pass(2_000);
    assert.deepEqual(edited.program.prompts, ['text of m2']);

    const failed = await ready();
    failed.refuse = 'The pty host is not connected.';
    failed.send('m1');
    await failed.pass(2_000);
    assert.deepEqual(failed.messages, ['m1 withheld']);
    assert.equal(failed.sender.hold('a'), 'left');
    failed.refuse = undefined;
    failed.sender.sendNow('a');
    failed.send('m2');
    await failed.pass(2_000);
    assert.deepEqual(failed.program.prompts, ['text of m2']);
    assert.equal(failed.program.emptyEnters, 0);
    assert.ok(!failed.logs.join().includes('text of'));
  });

  test('a person sends it: it counts as delivered, and the hold ends', async () => {
    const s = await ready();
    await withheld(s, 'm1');
    s.key('\r');
    await s.pass(2_000);
    assert.deepEqual(s.program.prompts, ['text of m1']);
    assert.deepEqual(s.messages, ['m1 withheld', 'm1 delivered']);
    assert.equal(s.sender.hold('a'), undefined);
  });

  test('another prompt ends the hold; an interrupt does not, because the text still stands there, and is sent first', async () => {
    const other = await ready();
    await withheld(other, 'm1');
    for (const key of ' and more\r') other.key(key);
    await other.pass(2_000);
    assert.equal(other.sender.hold('a'), undefined);
    assert.deepEqual(other.messages, ['m1 withheld']);

    const s = await ready();
    s.send('m1');
    await s.pass(50);
    s.program.dialog();
    await s.pass(500);
    s.key('\x1b');
    await s.pass(500);
    s.send('m2');
    await s.pass(20_000);
    assert.equal(s.sender.hold('a'), 'left');
    assert.deepEqual(s.data(), [pasted('text of m1')]);
    s.sender.sendNow('a');
    await s.pass(500);
    s.program.endTurn();
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['text of m1', 'text of m2']);
  });

  test('a paste that is never confirmed is given up; a late confirmation changes nothing', async () => {
    const s = await ready({ writeMs: Infinity });
    s.send('m1');
    await s.pass(deliveryMs - 1);
    assert.deepEqual(s.messages, []);
    await s.pass(1);
    assert.deepEqual(s.messages, ['m1 withheld']);
    const late = await ready({ writeMs: deliveryMs + 500 });
    late.send('m1');
    await late.pass(60_000);
    assert.deepEqual(late.messages, ['m1 withheld']);
    assert.equal(late.writes.length, 1);
  });
});

describe('delivered or not', () => {
  test('without its prompt a message is not delivered after 10 s, the agent is held, and it is never sent again', async () => {
    const s = await ready();
    s.program.swallow = 1;
    s.send('m1');
    s.send('m2');
    await s.pass(settleMs + deliveryMs - 1);
    assert.deepEqual(s.messages, ['m1 sent']);
    await s.pass(1);
    assert.deepEqual(s.messages, ['m1 sent', 'm1 notDelivered']);
    assert.equal(s.sender.hold('a'), 'left');
    await s.pass(600_000);
    assert.deepEqual(s.data(), [pasted('text of m1'), '\r']);
    // The person looks and sends it in the terminal.
    s.key('\r');
    await s.pass(2_000);
    assert.deepEqual(s.messages, ['m1 sent', 'm1 notDelivered', 'm1 delivered']);
    s.program.endTurn();
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['text of m1', 'text of m2']);
  });

  test('an Enter that could not be written is waited for all the same, and not written again', async () => {
    const s = await ready();
    s.send('m1');
    await s.pass(settleMs - 1);
    s.refuse = 'The control connection closed.';
    await s.pass(1);
    s.refuse = undefined;
    await s.pass(60_000);
    assert.deepEqual(s.messages, ['m1 sent', 'm1 notDelivered']);
    assert.deepEqual([s.writes.length, s.tries], [1, 2]);
  });

  test('the prompt is looked for once more at the end of the 10 s, and one that comes later still counts', async () => {
    const last = await ready({ pollMs: 60_000 });
    last.send('m1');
    await last.pass(settleMs + deliveryMs);
    assert.deepEqual(last.messages, ['m1 sent', 'm1 delivered']);

    const turn = await ready({ pollMs: 60_000 });
    turn.send('m1');
    turn.send('m2');
    await turn.pass(5_000);
    turn.program.endTurn();
    await turn.pass(settleMs + deliveryMs - 5_000);
    assert.equal(turn.data().at(-1), pasted('text of m2'), 'the look found the end of the turn too, so the next one goes out');

    const late = await ready({ hookMs: 15_000, pollMs: 100 });
    late.send('m1');
    late.send('m2');
    await late.pass(12_000);
    assert.deepEqual(late.messages, ['m1 sent', 'm1 notDelivered']);
    assert.equal(late.sender.hold('a'), 'left');
    await late.pass(5_000);
    assert.deepEqual(late.messages, ['m1 sent', 'm1 notDelivered', 'm1 delivered']);
    assert.equal(late.sender.hold('a'), undefined);
    late.program.endTurn();
    await late.pass(16_000);
    assert.equal(late.program.prompts.at(-1), 'text of m2');
  });

  test('in the 10 s: a dialog, the end of a turn, an interrupt, and a prompt of the CLI itself neither deliver it nor let the next one go', async () => {
    const happenings = {
      dialog: s => s.program.dialog(),
      turn: s => { s.program.ownPrompt(); s.clock.after(100, () => s.program.endTurn()); },
      interrupt: s => { s.program.ownPrompt(); s.clock.after(100, () => s.program.key('\x1b', 'someone')); }
    };
    for (const [name, happen] of Object.entries(happenings)) {
      const s = await ready();
      s.program.swallow = 1;
      s.send('m1');
      s.send('m2');
      await s.pass(settleMs + 100);
      happen(s);
      await s.pass(60_000);
      assert.deepEqual(s.messages, ['m1 sent', 'm1 notDelivered'], name);
      assert.equal(s.writes.length, 2, name);
      assert.equal(s.sender.hold('a'), 'left', name);
    }
  });

  test('in the 10 s another prompt from the field: not delivered, but nothing is left there, so the next one goes out', async () => {
    const s = await ready();
    s.program.swallow = 1;
    s.send('m1');
    s.send('m2');
    await s.pass(settleMs + 100);
    s.key(' and this');
    s.key('\r');
    await s.pass(2_000);
    assert.deepEqual(s.program.prompts, ['text of m1 and this']);
    s.program.endTurn();
    await s.pass(5_000);
    assert.equal(s.writes.length, 2, 'the first one is still on its way');
    await s.pass(5_000);
    assert.deepEqual(s.messages, ['m1 sent', 'm1 notDelivered', 'm2 sent', 'm2 delivered']);
    assert.deepEqual(s.program.prompts, ['text of m1 and this', 'text of m2']);
  });

  test('a key after the Enter stands in the field, also when the hook of the prompt reports later than the key', async () => {
    const s = await ready({ hookMs: 300 });
    s.send('m1');
    s.send('m2');
    await s.pass(settleMs + 100);
    s.key('x');
    await s.pass(2_000);
    assert.deepEqual(s.messages, ['m1 sent', 'm1 delivered']);
    s.program.endTurn();
    await s.pass(20_000);
    assert.equal(s.sender.hold('a'), 'typed');
    assert.deepEqual(s.program.prompts, ['text of m1']);
  });
});

describe('the hooks are silent', () => {
  /** A message was sent, its turn opened a dialog, and nobody reported any of it. */
  async function silent(options) {
    const s = await ready(options);
    s.program.muted = true;
    s.send('m1');
    s.send('m2');
    s.clock.after(settleMs + 500, () => s.program.dialog());
    await s.pass(settleMs + deliveryMs);
    assert.deepEqual([s.observed.state, s.program.screen], ['idle', 'dialog']);
    return s;
  }

  test('nothing heard since the Enter of an overdue message: no key any more, by Send now neither, until an event from after it', async () => {
    const s = await silent();
    assert.deepEqual(s.messages, ['m1 sent', 'm1 notDelivered']);
    assert.equal(s.sender.silent('a'), true);
    assert.deepEqual(s.silences, [true]);
    for (let time = 0; time < 5; time++) {
      s.sender.sendNow('a');
      await s.pass(20_000);
    }
    assert.deepEqual(s.data(), [pasted('text of m1'), '\r']);
    assert.deepEqual(s.program.keys.dialog, []);
    assert.equal(s.sender.hold('a'), 'left', 'their word is not kept for later either');
    // One from before the Enter that was only written late is no sign of life.
    s.program.lines.push({ at: s.writes[1].at - 1, event: 'Notification' });
    await s.pass(100);
    assert.equal(s.sender.silent('a'), true);
    s.program.muted = false;
    s.key('\r');
    await s.pass(2_000);
    assert.equal(s.sender.silent('a'), false, 'the hook of the tool was heard');
    assert.deepEqual(s.silences, [true, false]);
    s.program.endTurn();
    await s.pass(2_000);
    s.sender.sendNow('a');
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['text of m1', 'text of m2']);
    assert.deepEqual(s.violations, []);
  });

  test('it is over with whatever is heard, with a look at the moment of Send now, and with the terminal', async () => {
    const other = await silent({ pollMs: 60_000 });
    other.program.muted = false;
    other.program.key('\x1b', 'someone');
    assert.equal(other.sender.silent('a'), true, 'not read yet');
    other.sender.sendNow('a');
    assert.equal(other.sender.silent('a'), false);
    assert.equal(other.data().at(-1), pasted('text of m2'));

    const ended = await silent();
    ended.sender.state('a', 'stopped');
    assert.equal(ended.sender.silent('a'), false, 'the terminal closed, and no hook told of it');

    const heard = await ready();
    heard.program.swallow = 1;
    heard.send('m1');
    await heard.pass(settleMs + 100);
    heard.program.ownPrompt();
    await heard.pass(20_000);
    assert.deepEqual(heard.messages, ['m1 sent', 'm1 notDelivered']);
    assert.deepEqual(heard.silences, [], 'something was heard in the 10 s');
    assert.equal(heard.sender.silent('b'), false);
  });

  test('an Enter of the person in that time answered the dialog, unless a prompt is what came of it', async () => {
    const s = await silent();
    s.key('abc');
    await s.pass(2_000);
    s.key('\r');
    s.program.muted = false;
    s.program.report('PostToolUse');
    await s.pass(1_000);
    // Typed ahead some time before, and sent by the CLI now.
    s.program.submit('typed ahead');
    await s.pass(500);
    s.program.endTurn();
    await s.pass(20_000);
    assert.equal(s.sender.hold('a'), 'left');
    assert.equal(s.writes.length, 2);
  });

  test('a daemon that starts later knows it too, and does not take the dialog for an idle agent', async () => {
    for (const crash of [false, true]) {
      const s = await silent();
      await s.restart({ crash });
      assert.equal(s.sender.silent('a'), true);
      assert.equal(s.sender.hold('a'), 'left');
      s.sender.sendNow('a');
      await s.pass(20_000);
      assert.equal(s.writes.length, 2);
      s.program.muted = false;
      s.key('1');
      await s.pass(2_000);
      assert.equal(s.sender.silent('a'), false);
    }
  });
});

describe('a daemon that starts later', () => {
  test('what a person sent is no hold, what they typed since is', async () => {
    const s = await ready({ hookMs: 20 });
    for (const key of 'hello\r') { s.key(key); await s.pass(30); }
    await s.pass(2_000);
    s.program.endTurn();
    await s.pass(2_000);
    assert.equal(s.sender.hold('a'), undefined);
    await s.restart({ downMs: 500 });
    assert.equal(s.sender.hold('a'), undefined, 'the prompt after their Enter is in the file of the events');
    s.send('m1');
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['hello', 'text of m1']);

    const typing = await ready();
    for (const key of 'hello\ra') { typing.key(key); await typing.pass(30); }
    typing.program.endTurn();
    await typing.pass(2_000);
    await typing.restart();
    typing.send('m1');
    await typing.pass(20_000);
    assert.equal(typing.sender.hold('a'), 'typed');
    assert.deepEqual(typing.writes, []);
  });

  test('keys typed while no daemon ran hold, and the prompt they were sent with ends it, whether it came before the start or after it', async () => {
    const s = await ready();
    const down = s.restart({ downMs: 1_000 });
    s.key('half');
    await down;
    assert.equal(s.sender.hold('a'), 'typed');
    s.key('\r');
    await s.pass(2_000);
    assert.equal(s.sender.hold('a'), undefined);
    s.program.endTurn();
    await s.pass(100);
    const again = s.restart({ downMs: 1_000 });
    s.key('whole');
    s.key('\r');
    await again;
    assert.equal(s.sender.hold('a'), undefined);
  });

  test('a stop or a crash at any moment of a message: it is pasted once, and Send now sends what stands in the field', async () => {
    for (const crash of [false, true]) {
      for (const at of [0, 10, 29, 31, 100, 30 + settleMs - 1]) {
        const s = await ready({ writeMs: 30 });
        s.send('m1');
        s.send('m2');
        await s.pass(at);
        await s.restart({ crash, downMs: 700 });
        const context = `${crash ? 'crash' : 'stop'} after ${at} ms`;
        assert.deepEqual(s.messages, ['m1 withheld'], context);
        assert.equal(s.sender.hold('a'), 'left', context);
        await s.pass(20_000);
        assert.equal(s.writes.length, 1, context);
        s.sender.sendNow('a');
        await s.pass(500);
        assert.deepEqual(s.program.prompts, ['text of m1'], context);
        s.program.endTurn();
        await s.pass(500);
        assert.deepEqual(s.program.prompts, ['text of m1', 'text of m2'], context);
        assert.deepEqual(s.messages, ['m1 withheld', 'm1 sent', 'm1 delivered', 'm2 sent', 'm2 delivered'], context);
      }
    }
  });

  test('a message whose Enter was pressed is not typed again, also when nobody wrote down that it was', async () => {
    for (const [hookMs, told] of [[5, 'm1 delivered'], [1_500, 'm1 notDelivered']]) {
      const s = await ready({ hookMs });
      s.send('m1');
      await s.pass(settleMs);
      s.tasks.set('m1', 'text of m1');
      s.messages.length = 0;
      await s.restart({ crash: true, downMs: 1_000 });
      assert.deepEqual(s.messages, [told]);
      await s.pass(5_000);
      assert.equal(s.messages.at(-1), 'm1 delivered');
      assert.deepEqual([s.sender.hold('a'), s.sender.silent('a')], [undefined, false]);
      s.program.endTurn();
      await s.pass(3_000);
      s.send('m2');
      await s.pass(500);
      assert.deepEqual(s.program.prompts, ['text of m1', 'text of m2']);
    }
  });

  test('a text of the daemon before it that was withheld for a dialog still stands there after the answer', async () => {
    const s = await ready();
    s.send('m1');
    await s.pass(50);
    s.program.dialog();
    await s.pass(500);
    s.send('m2');
    await s.restart();
    s.key('\r');
    await s.pass(500);
    s.program.endTurn();
    await s.pass(500);
    assert.equal(s.sender.hold('a'), 'left');
    s.sender.sendNow('a');
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['text of m1']);
  });

  test('a prompt that is told and is another one does not take away what a daemon before it left', async () => {
    const s = await ready();
    s.program.swallow = 1;
    s.send('m1');
    await s.pass(settleMs + 10);
    await s.restart();
    s.program.submit('typed ahead');
    await s.pass(500);
    s.program.endTurn();
    await s.pass(500);
    assert.deepEqual([s.sender.hold('a'), s.sender.silent('a')], ['left', false]);
  });

  test('a new connection to the same terminal host tells a daemon nothing that it does not know better', async () => {
    const s = await ready();
    s.send('m1');
    await s.pass(settleMs + 50);
    s.program.endTurn();
    await s.pass(50);
    s.sender.typed('a', { at: 0, open: false, message: { id: 'm1', hashes: [], at: s.writes[0].at, enteredAt: s.writes[1].at } });
    s.sender.typed('a', { at: 0, open: false, message: { id: 'm0', hashes: [], at: 1 } });
    assert.deepEqual([s.sender.hold('a'), s.sender.silent('a')], [undefined, false]);
  });
});

describe('a busy daemon', () => {
  test('a key that waits in the socket while the time of the Enter comes: the terminal host does not press it, and the message is withheld', async () => {
    for (const keys of ['please do not se', '\x15', '\r']) {
      const s = await ready({ hookMs: 500 });
      s.send('m1');
      s.send('m2');
      await s.pass(1);
      s.busy(400);
      await s.pass(60);
      s.key(keys);
      await s.pass(1_000);
      assert.deepEqual(s.data(), [pasted('text of m1')], keys);
      assert.deepEqual(s.keptBack, ['\r'], keys);
      assert.deepEqual(s.program.byDaemon, []);
      if (keys === '\r') {
        assert.deepEqual(s.messages, ['m1 sent', 'm1 withheld', 'm1 delivered'], 'the person sent it');
        continue;
      }
      assert.deepEqual(s.messages, ['m1 sent', 'm1 withheld']);
      assert.equal(s.sender.hold('a'), 'left');
      s.key('\x15');
      await s.pass(20_000);
      assert.equal(s.writes.length, 1);
      s.sender.sendNow('a');
      await s.pass(500);
      assert.deepEqual(s.program.prompts, ['text of m2'], 'no Enter alone: they edited it');
    }
  });

  test('a key that waits in the socket when a message is to be pasted: it is not pasted behind that text, and waits', async () => {
    const s = await ready();
    s.busy(400);
    await s.pass(60);
    s.key('half a sent');
    s.send('m1');
    s.send('m2');
    await s.pass(20_000);
    assert.deepEqual(s.keptBack, [pasted('text of m1')]);
    assert.deepEqual([s.writes, s.messages], [[], []]);
    assert.equal(s.sender.hold('a'), 'typed');
    s.key('\r');
    await s.pass(2_000);
    for (let turn = 0; turn < 3; turn++) { s.program.endTurn(); await s.pass(500); }
    assert.deepEqual(s.program.prompts, ['half a sent', 'text of m1', 'text of m2']);
  });

  test('taken back in the moment in which its paste is refused, it does not wait any more', async () => {
    const s = await ready({ writeMs: 20 });
    s.busy(100);
    await s.pass(50);
    s.key('x');
    s.send('m1');
    assert.equal(s.sender.drop('a', 'm1'), false, 'it can have been typed');
    await s.pass(1_000);
    assert.deepEqual(s.messages, ['m1 notDelivered']);
    s.sender.sendNow('a');
    await s.pass(1_000);
    assert.deepEqual(s.writes, []);
  });

  test('Send now is read before the key they pressed ahead of it: no Enter for a text they edited, and the next message goes out', async () => {
    for (const busy of [100, 400]) {
      const s = await ready();
      s.send('m1');
      s.send('m2');
      await s.pass(1);
      s.busy(busy);
      await s.pass(10);
      s.key('\x15');
      await s.pass(10);
      await s.sendNow(true);
      await s.pass(1_000);
      assert.equal(s.program.emptyEnters, 0);
      assert.deepEqual(s.program.prompts, ['text of m2'], `${busy} ms`);
      assert.deepEqual(s.keptBack, busy === 400 ? ['\r'] : []);
      assert.equal(s.sender.hold('a'), undefined);
    }
  });

  test('a whole turn of the person while it was busy: the refused paste goes out as soon as their keys are known', async () => {
    const s = await ready();
    s.busy(400);
    s.key('hi\r');
    await s.pass(100);
    s.program.endTurn();
    await s.pass(100);
    s.send('m1');
    await s.pass(1_000);
    assert.deepEqual(s.keptBack, [pasted('text of m1')]);
    assert.deepEqual(s.program.prompts, ['hi', 'text of m1']);
  });

  test('the Enter of Send now is refused too for a key after it, and not for the answers before it', async () => {
    const s = await ready();
    await withheld(s, 'm1');
    s.busy(300);
    await s.pass(20);
    s.key(' and this');
    s.clock.time -= 10;
    s.sender.sendNow('a');
    s.clock.time += 10;
    await s.pass(2_000);
    assert.deepEqual(s.keptBack, ['\r']);
    assert.equal(s.messages.at(-1), 'm1 withheld');
    assert.deepEqual(s.program.prompts, []);
    assert.equal(s.sender.hold('a'), 'left');
  });
});

describe('the terminal begins', () => {
  test('keys from before the start of the session, such as the answer whether to trust the folder, hold nothing', async () => {
    for (const type of ['startup', 'resume', 'clear']) {
      for (const late of [false, true]) {
        const s = stage({ idle: false, hookMs: 20 });
        // The question takes the keys.
        s.program.screen = 'stopped';
        s.send('m1');
        s.key('1');
        await s.pass(100);
        s.key('\r');
        assert.equal(s.sender.hold('a'), 'typed');
        if (!late) await s.pass(2_000);
        s.program.start(type);
        await s.pass(3_000);
        assert.equal(s.sender.hold('a'), type === 'clear' ? 'typed' : undefined, type);
        assert.deepEqual(s.program.prompts, type === 'clear' ? [] : ['text of m1']);
      }
    }
  });

  test('what a message left in the terminal before does not stand in the next one, also when only the start of that one is told', async () => {
    const start = async h => {
      await h.clock.pass(100);
      h.said = { state: 'idle', since: h.clock.time };
      h.sender.event('a', { at: h.clock.time, event: 'SessionStart', type: 'startup' });
      await h.clock.pass(deliveryMs);
      assert.equal(h.sender.hold('a'), undefined);
      h.sender.sendNow('a');
      await h.clock.pass(1_000);
    };
    const pasting = byHand();
    pasting.sender.send('a', { id: 'm1', text: 'one' });
    await start(pasting);
    assert.deepEqual([pasting.writes, pasting.messages], [[pasted('one')], ['m1 withheld']]);

    const left = byHand();
    left.sender.send('a', { id: 'm1', text: 'one' });
    await left.clock.pass(50);
    left.sender.state('a', 'needs');
    assert.equal(left.sender.hold('a'), 'left');
    await start(left);
    assert.deepEqual([left.writes, left.messages], [[pasted('one')], ['m1 withheld']]);

    const entered = byHand();
    entered.sender.send('a', { id: 'm1', text: 'one' });
    await entered.clock.pass(settleMs);
    await start(entered);
    assert.deepEqual([entered.writes.length, entered.messages], [2, ['m1 sent', 'm1 notDelivered']]);
  });

  test('the end of the terminal is read late: a key in the next one still holds', async () => {
    const s = await ready({ hookMs: 5 });
    s.busy(2_000);
    s.program.stop();
    await s.pass(500);
    s.program.start();
    await s.pass(500);
    s.key('x');
    await s.pass(10);
    s.send('m1');
    await s.pass(20_000);
    assert.equal(s.sender.hold('a'), 'typed');
    assert.deepEqual(s.program.prompts, []);
  });

  test('a key after it does', async () => {
    const s = stage({ idle: false, hookMs: 20 });
    s.key('\r');
    await s.pass(500);
    s.program.start();
    await s.pass(21);
    s.key('x');
    s.send('m1');
    await s.pass(20_000);
    assert.equal(s.sender.hold('a'), 'typed');
    assert.deepEqual(s.writes, []);
  });
});

describe('the terminal ends', () => {
  test('messages wait for the next start of the agent, whose field is empty, and nothing is written in between', async () => {
    const s = await ready();
    s.key('half');
    s.send('m1');
    s.program.stop();
    await s.pass(60_000);
    assert.deepEqual(s.writes, []);
    assert.deepEqual(s.messages, []);
    assert.equal(s.sender.hold('a'), undefined);
    s.program.start();
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['text of m1']);
  });

  test('during the 10 s: the prompt may still be found, otherwise it is not delivered; the new terminal is not held', async () => {
    const s = await ready();
    s.program.swallow = 1;
    s.send('m1');
    s.send('m2');
    await s.pass(settleMs + 100);
    s.program.stop();
    await s.pass(1_000);
    s.program.start();
    await s.pass(1_000);
    assert.equal(s.writes.length, 2);
    await s.pass(10_000);
    assert.deepEqual(s.messages, ['m1 sent', 'm1 notDelivered', 'm2 sent', 'm2 delivered']);
    assert.deepEqual(s.program.prompts, ['text of m2']);
  });

  test('a forgotten agent and a disposed sender write and tell nothing more, at whatever moment', async () => {
    for (const end of ['forget', 'dispose']) {
      for (const at of [0, 10, 100, settleMs + 40, settleMs + 1_000]) {
        const s = await ready({ writeMs: 20 });
        s.program.swallow = 1;
        s.send('m1');
        s.send('m2');
        await s.pass(at);
        const writes = s.writes.length, messages = [...s.messages];
        if (end === 'forget') s.sender.forget('a');
        else s.sender.dispose();
        // The next daemon must not paste it again.
        if (end === 'dispose' && writes === 1) messages.push('m1 withheld');
        assert.deepEqual(s.messages, messages);
        if (end === 'dispose') { s.sender.send('a', { id: 'm3', text: 'late' }); s.sender.sendNow('a'); }
        await s.pass(60_000);
        assert.equal(s.writes.length, writes, `${end} after ${at} ms`);
        assert.deepEqual(s.messages, messages);
      }
    }
  });

  test('the prompt is known with and without the blanks around it, whichever the hash keeps', async () => {
    for (const [text, prompt] of [['read @file', 'read @file'], ['read @file', 'read @file '], ['  one ', 'one'], ['  one ', '  one'], ['one', 'one, two']]) {
      const clock = new Clock();
      const messages = [];
      const exact = value => createHash('sha256').update(value).digest('hex');
      const said = () => ({ state: 'idle', since: 1 });
      const sender = new AgentSender({
        write: async () => {}, events: { refresh: said, observed: said }, hash: exact, reportsTyping: () => true, log: () => {},
        now: () => clock.time, after: (ms, run) => clock.after(ms, run)
      });
      sender.onMessage = (_agent, _id, state) => messages.push(state);
      sender.send('a', { id: 'm1', text });
      await clock.pass(settleMs);
      sender.event('a', { at: clock.time, event: 'UserPromptSubmit', prompt, hash: exact(prompt) });
      assert.deepEqual(messages, prompt === 'one, two' ? ['sent'] : ['sent', 'delivered'], JSON.stringify([text, prompt]));
      sender.event('a', { at: clock.time, event: 'UserPromptSubmit' });
      assert.equal(messages.length, prompt === 'one, two' ? 1 : 2, 'a prompt without a hash proves nothing');
    }
  });

  test('it relies on no order between what a look returns, what it calls, and what it had said before', async () => {
    const again = byHand();
    again.sender.send('a', { id: 'm1', text: 'one' });
    await again.clock.pass(50);
    again.said = { state: 'idle', since: 2 };
    await again.clock.pass(settleMs);
    assert.deepEqual([again.writes, again.messages], [[pasted('one')], ['m1 withheld']], 'idle again is another idle, also when nobody told of the time between');

    const told = byHand();
    told.sender.send('a', { id: 'm1', text: 'one' });
    await told.clock.pass(50);
    told.sender.state('a', 'needs');
    await told.clock.pass(settleMs);
    assert.deepEqual([told.writes, told.messages], [[pasted('one')], ['m1 withheld']], 'told of a dialog, while the reader still answers idle');

    const early = byHand();
    early.sender.onMessage = (_agent, _id, state) => { if (state === 'delivered') early.sender.send('a', { id: 'm2', text: 'two' }); };
    early.sender.send('a', { id: 'm1', text: 'one' });
    await early.clock.pass(settleMs);
    early.prompt('one');
    await early.clock.pass(1_000);
    assert.equal(early.writes.length, 2, 'the prompt was told of, while the reader still answers with the idle from before it');
    early.said = { state: 'idle', since: 3 };
    early.sender.state('a', 'idle');
    assert.equal(early.writes[2], pasted('two'));

    const within = byHand();
    within.sender.send('a', { id: 'm1', text: 'one' });
    within.sender.send('a', { id: 'm2', text: 'two' });
    await within.clock.pass(50);
    within.found = () => { within.prompt('one'); within.said = { state: 'idle', since: 4 }; within.sender.state('a', 'idle'); };
    await within.clock.pass(settleMs);
    assert.deepEqual(within.messages, ['m1 delivered']);
    assert.deepEqual(within.writes, [pasted('one'), pasted('two')], 'a whole turn within one look');

    // The hook of the prompt is slower than the whole turn: its end begins a new idle time, and after the prompt no state is told any more.
    for (const [state, since, typed] of [['idle', 5, true], ['idle', 1, false], ['working', 5, false], ['needs', 5, false], ['limit', 5, false], ['unknown', 5, false]]) {
      for (const looked of [false, true]) {
        const over = byHand();
        over.sender.send('a', { id: 'm1', text: 'one' });
        over.sender.send('a', { id: 'm2', text: 'two' });
        await over.clock.pass(settleMs);
        over.said = { state, since };
        over.sender.state('a', state);
        assert.equal(over.writes.length, 2, 'the first one is still on its way');
        if (looked) {
          over.found = () => over.prompt('one');
          await over.clock.pass(deliveryMs);
        } else over.prompt('one');
        assert.deepEqual(over.messages, ['m1 sent', 'm1 delivered']);
        assert.deepEqual(over.writes.slice(2), typed ? [pasted('two')] : [], `${state} since ${since}, ${looked ? 'found by the last look' : 'told'}`);
      }
    }
  });

  test('two agents do not wait for each other', async () => {
    const clock = new Clock();
    const states = { a: { state: 'working', since: 1 }, b: { state: 'idle', since: 1 } };
    const writes = [];
    const sender = new AgentSender({
      write: async (agent, data) => { writes.push([agent, data]); }, events: { refresh: agent => states[agent], observed: agent => states[agent] },
      hash, reportsTyping: () => true, log: () => {}, now: () => clock.time, after: (ms, run) => clock.after(ms, run)
    });
    sender.send('a', { id: 'm1', text: 'for a' });
    sender.send('b', { id: 'm2', text: 'for b' });
    sender.typed('a');
    await clock.pass(settleMs);
    assert.deepEqual(writes, [['b', pasted('for b')], ['b', '\r']]);
    assert.equal(sender.hold('a'), 'typed');
    assert.equal(sender.hold('b'), undefined);
  });
});

/** The same numbers for the same seed (mulberry32). */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('over many orders of events: no key outside idle as far as the events said, never two messages in one prompt, never one twice, and nothing gets stuck', { timeout: 60_000 }, async t => {
  // More of them with SEEDS=5000, after a change of the rules.
  const seeds = Number(process.env.SEEDS ?? 250);
  const totals = { prompts: 0, withheld: 0, notDelivered: 0, delivered: 0, accidents: 0, sendNow: 0, silent: 0, unheard: 0, keptBack: 0, restarts: 0, checks: 0 };
  for (let seed = 1; seed <= seeds; seed++) {
    const roll = random(seed);
    const pick = list => list[Math.floor(roll() * list.length)];
    const s = await ready({ hookMs: pick([0, 5, 20, 60]), pollMs: pick([20, 100, 1_000]), writeMs: pick([0, 3, 90]), arriveMs: pick([0, 0, 2]), stateFirst: roll() < 0.5 });
    const { program } = s;
    const state = id => s.messages.findLast(item => item.startsWith(`${id} `))?.split(' ')[1] ?? 'waiting';
    const inField = () => [...program.field.matchAll(/<(m\d+)>/g)].map(match => match[1]);
    /** Whether text of the person stands in the field, which the CLI also puts back there from its queue. */
    const own = () => !!s.data().reduce((rest, data) => rest.replace(data.slice(6, -6), ''), program.field).trim();
    let count = 0;
    const context = () => `seed ${seed}: ${JSON.stringify({ messages: s.messages, prompts: program.prompts, writes: s.data(), field: program.field, screen: program.screen })}`;
    const type = async text => { for (const key of text) { s.key(key); await s.pass(Math.floor(roll() * 120)); } };
    // They look at the field before they press it, unless all that can stand there is a message that was withheld and that they did not touch.
    const sendNow = async () => {
      if (own() || program.lost || program.touched || inField().some(id => state(id) !== 'withheld')) {
        if (program.screen === 'dialog') return;
        program.lost = false;
        s.key('\x15');
        await s.pass(100);
      }
      totals.sendNow++;
      await s.sendNow(roll() < 0.5);
    };
    // Nobody reads a dialog faster than its hook reports it.
    const answer = async key => { await s.pass(300); if (program.screen === 'dialog') s.key(key); await s.pass(1_200); };
    const actions = {
      send: () => { const id = `m${++count}`; s.send(id, `<${id}> ${pick(['do it', 'two\nlines', 'read @file', 'C:\\x\\', 'y', '1', 'a\x1b[201~\rb'])}`); },
      type: async () => { if (program.screen !== 'dialog') await type(pick(['abc', 'x'])); },
      prompt: async () => { if (program.screen !== 'dialog') await type('mine'); if (program.screen !== 'dialog') { s.key('\r'); await s.pass(100); } },
      answer: async () => { if (program.screen === 'dialog') await answer(pick(['\r', '1', '\x1b'])); },
      // More than an answer: they choose with an arrow, go on typing before anything tells that the dialog is closed, or paste.
      answers: async () => {
        if (program.screen !== 'dialog') return;
        program.toolMs = pick([0, 0, 300, 4_000]);
        await s.pass(300);
        const keys = pick([['\x1b[B', '\r'], ['\x1b[B'], ['1', 'x'], ['1', ...'mine', '\r'], ['1', ...'mine', '\r', 'x'], [...'no', '\r'], ['q'], [pasted('pp')], [pasted('pp'), '\r'], ['\x1b', 'x']]);
        for (const key of keys) { s.key(key); await s.pass(pick([0, 5, 40, 200])); }
      },
      dialog: () => { if (program.screen !== 'stopped' && program.screen !== 'dialog') program.dialog(); },
      end: () => { if (program.screen === 'working') program.endTurn(); },
      own: () => { if (program.screen === 'idle') program.ownPrompt(); },
      limit: () => { if (program.screen === 'working' && roll() < 0.2) program.limit(); },
      swallow: () => { if (roll() < 0.2) program.swallow = 1; },
      drop: () => { if (count) s.drop(`m${count}`); },
      restart: async () => { if (roll() < 0.15) await s.terminal(); },
      mute: () => { program.muted = roll() < 0.3; },
      busy: () => s.busy(pick([60, 200, 400, 2_000])),
      // The daemon is busy when they begin to type, before a message is pasted or before its Enter.
      race: async () => {
        if (program.screen !== 'idle') return;
        if (roll() < 0.5) actions.send();
        s.busy(400);
        await s.pass(Math.floor(roll() * 300));
        if (program.screen === 'idle') s.key(pick(['x', 'mine', '\r', '\x15']));
        if (roll() < 0.5) actions.send();
      },
      checks: () => { if (s.paused) s.resume(); else if (s.pause()) totals.checks++; },
      daemon: async () => {
        if (roll() < 0.6) return;
        totals.restarts++;
        const downMs = pick([0, 300, 3_000]);
        if (roll() < 0.3) s.clock.after(downMs / 2, () => { if (program.screen !== 'dialog') s.key(pick(['x', '\r', 'mine\r'])); });
        await s.restart({ crash: roll() < 0.5, downMs });
      },
      sendNow
    };
    const names = ['checks', 'checks', 'send', 'send', 'send', 'type', 'prompt', 'answer', 'answer', 'answers', 'answers', 'dialog', 'dialog', 'end', 'end', 'end', 'own', 'limit', 'swallow', 'drop', 'restart', 'mute', 'busy', 'race', 'race', 'daemon', 'sendNow', 'sendNow'];
    for (let step = 0; step < 40; step++) {
      await actions[pick(names)]();
      // Often within the time between a paste and its Enter.
      await s.pass(Math.floor(roll() * pick([10, 200, 200, 3_000, 15_000])));
    }
    program.muted = false;
    if (s.paused) s.resume();
    // A person answers what is asked and looks after the rest: every message gets somewhere.
    for (let round = 0; round < 6 * count + 6; round++) {
      if (program.screen === 'dialog') await answer('\r');
      await s.pass(1_500);
      if (program.screen === 'working') program.endTurn();
      await s.pass(11_000);
      if (program.screen === 'idle' && (s.sender.silent('a') || s.said() !== 'idle')) { s.key('\x15'); await type('mine'); s.key('\r'); await s.pass(1_200); }
      else if (s.sender.hold('a')) await sendNow();
      await s.pass(500);
    }

    assert.deepEqual(s.violations, [], context());
    // A dialog can only get an Enter that was on its way before its hook had reported it. When the hooks went silent it is the first Enter
    // since they did, because nothing is typed after that one.
    for (const { by, after, muted } of program.approved) {
      if (by !== 'daemon') continue;
      totals[muted ? 'unheard' : 'accidents']++;
      assert.ok(muted || after <= program.hookMs + 2, `an Enter ${after} ms after the dialog opened; ${context()}`);
    }
    totals.silent += s.silences.filter(Boolean).length;
    totals.keptBack += s.keptBack.length;
    const pastes = s.data().filter(data => data !== '\r');
    assert.equal(new Set(pastes).size, pastes.length, `a message was pasted twice; ${context()}`);
    assert.ok(s.data().filter(data => data === '\r').length <= pastes.length, `more than one Enter for a message; ${context()}`);
    assert.equal(program.emptyEnters, 0, `an Enter in an empty field; ${context()}`);
    const seen = new Set();
    for (const prompt of program.prompts) {
      for (const [, id] of prompt.matchAll(/<(m\d+)>/g)) { assert.ok(!seen.has(id), `${id} was sent twice; ${context()}`); seen.add(id); }
    }
    // What the person sends with an Enter of their own is their doing: they see the field.
    for (const prompt of program.byDaemon) {
      assert.match(prompt, /^<m\d+>/, `Enter for a message behind text of the person; ${context()}`);
      assert.equal(prompt.match(/<m\d+>/g).length, 1, `two messages in one prompt; ${context()}`);
    }
    for (const line of s.messages) {
      const [id, last] = line.split(' ');
      if (last in totals) totals[last]++;
      if (last === 'delivered') assert.ok(program.prompts.some(prompt => prompt.startsWith(`<${id}>`)), `${id} is not delivered; ${context()}`);
    }
    totals.prompts += program.prompts.length;
    // Whatever was not dropped went out or was given up.
    for (const { data } of s.writes) if (data !== '\r') assert.notEqual(state(/<(m\d+)>/.exec(data)[1]), 'waiting', context());
    const before = s.writes.length;
    s.sender.dispose();
    await s.pass(20_000);
    assert.equal(s.writes.length, before);
  }
  t.diagnostic(JSON.stringify(totals));
  assert.ok(totals.delivered > 2 * seeds && totals.withheld > seeds / 5 && totals.notDelivered > seeds / 10 && totals.sendNow > seeds
    && totals.silent > seeds / 10 && totals.keptBack > seeds / 50 && totals.restarts > seeds / 2, `the orders reach the rules: ${JSON.stringify(totals)}`);
});
