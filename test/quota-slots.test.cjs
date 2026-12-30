const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const {
  QuotaSlots, captureDecision, captureEnvironment, holdSlot, quotaCaptureLimit, quotaSettingsFile, reserveCapture, slotOf, terminalClosed, terminalOpened
} = require('../dist/quota-slots.js');
const { variables } = require('../dist/names.js');

const account = 'claude:11111111-2222-4333-8444-555555555555';
const other = 'claude:99999999-8888-4777-8666-555555555555';

/** A registry with a clock and a live-terminal set the test controls. */
function registry() {
  const state = { time: 1_000_000, live: [], counter: 0 };
  const slots = new QuotaSlots({ now: () => state.time, live: () => state.live, id: () => `slot-${++state.counter}` });
  return { slots, state };
}

test('limit 2: of five reservations in a row two get a slot, and accounts do not share slots', () => {
  const { slots } = registry();
  const given = Array.from({ length: 5 }, () => slots.reserve(account, 2));
  assert.deepEqual(given.map(Boolean), [true, true, false, false, false]);
  assert.equal(slots.size(account), 2);
  assert.ok(slots.reserve(other, 2), 'another account has its own slots');
  assert.equal(slots.size(other), 1);
});

test('limit 0 gives no slot and -1 gives every one', () => {
  const { slots } = registry();
  assert.equal(slots.reserve(account, 0), undefined);
  assert.equal(slots.size(account), 0);
  assert.equal(Array.from({ length: 7 }, () => slots.reserve(account, -1)).filter(Boolean).length, 7);
});

test('reservations made in the same turn never exceed the limit', () => {
  const { slots } = registry();
  const results = [];
  for (let index = 0; index < 10; index++) results.push(slots.reserve(account, 2));
  assert.equal(results.filter(Boolean).length, 2);
  assert.equal(slots.size(account), 2);
});

test('captureDecision reserves in the same synchronous turn: two calls with no await give one slot each, never three', () => {
  const { slots } = registry();
  const decide = () => captureDecision({
    provider: 'claude', trusted: true, canCapture: true, signIn: false, platform: 'win32', limit: 2, reserve: () => slots.reserve(account, 2)
  });
  const first = decide();
  const second = decide();
  const third = decide();
  assert.equal(first.capture, true);
  assert.equal(second.capture, true);
  assert.notEqual(first.slot, second.slot);
  assert.equal(third.capture, false);
  assert.equal(slots.size(account), 2);
});

test('a close releases the slot by its slot id, for a terminal that has no terminal id', () => {
  const { slots } = registry();
  const first = slots.reserve(account, 2);
  const second = slots.reserve(account, 2);
  assert.equal(slots.reserve(account, 2), undefined);
  slots.adopt(first, account);
  slots.release(first);
  assert.equal(slots.size(account), 1);
  assert.ok(slots.reserve(account, 2), 'the freed slot is taken again');
  slots.release('unknown');
  assert.equal(slots.size(account), 2);
  assert.ok(second);
});

test('a reservation with no terminal after 30 s is dropped at the next reservation; a younger one is not', () => {
  const { slots, state } = registry();
  slots.reserve(account, 2);
  slots.reserve(account, 2);
  state.time += 29_000;
  assert.equal(slots.reserve(account, 2), undefined, 'still held at 29 s');
  state.time += 2_000;
  assert.ok(slots.reserve(account, 2), 'dropped after 30 s');
});

test('an adopted slot whose terminal is gone from live() is released at the next reservation', () => {
  const { slots, state } = registry();
  const first = slots.reserve(account, 2);
  const second = slots.reserve(account, 2);
  slots.adopt(first, account);
  slots.adopt(second, account);
  state.live = [{ slot: first, account: account }, { slot: second, account: account }];
  assert.equal(slots.reserve(account, 2), undefined);
  state.live = [{ slot: second, account: account }];
  assert.ok(slots.reserve(account, 2), 'the first terminal is gone');
  assert.equal(slots.size(account), 2);
});

test('a terminal adopted after its reservation was dropped is added again', () => {
  const { slots, state } = registry();
  const late = slots.reserve(account, 1);
  state.time += 31_000;
  assert.ok(slots.reserve(account, 1), 'the lapsed reservation is gone, so this one gets the slot');
  slots.adopt(late, account);
  state.live = [{ slot: late, account: account }];
  assert.equal(slots.size(account), 2, 'the late terminal exists and is counted, above the limit');
  assert.equal(slots.reserve(account, 1), undefined);
});

