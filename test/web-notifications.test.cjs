const assert = require('node:assert/strict');
const { test, describe, after } = require('node:test');
const { BroadcastChannel } = require('node:worker_threads');
const { loadPage, until } = require('../e2e/web-harness.cjs');
const { withAsks } = require('../dist/web/agents-view.js');
const { matters, memoryMatters, news, Notices, plainLine } = require('../dist/web/notifications.js');
const { newsOf } = require('../dist/web/knowledge-view.js');
const { showWindowUrl } = require('../dist/names.js');
const { sample, startStandIn } = require('./agents-stand-in.cjs');

// The notifications of the page: what is worth one (src/web/notifications.ts), and the page in jsdom with a stand-in for `Notification`
// (src/web/NotifyMe.tsx). What a browser and a desktop do with them is in e2e/run-agents-web.cjs and desktop/test/smoke.cjs.

const agent = (name, state, status = {}, more = {}) => ({ id: name, name, accountName: 'Work', provider: 'claude', project: '/shop', ...more, status: { state, since: 1, ...status } });
const task = (id, owner, column, more = {}) => ({ id, project: '/shop', title: `Title of ${id}`, text: '', agent: owner, by: { kind: 'person' }, column, messages: [], createdAt: 1, changedAt: 2, ...more });
const all = (agents, tasks = []) => matters(withAsks(agents, tasks), tasks);
const pause = ms => new Promise(done => setTimeout(done, ms));

describe('what is worth a notification', () => {
  test('a question, a limit, a task that is stuck or to be checked, and a program that failed', () => {
    const said = all([
      agent('asks', 'needs', { detail: 'Allow "npm install"?' }), agent('mute', 'needs'), agent('limited', 'limit'), agent('stuck', 'idle'), agent('failed', 'idle'),
      agent('done', 'idle'), agent('crashed', 'stopped', { detail: 'Claude Code ended with code 1.' }), agent('works', 'working'), agent('idle', 'idle'), agent('off', 'stopped'), agent('codex', 'unknown')
    ], [
      task('t1', 'stuck', 'needs', { report: { kind: 'blocked', text: 'Which key?', at: 5 } }), task('t2', 'failed', 'needs', { report: { kind: 'last', text: 'API Error', at: 5 } }),
      task('t3', 'done', 'check', { report: { kind: 'done', text: 'Ready.', at: 5 } }), task('t4', 'works', 'doing'), task('t5', 'idle', 'done'), task('t6', undefined, 'todo')
    ]).map(({ title, body, task: opens }) => [title, body, opens]);
    assert.deepEqual(said, [
      ['asks needs you', 'Allow "npm install"?', undefined], ['mute needs you', 'It asks something in its terminal.', undefined], ['limited has reached its limit', 'The usage limit of Work.', undefined],
      ['stuck is blocked', 'Which key?', undefined], ['failed needs you', 'API Error', undefined], ['done has a task to check', 'Title of t3', 't3'], ['crashed ended', 'Claude Code ended with code 1.', undefined]
    ]);
  });

  test('is one for each agent, the most urgent, and only what was not known', () => {
    const before = all([agent('a', 'working'), agent('b', 'needs', { detail: 'One?' })], [task('t1', 'a', 'doing')]), known = new Set(before.map(({ key }) => key));
    const now = all([agent('a', 'needs', { since: 9 }), agent('b', 'needs', { detail: 'One?' })], [task('t1', 'a', 'check'), task('t2', 'a', 'check')]);
    assert.deepEqual(news(known, now).map(({ title }) => title), ['a needs you']);
    // Another question of the same agent is new, also when it had no time to work in between.
    assert.deepEqual(news(known, all([agent('b', 'needs', { detail: 'Two?' })])).map(({ body }) => body), ['Two?']);
  });

  test('has one line without control and direction characters, and is cut', () => {
    assert.equal(plainLine('  a\n\tb\x1b[31m \u202egnp.exe\u2066 \u0000c '), 'a b [31m gnp.exe c');
    const long = plainLine('😀'.repeat(400));
    assert.equal([...long].length, 150);
    assert.match(long, /^(😀)+…$/u);
    assert.equal(all([agent(`x\u202e${'y'.repeat(200)}`, 'needs')])[0].title.length, 150);
  });
});

