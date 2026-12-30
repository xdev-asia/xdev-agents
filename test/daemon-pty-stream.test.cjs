// The pty host with a stand-in pty, so that bytes, timing, and the mirror's queue are under the test's control
//. Real ConPTY / node-pty runs are in
// test/daemon-pty-host.test.cjs.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { randomBytes } = require('node:crypto');
const { join } = require('node:path');
const { test } = require('node:test');
const { WebSocket, WebSocketServer } = require('ws');

const harness = require(join(__dirname, '..', 'e2e', 'pty-harness.cjs'));
const { startHost, upgradeStatus, waitUntil, client, protocol } = harness;
const { Terminal } = require('@xterm/headless');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class FakePty extends EventEmitter {
  constructor(file, args, options) {
    super();
    Object.assign(this, { file, args, options, pid: 40_000 + Math.floor(Math.random() * 1_000), writes: [], resizes: [], pauses: 0, resumes: 0, paused: false, killed: false });
  }
  onData(listener) { this.on('data', listener); return { dispose: () => this.off('data', listener) }; }
  onExit(listener) { this.on('exit', listener); return { dispose: () => this.off('exit', listener) }; }
  write(data) { this.writes.push(Buffer.from(data)); }
  resize(cols, rows) { this.resizes.push([cols, rows]); }
  kill() { this.killed = true; setImmediate(() => this.emit('exit', { exitCode: 0 })); }
  pause() { this.pauses++; this.paused = true; this.onPause?.(); }
  resume() { this.resumes++; this.paused = false; this.onResume?.(); }
  data(bytes) { this.emit('data', Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)); }
}

async function fakeHost(options = {}) {
  const ptys = [];
  const spawn = (file, args, spawnOptions) => {
    const pty = new FakePty(file, args, spawnOptions);
    ptys.push(pty);
    return pty;
  };
  const h = await startHost({ spawn, ...options });
  return Object.assign(h, { ptys });
}

function numbered(count, from = 0) {
  return Buffer.from(Array.from({ length: count }, (_, i) => `${String(from + i).padStart(8, '0')} ${'abcdefghij'.repeat(7)}\r\n`).join(''));
}

const screens = tab => tab.messages.filter(message => message.type === 'screen');

/** Feeds `source` to the pty in chunks, letting the host's 16 ms ticks run, and keeping the mirror's queue under `queueLimit`. */
async function feed(h, id, pty, source, { chunk = 256 * 1024, queueLimit = 4 * 1024 * 1024 } = {}) {
  for (let offset = 0; offset < source.length; offset += chunk) {
    pty.data(source.subarray(offset, offset + chunk));
    await sleep(2);
    while (h.host.inspect(id).queued > queueLimit) await sleep(5);
  }
}

test('a tab that attaches while the mirror is behind gets the screen at the parse position, then exactly the bytes after it', async () => {
  const h = await fakeHost();
  try {
    const info = await h.open('x');
    const pty = h.ptys.at(-1);
    const mirror = h.host.inspect(info.id).mirror;
    const source = numbered(2_000);
    pty.data(source.subarray(0, 40_000));
    await waitUntil(() => h.host.inspect(info.id).parsed === 40_000, 5_000, 'first part parsed');
    mirror.hold();
    pty.data(source.subarray(40_000, 90_000));
    await waitUntil(() => h.host.inspect(info.id).mirrorWritten === 90_000, 5_000, 'second part given to the mirror');
    const tab = await h.tab(info.id);
    pty.data(source.subarray(90_000, 120_000));
    await sleep(50);
    assert.equal(screens(tab).length, 0, 'the screen waits for the parser');
    mirror.release();
    pty.data(source.subarray(120_000));
    await tab.waitFor('00001999 ');
    const [screen] = screens(tab);
    assert.equal(screen.offset, 90_000, 'the screen is taken where the parser stood when the tab attached');
    assert.ok(Buffer.concat(tab.afterScreen).equals(source.subarray(screen.offset)), 'no byte lost or repeated after the screen');
    await waitUntil(() => h.host.inspect(info.id).parsed === source.length, 5_000, 'all parsed');
    assert.equal(await tab.text(), mirror.text(), 'the tab shows what the mirror holds');
  } finally {
    await h.close();
  }
});

