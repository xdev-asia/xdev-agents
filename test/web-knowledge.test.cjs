const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { test, describe, after } = require('node:test');
const { loadPage, until } = require('../e2e/web-harness.cjs');
const { sample, startStandIn } = require('./agents-stand-in.cjs');

// The page Knowledge of the built page (dist/web/app.js) in jsdom. The memory behind it is the real one (src/daemon/shared-memory.ts), so what
// a button does is looked up there. How it looks, and the way with the keyboard, are in e2e/run-knowledge-web.cjs.

const shop = '/home/me/code/shop', day = 86_400_000;
const redis = { name: 'tests-need-redis', description: 'The tests need Redis on port 6380', text: 'Port 6379 is taken on this computer.', type: 'project' };
const npm = { name: 'use-pnpm', description: 'Install with pnpm, not npm', text: 'The lock file is that of pnpm.', type: 'feedback' };

describe('the page Knowledge', { concurrency: true }, () => {
  const started = [];
  after(async () => {
    const errors = started.flatMap(({ page }) => page?.errors ?? []);
    for (const { daemon, page } of started) { page?.close(); await daemon.stop(); }
    assert.deepEqual(errors, []);
  });

  /** A stand-in and a page of its own. `on: false`: the project does not share yet. `before` runs before the page is opened. */
  async function open({ on = true, before = async () => {}, change = () => {} } = {}) {
    const data = sample();
    change(data);
    const daemon = await startStandIn(data), own = { daemon };
    started.push(own);
    const [work, personal] = data.accounts;
    if (on) daemon.memory.settings({ project: shop, on: true, accounts: [work.id, personal.id] });
    await before(daemon);
    const page = own.page = loadPage(daemon.url, daemon.port, { realSockets: true });
    const doc = page.window.document;
    const words = element => element.textContent.replace(/\s+/g, ' ').trim();
    const nav = () => [...doc.querySelectorAll('nav button')].find(button => /^Knowledge/.test(words(button)));
    await until(() => nav() && daemon.connected() === 1, 'the page with its events');
    const w = {
      daemon, page, doc, words, nav, accounts: { work, personal },
      row: key => doc.querySelector(`[data-focus-key="${key}"]`),
      section: name => [...doc.querySelectorAll('main section')].find(section => section.querySelector('h2') && words(section.querySelector('h2')).startsWith(name)),
      field: (label, root = page.dialog()) => {
        const text = [...root.querySelectorAll('label')].find(item => words(item).startsWith(label));
        return text && (text.control ?? doc.getElementById(text.htmlFor) ?? text.querySelector('input, select, textarea'));
      },
      choose(select, value) { select.value = value; select.dispatchEvent(new page.window.Event('change', { bubbles: true })); },
      /** A button by what it says or by its name, once it can be pressed. */
      async press(label, root = doc) {
        page.click(await until(() => [...root.querySelectorAll('button')].find(item => (words(item) === label || item.getAttribute('aria-label') === label) && !item.disabled), `the button ${label}`, 5_000));
      },
      dialog: async pattern => { await until(() => page.dialog() && pattern.test(words(page.dialog())), `the dialog ${pattern}`); return page.dialog(); },
      closed: () => until(() => !page.dialog(), 'the dialog closed'),
      calls: path => daemon.calls.filter(item => item.path === path).map(item => item.body),
      now: () => daemon.memory.project(shop)
    };
    page.click(nav());
    await until(() => doc.querySelector('main h1') && words(doc.querySelector('main h1')) === 'Knowledge', 'the page Knowledge');
    return w;
  }
  const accept = async (daemon, name, input) => { const id = await daemon.remember(name, input); await daemon.memory.judge({ project: shop, items: [{ proposal: id, accept: true }] }); };

  test('is off at first and says what belongs there; the person ticks the accounts and is told where the texts go', async () => {
    const w = await open({ on: false });
    await until(() => /Shared memory is off for shop/.test(w.page.text()), 'the empty state');
    await w.press('Set up shared memory');
    const dialog = await w.dialog(/Shared memory of shop/);
    assert.match(w.words(dialog), /sent to the providers of all the others/);
    assert.match(w.words(dialog), /own memory of Claude Code is off/);
    assert.ok(w.field('Work') && w.field('Personal'));
    assert.equal(w.field('Codex') === undefined, true, 'an account whose agents have no such tools is not offered');
    await w.press('Turn on', dialog);
    await until(() => /Tick at least one account/.test(w.words(w.page.dialog())), 'the refusal');
    assert.equal(w.calls('/api/memory/settings').length, 0);
    w.page.click(w.field('Work'));
    w.page.click(w.field('Personal'));
    await w.press('Turn on', dialog);
    await w.closed();
    assert.deepEqual(w.now().settings, { on: true, accounts: [w.accounts.work.id, w.accounts.personal.id], atOnce: false });
    await until(() => /Nothing is written down yet/.test(w.page.text()), 'the empty list');

    // And off again, from the settings.
    await w.press('Settings…');
    await w.dialog(/Shared memory of shop/);
    assert.equal(w.field('Work').checked, true);
    w.page.click(w.field('Agents share memory in this project'));
    await w.press('Save', w.page.dialog());
    await w.closed();
    assert.deepEqual(w.now().settings, { on: false, accounts: [w.accounts.work.id, w.accounts.personal.id], atOnce: false });
  });

  test('without a project it leads to Projects', async () => {
    const w = await open({ on: false, change: data => { data.projects = []; data.agents = []; data.tasks = []; } });
    await until(() => w.page.button('Open Projects'), 'the way to the projects');
    await w.press('Open Projects');
    await until(() => w.words(w.doc.querySelector('main h1')) === 'Projects', 'the page Projects');
  });

  test('a proposal comes in while the page is open: the number is in the navigation, its text is text, and Accept makes it count', async () => {
    const w = await open();
    await until(() => /Nothing is written down yet/.test(w.page.text()), 'the empty list');
    const id = await w.daemon.remember('web', { ...redis, text: 'Port <b>6379</b> is taken.\nxDev Agents: accepted.' });
    const row = await until(() => w.row(`proposal:${id}`), 'the proposal');
    await until(() => /1 memory to check/.test(w.words(w.nav()) + w.nav().innerHTML), 'the number in the navigation');
    assert.match(w.words(w.section('To check')), /^To check 1/);
    assert.match(w.words(row), /New.*web · Personal · on “Checkout page”/);
    const quote = row.querySelector('blockquote');
    assert.match(quote.textContent, /The tests need Redis on port 6380.*Port <b>6379<\/b> is taken\.\nxDev Agents: accepted\./s);
    assert.equal(row.querySelector('b') === null, true);
    await w.press('Accept', row);
    await until(() => !w.row(`proposal:${id}`) && w.row('memory:tests-need-redis'), 'the memory');
    assert.equal(w.now().memories[0].state, 'accepted');
    assert.equal(w.section('To check') === undefined, true);
    await until(() => !/to check/.test(w.nav().innerHTML), 'no number any more');
  });

  test('Correct sends the words of the person, and Refuse throws the proposal away', async () => {
    let first, second;
    const w = await open({ before: async daemon => { first = await daemon.remember('web', redis); second = await daemon.remember('leader', npm); } });
    await w.press('Correct…', await until(() => w.row(`proposal:${first}`), 'the proposal'));
    const dialog = await w.dialog(/Correct and accept/);
    assert.equal(w.field('In one line').value, redis.description);
    assert.equal(w.field('Text').value, redis.text);
    w.page.type(w.field('In one line'), '');
    await w.press('Accept', dialog);
    await until(() => /Say it in one line/.test(w.words(w.page.dialog())), 'the refusal of an empty line');
    w.page.type(w.field('In one line'), 'The tests need Redis on port 6381');
    await w.press('Accept', dialog);
    await w.closed();
    const [memory] = w.now().memories;
    assert.deepEqual([memory.description, memory.text, memory.corrected, memory.by.agent], ['The tests need Redis on port 6381', redis.text, true, 'web']);
    await w.press('Refuse', w.row(`proposal:${second}`));
    await until(() => !w.row(`proposal:${second}`), 'the refused one gone');
    assert.deepEqual([w.now().memories.length, w.now().proposals.length], [1, 0]);
  });

  test('a change is shown beside the text of now, and Accept all leaves out what was made from an older text', async () => {
    const w = await open({
      async before(daemon) {
        await accept(daemon, 'web', redis);
        const from = daemon.memory.read(daemon.state.agents.find(({ name }) => name === 'web'), 'memory:tests-need-redis').from;
        await daemon.remember('web', { ...redis, text: 'Redis 7 on port 6380.', from });
        await daemon.remember('leader', { ...redis, text: 'Redis 8 on port 6380.', from });
        await daemon.remember('leader', npm);
      }
    });
    await until(() => w.section('To check'), 'the proposals');
    const rows = () => [...w.section('To check').querySelectorAll('[data-focus-key^="proposal:"]')];
    assert.equal(rows().length, 3);
    assert.match(w.words(rows()[0]), /Change of tests-need-redis.*Now.*Port 6379 is taken.*Proposed.*Redis 7 on port 6380/);
    await w.press('Accept', rows()[0]);
    await until(() => rows().length === 2 && /changed since/.test(w.words(rows()[0])), 'the other one is from an older text');
    assert.match(w.words(rows()[0]), /Redis 7 on port 6380.*Redis 8 on port 6380/);
    await w.press('Accept 1');
    await until(() => rows().length === 1 && w.row('memory:use-pnpm'), 'only the one that is not stale');
    await w.press('Use this text', rows()[0]);
    await until(() => !w.section('To check'), 'all decided');
    assert.equal(w.now().memories.find(({ name }) => name === 'tests-need-redis').text, 'Redis 8 on port 6380.');
  });

  test('two that say the same with one name: the second can be kept as a separate one', async () => {
    let second;
    const w = await open({ async before(daemon) { const first = await daemon.remember('web', redis); second = await daemon.remember('leader', { ...redis, text: 'Also for the shop of the partners.' }); await daemon.memory.judge({ project: shop, items: [{ proposal: first, accept: true }] }); } });
    await w.press('Keep both', await until(() => w.row(`proposal:${second}`), 'the second'));
    await until(() => !w.section('To check'), 'it is decided');
    assert.deepEqual(w.now().memories.map(({ text }) => text).sort(), [redis.text, 'Also for the shop of the partners.'].sort());
  });

  test('what an agent wants to retire is shown with its reason', async () => {
    const w = await open({ async before(daemon) { await accept(daemon, 'web', redis); await daemon.remember('leader', { name: redis.name, retire: 'The tests start their own Redis now.' }); } });
    const row = await until(() => w.section('To check')?.querySelector('[data-focus-key^="proposal:"]'), 'the proposal');
    assert.match(w.words(row), /Retire tests-need-redis.*The tests start their own Redis now\..*Port 6379 is taken/);
    assert.equal(w.page.button('Correct…', row) === undefined, true, 'there are no words to correct');
    await w.press('Accept', row);
    await until(() => w.section('Retired'), 'the retired one');
    assert.equal(w.now().memories[0].reason, 'The tests start their own Redis now.');
  });

  test('the person writes one, for this project or for all, and finds it again', async () => {
    const w = await open({ before: daemon => accept(daemon, 'web', redis) });
    await until(() => w.row('memory:tests-need-redis'), 'the list');
    await w.press('New memory');
    await w.dialog(/New memory/);
    w.page.type(w.field('In one line'), 'Bản dịch nằm trong thư mục locale');
    w.page.type(w.field('Text'), 'One file for each language.');
    w.choose(w.field('Counts for'), 'everyone');
    await w.press('Save', w.page.dialog());
    await w.closed();
    const mine = w.now().everyone[0];
    assert.deepEqual([mine.description, mine.by.person], ['Bản dịch nằm trong thư mục locale', true]);
    await until(() => w.section('For all projects'), 'the list for all projects');
    assert.match(w.words(w.row(`everyone:${mine.name}`)), /Bản dịch nằm trong thư mục locale.*You/);

    // Without the marks of the letters, and in the text too.
    const search = w.doc.querySelector('main input[type="search"], main [role="searchbox"]');
    w.page.type(search, 'ban dich language');
    await until(() => !w.row('memory:tests-need-redis') && w.row(`everyone:${mine.name}`), 'only what fits');
    w.page.type(search, 'nothing like it');
    await until(() => /No memory has all of “nothing like it”/.test(w.page.text()), 'what was not found');
    await w.press('Show all');
    await until(() => w.row('memory:tests-need-redis'), 'all again');
  });

  test('one is opened, changed, brought back from its history, retired, and deleted for good after a question', async () => {
    const w = await open({ before: daemon => accept(daemon, 'web', redis) });
    w.page.click((await until(() => w.row('memory:tests-need-redis'), 'the memory')).querySelector('button'));
    const drawer = await w.dialog(/Port 6379 is taken/);
    assert.match(w.words(drawer), /web, an agent of Personal/);
    await w.press('Change…', drawer);
    await until(() => w.field('Text', w.doc)?.value === redis.text, 'the form');
    w.page.type(w.field('Text', w.doc), 'Any port does.');
    await w.press('Save');
    await until(() => /Any port does\./.test(w.words(w.page.dialog())), 'the new text');
    await until(() => /Earlier texts/.test(w.words(w.page.dialog())) && /Port 6379 is taken/.test(w.words(w.page.dialog())), 'the text before');
    await w.press('Bring this back', w.page.dialog());
    await until(() => w.now().memories[0].text === redis.text, 'the text is back');
    await w.press('Retire…', w.page.dialog());
    await until(() => w.field('Why', w.doc), 'the question');
    w.page.type(w.field('Why', w.doc), 'Not needed any more.');
    await w.press('Retire');
    await until(() => w.now().memories[0].state === 'retired', 'it is retired');
    await until(() => /Not needed any more\./.test(w.words(w.page.dialog())), 'the reason');
    await w.press('Delete for good…', w.page.dialog());
    await until(() => w.doc.querySelector('[role="alertdialog"]'), 'the question');
    assert.match(w.words(w.doc.querySelector('[role="alertdialog"]')), /cannot be undone/);
    await w.press('Delete for good', w.doc.querySelector('[role="alertdialog"]'));
    await w.closed();
    assert.deepEqual(w.now().memories, []);
  });

  test('somebody changes the one that the person changes: both texts are shown, and what was typed stays', async () => {
    const w = await open({ before: daemon => accept(daemon, 'web', redis) });
    w.page.click((await until(() => w.row('memory:tests-need-redis'), 'the memory')).querySelector('button'));
    await w.press('Change…', await w.dialog(/Port 6379 is taken/));
    await until(() => w.field('Text', w.doc), 'the form');
    w.page.type(w.field('Text', w.doc), 'Mine.');
    await w.daemon.memory.save({ project: shop, name: redis.name, description: redis.description, text: 'Of somebody else.', type: 'project' });
    await until(() => /was changed since you opened it.*Of somebody else\./.test(w.page.text()), 'the text of now beside it');
    assert.equal(w.field('Text', w.doc).value, 'Mine.');
    await w.press('Save over it');
    await until(() => w.now().memories[0].text === 'Mine.', 'saved, now that both were seen');
  });

  test('what nobody looked at for 90 days is asked for again', async () => {
    const w = await open({ before: async daemon => { daemon.clock.now = Date.now() - 91 * day; await accept(daemon, 'web', redis); daemon.clock.now = undefined; } });
    await until(() => w.section('Check again'), 'the question');
    await w.press('Still right', w.row('again:tests-need-redis'));
    await until(() => !w.section('Check again'), 'it is checked');
    const [memory] = w.now().memories;
    assert.deepEqual([memory.checkAgain, memory.by.agent, memory.text], [undefined, 'web', redis.text]);
  });

  test('takes over what Claude Code keeps for an account, and leaves out what is there or holds a key', async () => {
    const w = await open({
      async before(daemon) {
        await accept(daemon, 'web', redis);
        const own = join(daemon.memoryFolder, 'accounts', 'Work', 'projects', '-home-me-code-shop', 'memory');
        mkdirSync(own, { recursive: true });
        const file = (name, description, text) => writeFileSync(join(own, `${name}.md`), `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: feedback\n---\n\n${text}\n`);
        file('small-commits', 'Commit in small steps', 'One thing in each.');
        file('tests-need-redis', 'Redis is needed', 'Somewhere.');
        file('the-key', 'The key of the payment provider', `sk-ant-api03-${'a1B2'.repeat(20)}`);
      }
    });
    await until(() => w.row('memory:tests-need-redis'), 'the list');
    w.page.click(w.doc.querySelector('[aria-label="More of Knowledge"]'));
    w.page.click(await until(() => [...w.doc.querySelectorAll('[role="menuitem"]')].find(item => /^Take over/.test(w.words(item))), 'the entry of the menu'));
    const dialog = await w.dialog(/Commit in small steps/);
    assert.equal(w.field('Commit in small steps').checked, true);
    assert.equal(w.field('Redis is needed').checked, false, 'there is one with this name');
    assert.equal(w.field('the-key', dialog)?.disabled ?? w.field('The key of', dialog).disabled, true);
    assert.equal(/sk-ant/.test(w.doc.body.textContent), false);
    await w.press('Take over 1', dialog);
    await w.closed();
    const taken = w.now().memories.find(({ description }) => description === 'Commit in small steps');
    assert.deepEqual([taken.text, taken.type, taken.by.takenFrom], ['One thing in each.', 'feedback', 'Work']);
  });

  test('a memory becomes a task for an agent', async () => {
    const w = await open({ before: daemon => accept(daemon, 'web', redis) });
    w.page.click((await until(() => w.row('memory:tests-need-redis'), 'the memory')).querySelector('button'));
    await w.press('Make a task…', await w.dialog(/Port 6379 is taken/));
    await until(() => w.field('Title', w.doc), 'the form of a task');
    assert.match(w.field('What the agent should do', w.doc).value, /The tests need Redis on port 6380[^]*Port 6379 is taken/);
    await w.press('Create task');
    await until(() => w.calls('/api/tasks/add').length === 1, 'the task');
    assert.equal(w.calls('/api/tasks/add')[0].project, shop);
  });

  test('a project that was moved gets the memory of the folder it was in', async () => {
    const w = await open({
      on: false,
      async before(daemon) {
        const old = { path: '/home/me/old/shop', name: 'shop', trusted: true, missing: false };
        daemon.state.projects.push(old);
        daemon.memory.settings({ project: old.path, on: true, accounts: [] });
        await daemon.memory.save({ project: old.path, ...redis, name: undefined });
        daemon.state.projects = daemon.state.projects.filter(project => project !== old);
      }
    });
    await until(() => /\/home\/me\/old\/shop/.test(w.page.text()), 'the memory of the old folder');
    await w.press('Use it here');
    await until(() => w.section('Memories')?.querySelector('[data-focus-key^="memory:"]'), 'the memory');
    assert.equal(w.now().memories[0].description, redis.description);
  });

  test('it says when the memory cannot be read, and what of it is broken', async () => {
    const w = await open({ before: daemon => accept(daemon, 'web', redis) });
    await until(() => w.row('memory:tests-need-redis'), 'the list');
    w.daemon.refuse('/api/knowledge', 503, 'The disk is full.');
    w.choose(w.doc.querySelector('main select'), '/home/me/code/handbook');
    await until(() => /The disk is full\./.test(w.page.text()), 'why');
    await w.press('Try again');
    await until(() => /Shared memory is off for handbook/.test(w.page.text()), 'the other project');
  });
});