describe('a memory that waits', () => {
  const overview = waiting => ({ projects: Object.entries(waiting).map(([project, number]) => ({ project, on: true, waiting: number })), waiting: 0 });
  test('is worth one for the first of a project, and none for those that follow or were there when the page was opened', () => {
    const first = overview({ '/shop': 2, '/blog': 0 });
    let news = newsOf([], undefined, first, 1);
    assert.deepEqual(news, []);
    const second = overview({ '/shop': 3, '/blog': 1 });
    news = newsOf(news, first, second, 2);
    assert.deepEqual(news, [{ key: '/blog 2', project: '/blog' }]);
    news = newsOf(news, second, overview({ '/shop': 3, '/blog': 5 }), 3);
    assert.deepEqual(news.map(({ key }) => key), ['/blog 2'], 'the same for as long as something waits');
    const none = overview({ '/shop': 0, '/blog': 0 });
    news = newsOf(news, second, none, 4);
    assert.deepEqual(news, []);
    assert.deepEqual(newsOf(news, none, overview({ '/shop': 1, '/blog': 0 }), 5).map(({ key }) => key), ['/shop 5']);
    assert.deepEqual(memoryMatters([{ key: '/blog 2', project: '/blog' }]), [{ key: 'memory /blog 2', agent: 'memory /blog', knowledge: '/blog', title: 'A memory to check', body: 'Agents wrote down something for blog. The others get it when you accept it.' }]);
  });
});

describe('when it is shown', () => {
  /** `Notices` with what it showed and closed, in the order. */
  function notices(more = {}) {
    const log = [], state = { front: false, wanted: true };
    const made = new Notices({
      settleMs: 20, wanted: () => state.wanted, inFront: async () => state.front,
      show: ({ title }) => { log.push(title); return { close: () => log.push(`${title}, closed`) }; }, ...more
    });
    return { made, log, state };
  }

  test('not for what is there at first, and once for what comes', async () => {
    const { made, log } = notices(), asks = agent('a', 'needs', { since: 5, detail: 'One?' });
    made.see(all([asks]));
    await pause(50);
    assert.deepEqual(log, []);
    const both = all([asks, agent('b', 'needs')]);
    made.see(both);
    made.see(both);
    await pause(50);
    made.see(both);
    await pause(50);
    assert.deepEqual(log, ['b needs you']);
    // The daemon starts again: for a moment nothing is known of the agents, then they ask the same.
    made.see(all([agent('a', 'unknown', { since: 8 }), agent('b', 'unknown', { since: 8 })]));
    made.see(both);
    await pause(50);
    assert.deepEqual(log, ['b needs you', 'b needs you, closed']);
    made.end();
  });

  test('once for a task and its agent that are told one after the other, and not for what is over at once', async () => {
    const { made, log } = notices(), t = task('t', 'a', 'doing');
    made.see(all([agent('a', 'working')], [t]));
    made.see(all([agent('a', 'idle', { since: 5 })], [t]));
    made.see(all([agent('a', 'idle', { since: 5 })], [{ ...t, column: 'check', report: { kind: 'done', text: 'x', at: 6 } }]));
    await pause(50);
    assert.deepEqual(log, ['a has a task to check']);
    made.see(all([agent('b', 'needs', { since: 7 })]));
    made.see(all([agent('b', 'working', { since: 8 })]));
    await pause(50);
    assert.deepEqual(log, ['a has a task to check', 'a has a task to check, closed']);
    made.end();
  });

  test('the next one of an agent closes the last, and one that is over closes', async () => {
    const { made, log } = notices(), done = task('t', 'a', 'check');
    made.see([]);
    made.see(all([agent('a', 'idle')], [done]));
    await pause(50);
    made.see(all([agent('a', 'limit', { since: 9 })], [done]));
    await pause(50);
    assert.deepEqual(log.splice(0), ['a has a task to check', 'a has a task to check, closed', 'a has reached its limit']);
    made.see(all([agent('a', 'working', { since: 10 })], []));
    assert.deepEqual(log, ['a has reached its limit, closed']);
    made.end();
  });

  test('never while the page is in front or it is not wanted, and not later for the same', async () => {
    const { made, log, state } = notices();
    made.see([]);
    state.front = true;
    made.see(all([agent('a', 'needs')]));
    await pause(50);
    state.front = false;
    state.wanted = false;
    made.see(all([agent('a', 'needs'), agent('b', 'needs')]));
    await pause(50);
    state.wanted = true;
    const now = all([agent('a', 'needs'), agent('b', 'needs'), agent('c', 'needs')]);
    made.see(now);
    await pause(50);
    assert.deepEqual(log, ['c needs you']);
    made.gone(now[2]);
    made.end();
    made.see(all([agent('d', 'needs')]));
    await pause(50);
    assert.deepEqual(log, ['c needs you'], 'one that the person closed is not closed again, and nothing comes after the end');
  });
});

