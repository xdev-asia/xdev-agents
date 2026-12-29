// The sender of messages (src/daemon/agent-send.ts) on a stand-in for a CLI in a terminal: it has an input field, a permission dialog in
// which Enter means yes, and hooks that report late; it counts every key it gets in each state. Acceptance checks 5 and 6 of the spec.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test, describe } = require('node:test');

const { AgentSender, deliveryMs, settleMs, typedText } = require('../dist/daemon/agent-send.js');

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
    Object.assign(this, { clock, hookMs, screen: 'idle', field: '', queue: [], prompts: [], byDaemon: [], lines: [], approved: [], emptyEnters: 0, swallow: 0, openedAt: 0, lost: false });
    /** What the daemon wrote, by the state of the screen when it came. */
    this.keys = { idle: [], working: [], dialog: [], stopped: [] };
  }
  report(event, more = {}) { this.lines.push({ at: this.clock.time + this.hookMs, event, ...more }); }
  submit(text, by = 'person') {
    this.prompts.push(text);
    if (by === 'daemon') this.byDaemon.push(text);
    this.screen = 'working';
    this.report('UserPromptSubmit', { prompt: text.slice(0, 200), hash: hash(text) });
  }
  input(data, by) {
    if (by === 'daemon') this.keys[this.screen].push(data);
    if (this.screen === 'stopped') return;
    const paste = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data);
    // Measured: a paste in a dialog answers nothing and stays in the field.
    if (paste) this.field += paste[1];
    else for (const key of data) this.key(key, by);
  }
  key(key, by) {
    if (this.screen === 'dialog') {
      if (key === '\r' || key === '1') {
        this.approved.push({ by, after: this.clock.time - this.openedAt });
        this.screen = 'working';
        this.report('PostToolUse');
      } else if (key === '\x1b') this.interrupt();
      else this.lost = true;
    } else if (key === '\r') {
      // An Enter that takes a suggestion or makes a new line. One of a person behind a prompt that was typed ahead is left out: when that
      // prompt comes, nobody can tell which of the two Enters it was sent with, and the sender takes the field for empty.
      if (this.swallow > 0 && !(by === 'person' && this.queue.length)) this.swallow--;
      else if (this.field.trim()) {
        const text = this.field;
        this.field = '';
        if (this.screen === 'working') this.queue.push({ text, by });
        else this.submit(text, by);
      }
    } else if (key === '\x1b') { if (this.screen === 'working') this.interrupt(); }
    else if (key === '\x15') this.field = '';
    else this.field += key;
  }
  interrupt() {
    this.field += this.queue.splice(0).map(item => item.text).join('\n');
    this.screen = 'idle';
    this.report('Interrupt');
  }
  dialog() { this.screen = 'dialog'; this.openedAt = this.clock.time; this.report('PermissionRequest'); }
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
  start() { this.screen = 'idle'; this.report('SessionStart'); }
}

const states = { UserPromptSubmit: 'working', PermissionRequest: 'needs', Stop: 'idle', Interrupt: 'idle', SessionStart: 'idle', StopFailure: 'limit', SessionEnd: 'stopped' };
const next = (state, event) => (event === 'PostToolUse' ? (state === 'needs' ? 'working' : state) : states[event] ?? state);