test('a slow tab drops frames at 1 MB unsent, then gets the screen again and continues exactly from its offset; the fast tab and the pty are not held', async () => {
  const h = await fakeHost();
  try {
    const info = await h.open('x');
    const pty = h.ptys.at(-1);
    const slow = await h.tab(info.id, { tab: 'slow' });
    const fast = await h.tab(info.id, { tab: 'fast' });
    await waitUntil(() => screens(slow).length && screens(fast).length, 5_000, 'first screens');
    slow.pause();
    const source = numbered(360_000); // 30 MB
    await feed(h, info.id, pty, source);
    const during = h.host.inspect(info.id).tabs.find(tab => tab.id === 'slow');
    assert.ok(during.dropped > 0, 'the slow tab dropped frames');
    assert.ok(during.maxBuffered <= protocol.sendHighWater, `at most 1 MB unsent (was ${during.maxBuffered})`);
    await fast.waitFor('00359999 ', 30_000);
    // In the same process as the host, under the load of the whole suite, the fast tab may fall behind once too; it still gets everything after its last screen.
    assert.ok(Buffer.concat(fast.afterScreen).equals(source.subarray(screens(fast).at(-1).offset)), 'the fast tab got every byte after its screen');
    assert.equal(pty.pauses, 0, 'dropping for a tab never pauses the pty');
    slow.resume();
    await slow.waitFor('00359999 ', 30_000);
    const last = screens(slow).at(-1);
    assert.ok(screens(slow).length >= 2, 'the slow tab got the screen again');
    assert.ok(Buffer.concat(slow.afterScreen).equals(source.subarray(last.offset)), 'frames continue exactly from the screen\'s parse offset');
    await waitUntil(() => h.host.inspect(info.id).parsed === source.length, 10_000, 'all parsed');
    // The tab keeps more scrollback than the mirror (5,000 lines), so compare the newest 3,000 lines.
    const tail = text => text.split('\n').slice(-3_000).join('\n');
    assert.equal(tail(await slow.text()), tail(h.host.inspect(info.id).mirror.text()), 'the slow tab ends with the mirror\'s screen and scrollback');
  } finally {
    await h.close();
  }
});

test('a resize sends no full screen to a tab that already holds more than 256 KB unsent; it gets it once it drained', { timeout: 90_000 }, async () => {
  const h = await fakeHost();
  try {
    const info = await h.open('x');
    const pty = h.ptys.at(-1);
    const owner = await h.tab(info.id, { tab: 'owner' });
    const slow = await h.tab(info.id, { tab: 'slow' });
    await waitUntil(() => screens(owner).length && screens(slow).length, 5_000, 'first screens');
    slow.pause();
    const state = () => h.host.inspect(info.id).tabs.find(tab => tab.id === 'slow');
    let line = 0;
    await waitUntil(async () => {
      pty.data(numbered(200, line));
      line += 200;
      await sleep(20);
      // Well above the mark: the system can still take some of it before the resize lands.
      return state().buffered > 2 * protocol.sendLowWater;
    }, 30_000, 'more than 512 KB unsent for the slow tab');
    assert.equal(state().state, 'live', 'still under 1 MB: the tab gets live frames');
    owner.size(100, 30);
    await waitUntil(() => h.host.inspect(info.id).cols === 100, 5_000, 'the resize');
    // The host marks the tab after the resize lands: wait for it instead of a fixed 100 ms, which a loaded Windows runner missed.
    await waitUntil(() => state().state === 'dropping', 5_000, 'the screen waits until the tab drains');
    slow.resume();
    await waitUntil(() => screens(slow).some(screen => screen.cols === 100), 15_000, 'the screen at the new size after the tab drained');
  } finally {
    await h.close();
  }
});

test('with the mirror\'s parsing held back, the pty is paused above 8 MB queued and resumed below 2 MB', async () => {
  const h = await fakeHost();
  try {
    const info = await h.open('x');
    const pty = h.ptys.at(-1);
    const { mirror } = h.host.inspect(info.id);
    let queuedAtPause;
    let queuedAtResume;
    pty.onPause = () => { queuedAtPause = h.host.inspect(info.id).queued; };
    pty.onResume = () => { queuedAtResume = h.host.inspect(info.id).queued; };
    mirror.hold();
    const mb = 1024 * 1024;
    for (let i = 0; i < 8; i++) pty.data(Buffer.alloc(mb, 0x61));
    await sleep(50);
    assert.equal(pty.pauses, 0, 'not paused at 8 MB');
    pty.data(Buffer.alloc(mb / 2, 0x62));
    assert.equal(pty.pauses, 1);
    assert.ok(queuedAtPause > protocol.mirrorPauseBytes, `paused at ${queuedAtPause}`);
    pty.data(Buffer.alloc(mb, 0x63)); // what a pty had read before it paused still arrives
    assert.equal(pty.pauses, 1, 'paused once');
    mirror.release();
    await waitUntil(() => pty.resumes === 1, 20_000, 'resume');
    assert.ok(queuedAtResume < protocol.mirrorResumeBytes, `resumed at ${queuedAtResume}`);
    assert.equal(h.host.inspect(info.id).paused, false);
  } finally {
    await h.close();
  }
});