test('rebuild() takes the slots of the terminals that are still open: two with a slot and one without give two', () => {
  const { slots, state } = registry();
  state.live = [{ slot: 'a', account: account }, { slot: 'b', account: account }, { account: account }];
  slots.rebuild();
  assert.equal(slots.size(account), 2);
  assert.equal(slots.reserve(account, 2), undefined);
  // A terminal of another account, or one without its account, is not counted for this one.
  state.live = [{ slot: 'c', account: other }, { slot: 'd' }];
  slots.rebuild();
  assert.equal(slots.size(other), 1);
  assert.equal(slots.size(account), 2, 'rebuild adds; the lapse of closed terminals is the job of reserve()');
});

test('slotOf reads the slot and the account from the environment a terminal was opened with', () => {
  assert.deepEqual(slotOf({ [variables.quotaSlot]: 's1', [variables.account]: account }), { slot: 's1', account: account });
  assert.deepEqual(slotOf({ [variables.account]: account }), { account: account });
  assert.deepEqual(slotOf({}), {});
  assert.deepEqual(slotOf(undefined), {});
  assert.deepEqual(slotOf({ [variables.quotaSlot]: 7, [variables.account]: null }), {});
});

test('captureDecision: no quota status line for an untrusted folder, another provider, a project statusLine, or limit 0', () => {
  const base = { provider: 'claude', trusted: true, canCapture: true, signIn: false, platform: 'linux', limit: 2 };
  let reserved = 0;
  const reserve = () => { reserved++; return 'slot'; };
  assert.equal(captureDecision({ ...base, reserve }).capture, true);
  assert.equal(reserved, 1);
  for (const change of [{ trusted: false }, { provider: 'codex' }, { provider: 'gemini' }, { canCapture: false }, { limit: 0 }]) {
    reserved = 0;
    assert.equal(captureDecision({ ...base, ...change, reserve }).capture, false, JSON.stringify(change));
    assert.equal(reserved, 0, `no slot is taken for ${JSON.stringify(change)}`);
  }
});

test('captureDecision: a sign-in terminal takes no slot on Windows and takes one elsewhere; -1 always gives one', () => {
  const base = { provider: 'claude', trusted: true, canCapture: true, signIn: true, limit: 2 };
  let reserved = 0;
  const reserve = () => { reserved++; return 'slot'; };
  assert.equal(captureDecision({ ...base, platform: 'win32', reserve }).capture, false);
  assert.equal(reserved, 0);
  const elsewhere = captureDecision({ ...base, platform: 'darwin', reserve });
  assert.deepEqual([elsewhere.capture, elsewhere.slot, reserved], [true, 'slot', 1]);
  // Without a free slot a sign-in terminal gets no settings, so it execs plain claude.
  assert.equal(captureDecision({ ...base, platform: 'linux', reserve: () => undefined }).capture, false);
  const { slots } = registry();
  for (let index = 0; index < 5; index++) {
    assert.equal(captureDecision({ ...base, signIn: false, platform: 'linux', limit: -1, reserve: () => slots.reserve(account, -1) }).capture, true);
  }
});

test('reserveCapture takes the slot after the await, in the same synchronous turn as the decision', async () => {
  const { slots, state } = registry();
  const order = [];
  const decide = () => reserveCapture({
    provider: 'claude', trusted: true, signIn: false, platform: 'linux', limit: 2,
    canCapture: async () => { order.push('canCapture'); await Promise.resolve(); order.push('awaited'); return true; },
    reserve: () => { order.push('reserve'); return slots.reserve(account, 2); }
  });
  const decisions = await Promise.all([decide(), decide(), decide()]);
  assert.deepEqual(order.filter(step => step !== 'canCapture' && step !== 'awaited').length, 3);
  assert.deepEqual(decisions.map(decision => decision.capture), [true, true, false]);
  assert.equal(slots.size(account), 2);
  assert.equal(state.counter, 2);
});

test('reserveCapture does not look at the project settings, or reserve, for what cannot capture', async () => {
  let looked = 0;
  let reserved = 0;
  const base = { provider: 'claude', trusted: true, signIn: false, platform: 'linux', limit: 2, canCapture: async () => { looked++; return true; }, reserve: () => { reserved++; return 's'; } };
  assert.equal((await reserveCapture({ ...base, provider: 'codex' })).capture, false);
  assert.equal((await reserveCapture({ ...base, trusted: false })).capture, false);
  assert.equal(looked, 0);
  assert.equal((await reserveCapture({ ...base, canCapture: async () => false })).capture, false);
  assert.equal(reserved, 0);
});