/** The program, the reader of its events, the terminal host, and the sender, as the daemon wires them. */
function stage({ hookMs = 0, pollMs = 5, writeMs = 0, arriveMs = 0, reports = true, stateFirst = false, idle = true } = {}) {
  const clock = new Clock();
  const program = new Program(clock, hookMs);
  const observed = { state: 'unknown', since: 0 };
  const s = { clock, program, observed, writes: [], messages: [], holds: [], logs: [], reports, writeMs, broken: false, refuse: undefined, violations: [] };
  let read = 0;
  const refresh = () => {
    if (s.broken) throw new Error('the file cannot be read');
    while (read < program.lines.length && program.lines[read].at <= clock.time) {
      const line = program.lines[read++];
      const state = next(observed.state, line.event);
      const changed = state !== observed.state;
      if (changed) Object.assign(observed, { state, since: line.at });
      const told = [() => s.sender.event('a', line), () => { if (changed) s.sender.state('a', state); }];
      for (const tell of stateFirst ? told.reverse() : told) tell();
    }
    return { ...observed };
  };
  /** What the file says at this moment, whoever has read it. */
  s.said = () => program.lines.filter(line => line.at <= clock.time).reduce((state, line) => next(state, line.event), 'unknown');

  // The terminal host: it tells of keys at once, then at most once a second, and of an untold one before a write of the daemon.
  let input, untold = false, toldAt = -Infinity;
  const tell = () => { untold = false; toldAt = clock.time; if (s.reports) s.sender.typed('a', input); };
  s.key = data => {
    input = { at: clock.time, open: !data.endsWith('\r') };
    if (!untold) {
      untold = true;
      if (clock.time - toldAt >= 1_000) tell();
      else clock.after(toldAt + 1_000 - clock.time, () => { if (untold && clock.time - toldAt >= 1_000) tell(); });
    }
    program.input(data, 'person');
  };
  const write = (agent, data) => {
    assert.equal(agent, 'a');
    s.writes.push({ data, at: clock.time });
    if (s.said() !== 'idle') s.violations.push(`${JSON.stringify(data)} was written while the events said ${s.said()}`);
    // Counted when it is written: what a person does while it is on its way nobody can know.
    if (data === '\r' && program.screen !== 'stopped' && !program.field.trim()) program.emptyEnters++;
    if (s.refuse) return Promise.reject(new Error(s.refuse));
    if (arriveMs) clock.after(arriveMs, () => program.input(data, 'daemon'));
    else program.input(data, 'daemon');
    const before = untold;
    if (before) untold = false;
    toldAt = -Infinity;
    return Promise.resolve().then(() => { if (before) tell(); toldAt = -Infinity; return new Promise(resolve => { if (s.writeMs === Infinity) return; if (s.writeMs) clock.after(s.writeMs, resolve); else resolve(); }); });
  };
  s.sender = new AgentSender({
    write, events: { refresh, observed: () => ({ ...observed }) }, hash, reportsTyping: () => s.reports, log: line => s.logs.push(line),
    now: () => clock.time, after: (ms, run) => clock.after(ms, run)
  });
  s.sender.onMessage = (agent, id, state) => s.messages.push(`${id} ${state}`);
  s.sender.onHold = (agent, hold) => s.holds.push(hold);
  const poll = () => { if (!s.broken) refresh(); clock.after(pollMs, poll); };
  poll();
  if (idle) program.start();
  s.pass = ms => clock.pass(ms);
  s.data = () => s.writes.map(item => item.data);
  s.send = (id, text = `text of ${id}`) => s.sender.send('a', { id, text });
  return s;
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

  test('another prompt and an interrupt end the hold; after an interrupt the text is still sent first', async () => {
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
    assert.equal(s.sender.hold('a'), 'typed', 'not left any more, but the Escape was a key of a person');
    s.send('m2');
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
    // The person looks, empties the field, and lets the next one go.
    s.key('\x15');
    s.sender.sendNow('a');
    await s.pass(500);
    assert.deepEqual(s.program.prompts, ['text of m2']);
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
    assert.equal(s.writes.length, 2);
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
        const writes = s.writes.length, messages = s.messages.length;
        if (end === 'forget') s.sender.forget('a');
        else s.sender.dispose();
        await s.pass(60_000);
        assert.equal(s.writes.length, writes, `${end} after ${at} ms`);
        assert.equal(s.messages.length, messages);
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
    /** Events by hand: `said` is what the reader answers, and `found` runs during a look. */
    const byHand = () => {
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
    };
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
  const totals = { prompts: 0, withheld: 0, notDelivered: 0, delivered: 0, accidents: 0, sendNow: 0 };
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
      if (own() || program.lost || inField().some(id => state(id) !== 'withheld')) {
        if (program.screen === 'dialog') return;
        program.lost = false;
        s.key('\x15');
        await s.pass(100);
      }
      totals.sendNow++;
      s.sender.sendNow('a');
    };
    // Nobody reads a dialog faster than its hook reports it.
    const answer = async key => { await s.pass(300); if (program.screen === 'dialog') s.key(key); await s.pass(1_200); };
    const actions = {
      send: () => { const id = `m${++count}`; s.send(id, `<${id}> ${pick(['do it', 'two\nlines', 'read @file', 'C:\\x\\', 'y', '1', 'a\x1b[201~\rb'])}`); },
      type: async () => { if (program.screen !== 'dialog') await type(pick(['abc', 'x'])); },
      prompt: async () => { if (program.screen !== 'dialog') await type('mine'); if (program.screen !== 'dialog') { s.key('\r'); await s.pass(100); } },
      answer: async () => { if (program.screen === 'dialog') await answer(pick(['\r', '1', '\x1b'])); },
      dialog: () => { if (program.screen !== 'stopped' && program.screen !== 'dialog') program.dialog(); },
      end: () => { if (program.screen === 'working') program.endTurn(); },
      own: () => { if (program.screen === 'idle') program.ownPrompt(); },
      limit: () => { if (program.screen === 'working' && roll() < 0.2) program.limit(); },
      swallow: () => { if (roll() < 0.2) program.swallow = 1; },
      drop: () => { if (count) s.sender.drop('a', `m${count}`); },
      restart: async () => { if (roll() < 0.15) { program.stop(); await s.pass(1_200); program.start(); } },
      sendNow
    };
    const names = ['send', 'send', 'send', 'type', 'prompt', 'answer', 'answer', 'dialog', 'end', 'end', 'end', 'own', 'limit', 'swallow', 'drop', 'restart', 'sendNow', 'sendNow'];
    for (let step = 0; step < 40; step++) {
      await actions[pick(names)]();
      // Often within the time between a paste and its Enter.
      await s.pass(Math.floor(roll() * pick([10, 200, 200, 3_000, 15_000])));
    }
    // A person answers what is asked and looks after the rest: every message gets somewhere.
    for (let round = 0; round < 6 * count + 6; round++) {
      if (program.screen === 'dialog') await answer('\r');
      await s.pass(1_500);
      if (program.screen === 'working') program.endTurn();
      await s.pass(11_000);
      if (s.sender.hold('a')) await sendNow();
      await s.pass(500);
    }

    assert.deepEqual(s.violations, [], context());
    // A dialog can only get an Enter that was on its way before its hook had reported it.
    for (const { by, after } of program.approved) if (by === 'daemon') { totals.accidents++; assert.ok(after <= program.hookMs + 2, `an Enter ${after} ms after the dialog opened; ${context()}`); }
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
  assert.ok(totals.delivered > 2 * seeds && totals.withheld > seeds / 5 && totals.notDelivered > seeds / 10 && totals.sendNow > seeds, `the orders reach the rules: ${JSON.stringify(totals)}`);
});