test('é in two writes and 😀 split 1 + 3 at a 64 KB frame boundary show as é😀 in the tab and in the mirror\'s serialized screen', async () => {
  const h = await fakeHost();
  try {
    const info = await h.open('x');
    const pty = h.ptys.at(-1);
    const tab = await h.tab(info.id);
    await waitUntil(() => screens(tab).length, 5_000, 'screen');
    pty.data('start\r\n');
    await sleep(30);
    pty.data(Buffer.from([0xc3]));
    await sleep(50);
    pty.data(Buffer.from([0xa9]));
    await sleep(40);
    // One batch: 65,535 NUL bytes (drawn as nothing), then 😀; its first byte ends the first 64 KB frame.
    pty.data(Buffer.concat([Buffer.alloc(protocol.frameBytes - 1, 0), Buffer.from([0xf0, 0x9f, 0x98, 0x80])]));
    await sleep(40);
    pty.data('\r\nend\r\n');
    await tab.waitFor('end');
    const split = tab.frames.findIndex(frame => frame.length === protocol.frameBytes && frame.at(-1) === 0xf0);
    assert.ok(split >= 0, 'a 64 KB frame ends with the first byte of 😀');
    assert.deepEqual([...tab.frames[split + 1].subarray(0, 3)], [0x9f, 0x98, 0x80]);
    assert.ok(tab.frames.some(frame => frame.length === 1 && frame[0] === 0xc3), 'é came in two frames');
    assert.match(await tab.text(), /^é😀$/m);
    await waitUntil(() => h.host.inspect(info.id).parsed === h.host.inspect(info.id).received, 5_000, 'parsed');
    const fresh = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    await new Promise(resolve => fresh.write(h.host.inspect(info.id).mirror.serialize(), resolve));
    assert.match(harness.bufferText(fresh.buffer.normal), /^é😀$/m);
  } finally {
    await h.close();
  }
});

test('the size follows the tab that typed last; the other tab gets the size and the screen at that size', async () => {
  const h = await fakeHost();
  try {
    const info = await h.open('x');
    const pty = h.ptys.at(-1);
    const a = await h.tab(info.id, { tab: 'a', cols: 100, rows: 30 });
    await waitUntil(() => pty.resizes.length === 1, 5_000, 'first tab owns the size');
    assert.deepEqual(pty.resizes, [[100, 30]]);
    const b = await h.tab(info.id, { tab: 'b', cols: 120, rows: 40 });
    await sleep(50);
    assert.deepEqual(pty.resizes, [[100, 30]], 'a tab that attaches does not take the size from the owner');
    b.input('x');
    await waitUntil(() => pty.resizes.length === 2, 5_000, 'resize');
    assert.deepEqual(pty.resizes.at(-1), [120, 40]);
    assert.equal(h.host.inspect(info.id).owner, 'b');
    await waitUntil(() => screens(a).some(screen => screen.cols === 120 && screen.rows === 40), 5_000, 'a gets the screen at 120x40');
    assert.ok(a.messages.some(message => message.type === 'size' && message.cols === 120 && message.rows === 40));
    assert.equal(h.host.inspect(info.id).mirror.cols, 120);
    a.input('y');
    await waitUntil(() => pty.resizes.length === 3, 5_000, 'resize back');
    assert.deepEqual(pty.resizes.at(-1), [100, 30]);
    await waitUntil(() => screens(b).some(screen => screen.cols === 100), 5_000, 'b gets the screen at 100x30');
    assert.deepEqual(pty.writes.map(String), ['x', 'y'], 'input reaches the pty');
  } finally {
    await h.close();
  }
});