describe('Notify me on the page', () => {
  const started = [];
  after(async () => { for (const { daemon, page } of started) { assert.deepEqual(page.errors, []); page.close(); await daemon.stop(); } });

  /** The page with a stand-in for the notifications of the browser: `answer` is what the person says to its question. */
  async function open({ permission = 'default', answer = 'granted', userAgent, stored, channel } = {}) {
    const daemon = await startStandIn(sample()), page = loadPage(daemon.url, daemon.port, { realSockets: true, userAgent }), { window } = page;
    started.push({ daemon, page });
    const shown = [], place = { asked: 0, focus: 0, opened: [], front: false };
    window.Notification = class {
      static permission = permission;
      static async requestPermission() { place.asked++; return window.Notification.permission = answer; }
      constructor(title, options) { Object.assign(this, { title, ...options }); shown.push(this); }
      close() { this.closed = true; this.onclose?.({}); }
    };
    if (channel) window.BroadcastChannel = channel;
    if (stored) window.localStorage.setItem('xdev-agents.notify', stored);
    window.document.hasFocus = () => place.front;
    window.focus = () => { place.focus++; };
    window.open = url => { place.opened.push(url); return null; };
    const toggle = () => page.button('Notify me');
    await until(() => toggle() && daemon.connected() === 1, 'the page with its events');
    const asks = (id, detail) => daemon.changeAgent(`agent-${id}`, { status: { state: 'needs', since: Date.now(), detail } });
    return { daemon, page, shown, place, toggle, asks, words: () => page.text() };
  }

  test('asks the browser when it is pressed and not before, and is kept', async () => {
    const { page, place, toggle, shown, asks, words } = await open();
    assert.equal(toggle().getAttribute('aria-pressed'), 'false');
    asks('web', 'Before?');
    await until(() => /Before\?/.test(words()), 'the question on the page');
    await pause(700);
    assert.deepEqual([place.asked, shown.length], [0, 0]);
    page.click(toggle());
    await until(() => toggle().getAttribute('aria-pressed') === 'true', 'the switch on');
    assert.equal(place.asked, 1);
    assert.equal(page.window.localStorage.getItem('xdev-agents.notify'), 'on');
    asks('docs', 'Use the <b>new</b> name?');
    await until(() => shown.length === 1, 'the notification');
    assert.deepEqual([shown[0].title, shown[0].body, shown[0].tag], ['docs needs you', 'Use the <b>new</b> name?', 'xdev-agents.agent-docs']);
    page.click(toggle());
    await until(() => toggle().getAttribute('aria-pressed') === 'false', 'the switch off');
    assert.equal(page.window.localStorage.getItem('xdev-agents.notify'), null);
    asks('web', 'After?');
    await pause(700);
    assert.equal(shown.length, 1);
  });

  test('says so when the browser blocks it, and says nothing when the question is closed', async () => {
    const blocked = await open({ answer: 'denied' });
    blocked.page.click(blocked.toggle());
    await until(() => /This browser blocks notifications of this page/.test(blocked.words()), 'the sentence');
    assert.equal(blocked.toggle().getAttribute('aria-pressed'), 'false');
    const closed = await open({ answer: 'default' });
    closed.page.click(closed.toggle());
    await until(() => closed.place.asked === 1, 'the question');
    await pause(50);
    assert.equal(closed.toggle().getAttribute('aria-pressed'), 'false');
    assert.doesNotMatch(closed.words(), /blocks notifications|Notifications are on/);
  });

  test('a click opens the agent from any page, and the task that is to be checked; an answer closes the notification', async () => {
    const { page, place, toggle, shown, asks, daemon, words } = await open({ permission: 'granted', stored: 'on' }), heading = () => page.window.document.querySelector('[data-focus-home]')?.textContent;
    await until(() => toggle().getAttribute('aria-pressed') === 'true', 'on since the last visit');
    page.click(page.button('Settings'));
    await until(() => !toggle(), 'the other page');
    asks('web', 'Which port?');
    await until(() => shown.length === 1, 'the notification while another page is open');
    shown[0].onclick();
    await until(() => heading() === 'web', 'the agent');
    assert.deepEqual([shown[0].closed, place.focus, place.opened], [true, 1, []]);
    assert.deepEqual(daemon.calls.filter(({ path }) => /tasks|start|stop|send/.test(path) && path !== '/api/tasks'), [], 'nothing was answered or sent');

    daemon.changeTask('task-3', { column: 'check', report: { kind: 'done', text: 'The page is there.', at: Date.now() } });
    daemon.changeAgent('agent-web', { status: { state: 'idle', since: Date.now() } });
    await until(() => shown.length === 2, 'the task to check');
    assert.deepEqual([shown[1].title, shown[1].body], ['web has a task to check', 'Checkout page']);
    page.click(page.button('Accounts'));
    shown[1].onclick();
    await until(() => heading() === 'web' && /What to do/.test(page.dialog()?.textContent), 'the task over its agent');

    // The next one, of another agent, leads away from the task.
    asks('docs', 'Overwrite it?');
    await until(() => shown.length === 3, 'the question of docs');
    shown[2].onclick();
    await until(() => heading() === 'docs' && !page.dialog(), 'docs without the task');
    asks('backend', 'Again?');
    await until(() => shown.length === 4, 'the question of backend');
    assert.equal(shown[3].closed, undefined);
    daemon.changeAgent('agent-backend', { status: { state: 'working', since: Date.now() } });
    await until(() => shown[3].closed, 'the notification closed with the question');
    assert.match(words(), /docs/);
  });

  test('comes not while the page or another tab of it is in front', async () => {
    const here = await open({ permission: 'granted', stored: 'on' });
    here.place.front = true;
    here.asks('web', 'Seen?');
    await until(() => /Seen\?/.test(here.words()), 'the question on the page');
    await pause(700);
    assert.equal(here.shown.length, 0);

    // The other tab answers "here" as long as it is in front.
    const other = new BroadcastChannel('xdev-agents.front');
    let front = true;
    other.onmessage = ({ data }) => { if (data === 'who' && front) other.postMessage('here'); };
    try {
      // A window of jsdom that closes leaves its channel open, and that would keep this process.
      const back = await open({ permission: 'granted', stored: 'on', channel: class extends BroadcastChannel { constructor(name) { super(name); this.unref(); } } });
      back.asks('web', 'Seen there?');
      await pause(900);
      assert.equal(back.shown.length, 0);
      front = false;
      back.asks('docs', 'Seen by nobody?');
      await until(() => back.shown.length === 1, 'the notification of the tab in the back');
      // The page answers the others too, while it is in front.
      back.place.front = true;
      const answer = new Promise(done => { other.onmessage = ({ data }) => done(data); });
      other.postMessage('who');
      assert.equal(await answer, 'here');
      back.page.window.dispatchEvent(new back.page.window.Event('pagehide'));
      assert.equal(back.shown[0].closed, true, 'a page that goes takes its notifications along');
    } finally { other.close(); }
  });

  test('in the desktop app a click asks for the window, and the text has no tags for Linux', async () => {
    const { shown, place, asks, toggle } = await open({ permission: 'granted', stored: 'on', userAgent: 'Mozilla/5.0 (X11; Linux x86_64) xDevAgentsDesktop/0.1.0' });
    await until(toggle, 'the switch');
    asks('web', 'See <a href="https://example.invalid">this</a>?');
    await until(() => shown.length === 1, 'the notification');
    assert.equal(shown[0].body, 'See ‹a href="https://example.invalid">this‹/a>?');
    shown[0].onclick();
    assert.deepEqual(place.opened, [showWindowUrl]);
  });
});