test('holdSlot releases the slot when the rest of the work throws, and returns what it made otherwise', async () => {
  const { slots } = registry();
  const slot = slots.reserve(account, 2);
  await assert.rejects(holdSlot(slot, id => slots.release(id), async () => { throw new Error('disk full'); }), /disk full/);
  assert.equal(slots.size(account), 0);
  const kept = slots.reserve(account, 2);
  assert.equal(await holdSlot(kept, id => slots.release(id), async () => 'terminal'), 'terminal');
  assert.equal(slots.size(account), 1, 'a good run keeps its slot for the terminal to adopt');
  assert.equal(await holdSlot(undefined, () => assert.fail('no slot'), async () => 'plain'), 'plain');
});

test('captureEnvironment: the hook, its Node, the folder of the reading and the slot, and the sign-in settings variable only off Windows', () => {
  const capture = { slot: 's1', hook: '/app/media/claude-quota.cjs', node: '/usr/bin/node', folder: '/data/accounts/claude/a', settingsFile: '/app/media/q.json' };
  const base = { XDEV_AGENTS_QUOTA_HOOK: capture.hook, XDEV_AGENTS_NODE: capture.node, XDEV_AGENTS_QUOTA_FOLDER: capture.folder, XDEV_AGENTS_QUOTA_SLOT: 's1' };
  assert.deepEqual(captureEnvironment(capture, false, 'win32'), base);
  assert.deepEqual(captureEnvironment(capture, false, 'linux'), base);
  assert.deepEqual(captureEnvironment(capture, true, 'win32'), base);
  assert.deepEqual(captureEnvironment(capture, true, 'linux'), { ...base, XDEV_AGENTS_CLAUDE_SETTINGS: capture.settingsFile });
});

test('terminal events: a terminal that opens is adopted, one that closes is released, a restart rebuilds from the open ones', () => {
  const terminals = [];
  const state = { time: 1_000_000, counter: 0 };
  const slots = new QuotaSlots({ now: () => state.time, live: () => terminals.map(slotOf), id: () => `slot-${++state.counter}` });
  const envOf = slot => ({ [variables.quotaSlot]: slot, [variables.account]: account });

  const first = slots.reserve(account, 2);
  state.time += 60_000;
  const opened = envOf(first);
  terminals.push(opened);
  terminalOpened(slots, opened);
  assert.equal(slots.reserve(account, 1), undefined, 'the opened terminal holds its slot past the 30 s lease');
  terminalOpened(slots, {});
  terminalOpened(slots, undefined);
  assert.equal(slots.size(account), 1, 'a terminal with no slot changes nothing');

  terminalClosed(slots, opened);
  terminals.length = 0;
  assert.equal(slots.size(account), 0);
  terminalClosed(slots, {});

  const restarted = new QuotaSlots({ now: () => state.time, live: () => [envOf('a'), envOf('b'), {}].map(slotOf), id: () => 'new' });
  restarted.rebuild();
  assert.equal(restarted.size(account), 2);
  assert.equal(restarted.reserve(account, 2), undefined);
});

test('a limit that is no whole number from -1 up reads as 2', () => {
  assert.deepEqual([2, 0, -1, 5, 1.5, -3, 'x', undefined, null, NaN].map(quotaCaptureLimit), [2, 0, -1, 5, 2, 2, 2, 2, 2, 2]);
});

test('the settings file is the PowerShell form only on Windows without Git Bash', () => {
  assert.equal(quotaSettingsFile('win32', 'C:\\Git\\bin\\bash.exe'), 'claude-quota-settings.json');
  assert.equal(quotaSettingsFile('win32', undefined), 'claude-quota-settings-powershell.json');
  assert.equal(quotaSettingsFile('linux', undefined), 'claude-quota-settings.json');
  assert.equal(quotaSettingsFile('darwin', undefined), 'claude-quota-settings.json');
});

test('both settings files fall back to the Node.js of the daemon: a computer with only the desktop app has no other', () => {
  for (const name of ['claude-quota-settings.json', 'claude-quota-settings-powershell.json']) {
    assert.match(JSON.parse(readFileSync(join(__dirname, '..', 'media', name), 'utf8')).statusLine.command, /XDEV_AGENTS_NODE/, name);
  }
});