test('the pty host refuses another Host (421), another Origin (403), and a missing, used, expired, or foreign ticket (401)', async () => {
  const h = await fakeHost();
  try {
    const info = await h.open('x');
    const path = `/term/${info.id}`;
    const origin = `http://127.0.0.1:${harness.daemonPort}`;
    const ticket = (extra = {}) => [protocol.streamSubprotocol, `${protocol.ticketSubprotocolPrefix}${h.daemon.ticket({ terminal: info.id, tab: 't', session: 's', ...extra })}`];
    const status = options => upgradeStatus({ port: h.port, path, origin, protocols: ticket(), ...options });
    assert.equal(await status({}), 101);
    assert.equal(await status({ host: `localhost:${h.port}` }), 421);
    assert.equal(await status({ host: 'evil.example' }), 421);
    assert.equal(await status({ origin: 'http://127.0.0.1:1' }), 403);
    assert.equal(await status({ origin: 'null' }), 403);
    assert.equal(await status({ origin: undefined }), 403);
    assert.equal(await status({ protocols: [protocol.streamSubprotocol] }), 401, 'no ticket');
    assert.equal(await status({ protocols: ticket().slice(1) }), 401, 'a ticket without xdev-agents.v1');
    const once = ticket();
    assert.equal(await status({ protocols: once }), 101);
    assert.equal(await status({ protocols: once }), 401, 'a ticket is good once');
    const soon = ticket({ expires: Date.now() + 30 });
    await sleep(60);
    assert.equal(await status({ protocols: soon }), 401, 'expired');
    assert.equal(await status({ protocols: ticket({ terminal: 'other' }) }), 401, 'a ticket of another terminal');
    assert.equal(await status({ path: '/term/missing', protocols: ticket({ terminal: 'missing' }) }), 404);
    assert.equal(await status({ path: '/elsewhere' }), 404);
    assert.equal(await upgradeStatus({ port: h.port, path: '/control', origin, protocols: [protocol.controlSubprotocol] }), 403, 'a browser cannot reach /control');
    assert.equal(await upgradeStatus({ port: h.port, path: '/control', host: 'evil.example', protocols: [protocol.controlSubprotocol] }), 421);
    // The ticket is not in the URL: a query string is ignored and still needs the subprotocol.
    assert.equal(await status({ path: `${path}?ticket=${encodeURIComponent(ticket()[1].slice(protocol.ticketSubprotocolPrefix.length))}`, protocols: [protocol.streamSubprotocol] }), 401);
  } finally {
    await h.close();
  }
});

// Expiry itself, through the daemon, is tested in test/daemon-terminals.test.cjs.
test('the closeSession request closes the streams of one session; other sessions and the terminal go on', async () => {
  const h = await fakeHost();
  try {
    const info = await h.open('x');
    const pty = h.ptys.at(-1);
    const one = await h.tab(info.id, { tab: 'a', session: 's1' });
    const two = await h.tab(info.id, { tab: 'b', session: 's1' });
    const other = await h.tab(info.id, { tab: 'c', session: 's2' });
    assert.deepEqual(await h.daemon.request('closeSession', { session: 's1' }), { closed: 2 });
    await waitUntil(() => one.closed && two.closed, 5_000, 'closed');
    assert.equal(one.closed.code, 4003);
    pty.data('still here\r\n');
    await other.waitFor('still here');
    assert.equal(other.closed, undefined);
    assert.equal(h.host.list().length, 1);
  } finally {
    await h.close();
  }
});

test('control: a squatter on the port is refused, a daemon without the key gets nothing, and the protocol version is checked', async () => {
  const key = randomBytes(32);
  // A squatter: answers the hello with a proof it cannot make.
  const squatter = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => squatter.once('listening', resolve));
  squatter.on('connection', ws => ws.on('message', () => ws.send(JSON.stringify({ type: 'hello', protocol: 1, challenge: randomBytes(32).toString('base64'), proof: randomBytes(32).toString('base64') }))));
  await assert.rejects(client.PtyHostClient.connect({ port: squatter.address().port, key, daemonPort: 1 }), client.PtyHostProofError);
  squatter.close();

  const h = await fakeHost({ key });
  try {
    await assert.rejects(client.PtyHostClient.connect({ port: h.port, key: randomBytes(32), daemonPort: 1 }), client.PtyHostProofError, 'another key');
    // A client that cannot prove itself: the pty host refuses before any request.
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}/control`, [protocol.controlSubprotocol]);
    await new Promise(resolve => ws.once('open', resolve));
    const messages = [];
    ws.on('message', data => messages.push(JSON.parse(String(data))));
    const closed = new Promise(resolve => ws.once('close', code => resolve(code)));
    ws.send(JSON.stringify({ type: 'hello', protocol: protocol.ptyProtocolVersion, challenge: randomBytes(32).toString('base64'), daemonPort: 1 }));
    await waitUntil(() => messages.length === 1, 5_000, 'hello');
    ws.send(JSON.stringify({ type: 'prove', proof: randomBytes(32).toString('base64') }));
    assert.equal(await closed, 4401);
    assert.deepEqual(messages.at(-1), { type: 'error', code: 'proof' });
    // A request before the handshake ends the connection.
    const early = new WebSocket(`ws://127.0.0.1:${h.port}/control`, [protocol.controlSubprotocol]);
    await new Promise(resolve => early.once('open', resolve));
    early.send(JSON.stringify({ id: 1, type: 'list' }));
    assert.equal(await new Promise(resolve => early.once('close', resolve)), 4400);
    // Another protocol version.
    const old = new WebSocket(`ws://127.0.0.1:${h.port}/control`, [protocol.controlSubprotocol]);
    await new Promise(resolve => old.once('open', resolve));
    const answer = new Promise(resolve => old.once('message', data => resolve(JSON.parse(String(data)))));
    old.send(JSON.stringify({ type: 'hello', protocol: 99, challenge: randomBytes(32).toString('base64'), daemonPort: 1 }));
    assert.deepEqual(await answer, { type: 'error', code: 'protocol', protocol: protocol.ptyProtocolVersion });
  } finally {
    await h.close();
  }
});

test('control: a new daemon replaces the old one; the old connection\'s tickets stop working', async () => {
  const h = await fakeHost();
  try {
    const info = await h.open('x');
    const oldTicket = h.daemon.ticket({ terminal: info.id, tab: 't', session: 's' });
    const closed = new Promise(resolve => h.daemon.once('close', code => resolve(code)));
    const next = await client.PtyHostClient.connect({ port: h.port, key: h.key, daemonPort: harness.daemonPort });
    assert.equal(await closed, 4001);
    assert.equal((await next.request('list')).terminals.length, 1, 'the new daemon lists the terminals');
    await assert.rejects(harness.Tab.open({ port: h.port, terminal: info.id, ticket: oldTicket }), error => error.status === 401);
    const tab = await harness.Tab.open({ port: h.port, terminal: info.id, ticket: next.ticket({ terminal: info.id, tab: 't', session: 's' }) });
    h.ptys.at(-1).data('after the restart\r\n');
    await tab.waitFor('after the restart');
    await next.close();
  } finally {
    await h.close();
  }
});

test('the queued bytes count in the memory budget; the least recently shown terminal loses scrollback first, never its screen', async () => {
  const h = await fakeHost({ settings: { terminalMemoryMb: 16 } });
  try {
    const a = await h.open('a', [], { cols: 100, rows: 24 });
    const b = await h.open('b', [], { cols: 100, rows: 24 });
    const [ptyA, ptyB] = h.ptys;
    ptyA.data(numbered(6_000));
    ptyB.data(numbered(6_000));
    await waitUntil(() => h.host.inspect(a.id).parsed === h.host.inspect(a.id).received && h.host.inspect(b.id).parsed === h.host.inspect(b.id).received, 10_000, 'parsed');
    await h.daemon.request('show', { terminal: a.id });
    await sleep(5);
    await h.daemon.request('show', { terminal: b.id });
    h.host.checkMemory();
    assert.equal(h.host.inspect(a.id).mirror.scrollback, 5_000, 'two terminals of 5,024 lines × 100 columns fit in 16 MB');
    // 6 MB that b's mirror has not parsed yet put the two over the budget.
    h.host.inspect(b.id).mirror.hold();
    ptyB.data(Buffer.alloc(6 * 1024 * 1024, 0x61));
    await sleep(40);
    h.host.checkMemory();
    const cutA = h.host.inspect(a.id).mirror;
    assert.ok(cutA.scrollback < 5_000, `a was cut (${cutA.scrollback})`);
    assert.equal(h.host.inspect(b.id).mirror.scrollback, 5_000, 'b, shown last, keeps its scrollback');
    assert.ok(cutA.lines >= 24, 'the screen is kept');
    const estimate = term => term.lines * term.cols * 12;
    assert.ok(estimate(cutA) + estimate(h.host.inspect(b.id).mirror) + h.host.inspect(b.id).queued <= 16 * 1024 * 1024, 'within the budget after the cut');
    h.host.inspect(b.id).mirror.release();
  } finally {
    await h.close();
  }
});

test('above 1 GB resident, every terminal\'s scrollback halves at each check, down to 100 lines', async () => {
  let resident = 2 * 1024 ** 3;
  const h = await fakeHost({ resident: () => resident });
  try {
    const info = await h.open('x');
    h.ptys[0].data(numbered(3_000));
    await waitUntil(() => h.host.inspect(info.id).parsed === h.host.inspect(info.id).received, 5_000, 'parsed');
    const { mirror } = h.host.inspect(info.id);
    const limits = [];
    for (let i = 0; i < 9; i++) {
      assert.equal(h.host.checkResident(), true);
      limits.push(mirror.scrollback);
    }
    assert.deepEqual(limits, [2_500, 1_250, 625, 312, 156, 100, 100, 100, 100]);
    assert.equal(mirror.lines, 124, '100 lines of scrollback and the 24-line screen');
    assert.match(mirror.text(), /00002999 /, 'the newest lines stay');
    resident = 512 * 1024 ** 2;
    assert.equal(h.host.checkResident(), false, 'below 1 GB nothing changes');
    assert.equal(mirror.scrollback, 100);
  } finally {
    await h.close();
  }
});

test('the quota slots live in the pty host over a synchronous view of its terminals, ended-but-open ones included', async () => {
  const h = await fakeHost();
  try {
    const account = 'claude:a';
    const first = await h.daemon.request('reserveSlot', { account, limit: 2 });
    const second = await h.daemon.request('reserveSlot', { account, limit: 2 });
    assert.ok(first.slot && second.slot);
    assert.deepEqual(await h.daemon.request('reserveSlot', { account, limit: 2 }), {}, 'a third capturing terminal of one account gets no slot');
    const one = await h.open('x', [], { env: { XDEV_AGENTS_ACCOUNT: account, XDEV_AGENTS_QUOTA_SLOT: first.slot }, keepOnExit: true });
    await h.open('x', [], { env: { XDEV_AGENTS_ACCOUNT: account, XDEV_AGENTS_QUOTA_SLOT: second.slot } });
    assert.deepEqual(h.host.liveSlots(), [{ slot: first.slot, account }, { slot: second.slot, account }]);
    h.ptys[0].emit('exit', { exitCode: 0 });
    await sleep(20);
    assert.equal(h.host.list().find(terminal => terminal.id === one.id).exited.code, 0, 'ended, still open');
    assert.deepEqual(await h.daemon.request('reserveSlot', { account, limit: 2 }), {}, 'its slot still counts');
    await h.daemon.request('close', { terminal: one.id });
    assert.equal(h.host.liveSlots().length, 1);
    assert.ok((await h.daemon.request('reserveSlot', { account, limit: 2 })).slot, 'a closed terminal gives its slot back');
  } finally {
    await h.close();
  }
});

test('a program that a signal ended has a code that says so', async () => {
  const h = await fakeHost();
  try {
    const { id } = await h.open('x', [], { keepOnExit: true });
    h.ptys[0].emit('exit', { exitCode: 0, signal: 9 });
    await sleep(20);
    assert.equal(h.host.list().find(terminal => terminal.id === id).exited.code, 137);
  } finally {
    await h.close();
  }
});

/** A pty host whose clock only the test moves, one tab, and the `typed` events as `[milliseconds since the start, open]`. */
async function typing() {
  // Tickets go by the clock of the computer, so the clock of the host begins there.
  const start = Date.now();
  let time = start;
  const h = await fakeHost({ now: () => time });
  const typed = [];
  h.daemon.on('event', event => { if (event.event === 'typed') typed.push([event.at - start, event.open]); });
  const info = await h.open('x');
  const tab = await h.tab(info.id);
  const pty = h.ptys[0];
  return {
    h, start, typed, id: info.id, tab, pty,
    pass: ms => { time += ms; },
    /** What the list says that may stand unsent. */
    unsent: () => { const { input } = h.host.list()[0]; return input && [input.at - start, input.open]; },
    async input(data) {
      const before = pty.writes.length;
      tab.input(data);
      await waitUntil(() => pty.writes.length > before, 5_000, 'the input at the pty');
      await h.daemon.request('status');
    }
  };
}

test('typed: the first key of a person is told at once, then at most once a second with the last key; what xterm.js sends by itself is not', async () => {
  const { h, typed, input, pass, unsent } = await typing();
  try {
    assert.deepEqual(h.daemon.features, ['typed'], 'the pty host says that it reports typing');
    for (const report of ['\x1b[I', '\x1b[24;80R', '\x1b[?1;2c', '\x1b]11;rgb:0000/0000/0000\x1b\\', '\x1b[<0;1;1M', '\x1b[O']) await input(report);
    assert.deepEqual(typed, []);
    assert.equal(unsent(), undefined);
    await input('a');
    assert.deepEqual(typed, [[0, true]], 'at once');
    pass(400);
    await input('b');
    pass(400);
    await input('\r');
    await sleep(40);
    assert.equal(typed.length, 1, 'within the second nothing more');
    pass(200);
    await waitUntil(() => typed.length === 2, 5_000, 'the end of the second');
    assert.deepEqual(typed[1], [800, false], 'the last key, which was an Enter');
    pass(5_000);
    await sleep(40);
    assert.equal(typed.length, 2, 'without a new key nothing more');
    await input('c');
    assert.deepEqual(typed[2], [6000, true]);
    assert.deepEqual(unsent(), [6000, true]);
  } finally {
    await h.close();
  }
});

test('typed: a write of the daemon is preceded by the keys it was not told of, and the next key is told at once', async () => {
  const { h, start, id, pty, typed, input, pass, unsent } = await typing();
  try {
    await input('a');
    pass(100);
    await input('b');
    assert.equal(typed.length, 1);
    pass(100);
    await h.daemon.request('write', { terminal: id, data: 'paste' });
    assert.deepEqual(typed.slice(1), [[100, true]], 'told before the answer to the write');
    assert.deepEqual(unsent(), [100, true], 'input that is no message changes nothing in what is known of the person');
    pass(100);
    await input('c');
    assert.deepEqual(typed.slice(2), [[300, true]], 'told at once although less than a second went by');
    await h.daemon.request('write', { terminal: id, data: '\r', typing: { after: start + 300 } });
    assert.equal(unsent(), undefined, 'an Enter of the daemon sends all of it');
    assert.equal(Buffer.concat(pty.writes).toString(), 'abpastec\r');
  } finally {
    await h.close();
  }
});

test('typed: input of a daemon that does not know of a key yet is refused, and the key is told before the answer', async () => {
  const { h, start, id, pty, typed, input, pass } = await typing();
  const write = (data, after, message) => h.daemon.request('write', { terminal: id, data, typing: { after, message } });
  const message = { id: 'm1', hashes: ['h1', 'h2'] };
  const kept = () => { const { at, open, message: last } = h.host.list()[0].input; return [at && at - start, open, last && { ...last, at: last.at - start, ...(last.enteredAt ? { enteredAt: last.enteredAt - start } : {}) }]; };
  try {
    pass(10);
    assert.deepEqual(await write('one', 0, message), { written: true });
    assert.deepEqual(kept(), [0, false, { ...message, at: 10 }], 'no key, and the message');
    pass(50);
    // A person takes the field while the daemon is busy: it presses Enter before it reads that they typed.
    await input('a');
    pass(50);
    await input('b');
    assert.equal(typed.length, 1);
    pass(50);
    assert.deepEqual(await write('\r', 0), { written: false });
    assert.deepEqual(typed.at(-1), [110, true], 'the last key was told although the second is not over');
    assert.deepEqual(kept(), [110, true, { ...message, at: 10 }]);
    assert.deepEqual(await write('two', start + 109, { id: 'm2', hashes: [] }), { written: false }, 'nor is a message pasted behind their text');
    assert.equal(Buffer.concat(pty.writes).toString(), 'oneab');
    assert.deepEqual(await write('\r', start + 110), { written: true }, 'a daemon that knows of the key decides itself');
    assert.deepEqual(kept(), [0, false, { ...message, at: 10, enteredAt: 160 }]);
    assert.equal(Buffer.concat(pty.writes).toString(), 'oneab\r');
    pass(50);
    await input('c');
    assert.deepEqual(kept(), [210, true, { ...message, at: 10, enteredAt: 160 }]);
    pass(1_000);
    await input('1');
    await input('x');
    assert.deepEqual(await write('\r', start + 1_210), { written: false }, 'the daemon knows only one of the two keys of this moment');
    assert.deepEqual(await write('\r', start + 1_210), { written: true });
    pass(1_000);
    let told;
    h.daemon.once('event', event => { told = event; });
    await input('d');
    assert.deepEqual(told, { event: 'typed', terminal: id, at: start + 2_210, open: true, keys: [{ at: start + 2_210, open: true }] }, 'the event says nothing of the message');
  } finally {
    await h.close();
  }
});

test('typed: every key since the last report is told with its time, unless there were too many', async () => {
  const { h, start, input, pass } = await typing();
  const told = [];
  h.daemon.on('event', event => { if (event.event === 'typed') told.push([event.open, event.keys?.map(({ at, ...key }) => [at - start, key])]); });
  try {
    await input('1');
    pass(300);
    await input('\x1b[B');
    pass(300);
    await input('\x1b[200~text\r\x1b[201~\r');
    pass(400);
    await waitUntil(() => told.length === 2, 5_000, 'the end of the second');
    assert.deepEqual(told, [[true, [[0, { open: true }]]], [false, [[300, { open: true, arrow: true }], [600, { open: true, pasted: true }], [600, { open: false }]]]]);
    pass(100);
    for (let i = 0; i < 3; i++) await input('x'.repeat(40));
    await input('\r');
    pass(900);
    await waitUntil(() => told.length === 3, 5_000, 'the next second');
    assert.deepEqual(told[2], [false, undefined]);
    pass(1_000);
    await input(`${'x'.repeat(200)}\r`);
    assert.deepEqual(told[3], [false, undefined]);
    pass(1_000);
    await input('y');
    assert.deepEqual(told[4], [true, [[4_000, { open: true }]]], 'the count begins again');
  } finally {
    await h.close();
  }
});

test('typed: what the daemon says of the keys is kept for the next one, but not of keys it was not told of', async () => {
  const { h, start, id, input, pass } = await typing();
  const kept = () => h.host.list()[0].input;
  const judged = (at, typed, left) => h.daemon.request('judged', { terminal: id, at: start + at, typed, left });
  const message = { id: 'm1', hashes: ['h'] };
  try {
    await judged(0, false, false);
    assert.equal(kept(), undefined);
    await input('1');
    await judged(-1, false, false);
    assert.deepEqual(kept(), { at: start, open: true }, 'an older key was meant');
    pass(100);
    await input('\r');
    await judged(100, false, false);
    assert.deepEqual(kept(), { at: start + 100, open: false }, 'the daemon has not heard of this one');
    await h.daemon.request('write', { terminal: id, data: 'x' });
    await judged(100, true, true);
    assert.deepEqual(kept(), { at: start + 100, open: true }, 'the Enter did not send what stands there');
    await judged(100, false, false);
    assert.equal(kept(), undefined);
    await judged(100, true, false);
    assert.deepEqual(kept(), { at: start + 100, open: true }, 'judged again, with another key of that moment');
    await judged(100, false, false);
    await h.daemon.request('write', { terminal: id, data: 'one', typing: { after: start + 100, message } });
    pass(100);
    await input('1');
    await judged(200, false, true);
    assert.deepEqual(kept(), { at: 0, open: false, message: { ...message, at: start + 100 } });
    await judged(200, false, false);
    assert.deepEqual(kept(), { at: 0, open: false, message: { ...message, at: start + 100, over: true } }, 'which one it was is known still');
    await assert.rejects(h.daemon.request('judged', { terminal: id }), /at is required/);
  } finally {
    await h.close();
  }
});

test('typed: keys while no daemon is connected are in the list of the next one', async () => {
  const { h, tab, pass, unsent } = await typing();
  try {
    await h.daemon.close();
    pass(50);
    tab.input('half a sentence');
    await waitUntil(() => h.ptys[0].writes.length === 1, 5_000, 'the input at the pty');
    const next = await client.PtyHostClient.connect({ port: h.port, key: h.key, daemonPort: harness.daemonPort });
    assert.deepEqual((await next.request('list')).terminals[0].input, h.host.list()[0].input);
    assert.deepEqual(unsent(), [50, true]);
    await next.close();
  } finally {
    await h.close();
  }
});

test('control: write is refused for a terminal that has ended and for one that does not exist', async () => {
  const h = await fakeHost();
  try {
    const info = await h.open('x', [], { keepOnExit: true });
    await h.daemon.request('write', { terminal: info.id, data: 'x' });
    h.ptys[0].emit('exit', { exitCode: 0 });
    await assert.rejects(h.daemon.request('write', { terminal: info.id, data: '\r' }), /has ended\.$/);
    await assert.rejects(h.daemon.request('write', { terminal: 'none', data: '\r' }), /No terminal none\./);
    assert.deepEqual(h.ptys[0].writes.map(String), ['x'], 'nothing more reached the pty');
  } finally {
    await h.close();
  }
});
