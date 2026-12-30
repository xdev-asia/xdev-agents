// The page Knowledge of the built page (dist/web) in a real browser, with the real shared memory behind it (test/agents-stand-in.cjs): every
// view at 360 and 1280 px in both themes without an error in the console or a page that is wider than the window, the same with the longest
// texts, and a run with the keyboard only. The browser is that of browser.cjs.
//   node e2e/run-knowledge-web.cjs [--shots <folder>]
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openBrowser, shotsFolder, until } = require('./browser.cjs');
const { sample, startStandIn } = require('../test/agents-stand-in.cjs');

const wide = [1280, 800], phone = [360, 780];
const shop = '/home/me/code/shop', handbook = '/home/me/code/handbook', day = 86_400_000;
const redis = { name: 'tests-need-redis', description: 'The integration tests need Redis on port 6380', text: 'Port 6379 is taken on this computer.\nStart it with `docker compose up redis`.', type: 'project' };

/** What a project has after some days: accepted, retired, not checked for long, for all projects, and four that wait. */
async function fill(daemon) {
  const { memory, clock } = daemon, [work, personal] = daemon.state.accounts, now = Date.now();
  memory.settings({ project: shop, on: true, accounts: [work.id, personal.id] });
  const accept = async (name, input) => { const id = await daemon.remember(name, input); await memory.judge({ project: shop, items: [{ proposal: id, accept: true }] }); };
  clock.now = now - 100 * day;
  await accept('leader', { name: 'who-approves-refunds', description: 'Refunds above 500 euros are approved by finance', text: 'The old page says support. The policy of March says finance.', type: 'project' });
  clock.now = now - 3 * day;
  await accept('web', redis);
  await accept('leader', { name: 'use-pnpm', description: 'Install with pnpm, not npm', text: '', type: 'feedback' });
  await accept('backend', { name: 'staging-address', description: 'Where the staging shop is', text: 'It moved. Look into the wiki, page “Servers”.', type: 'reference' });
  await memory.retire({ project: shop, name: 'staging-address', reason: 'The wiki page is gone.' });
  await memory.save({ project: shop, everyone: true, description: 'Answer in Vietnamese, write code and commits in English', text: '', type: 'user' });
  const from = memory.read(daemon.state.agents.find(({ name }) => name === 'web'), 'memory:tests-need-redis').from;
  clock.now = now - 20 * 60_000;
  await daemon.remember('web', { name: 'error-texts', description: 'Error texts of the payment form come from `locale/errors.json`', text: 'Do not write them into the component. A test compares the keys of all languages.', type: 'project' });
  await daemon.remember('backend', { ...redis, text: 'Redis 7 on port 6380, with `appendonly no`.', from });
  await daemon.remember('leader', { ...redis, text: 'Redis 8 on port 6380.', from });
  await daemon.remember('leader', { name: 'use-pnpm', retire: 'The project moved to npm workspaces yesterday.' });
  clock.now = undefined;
  const own = join(daemon.memoryFolder, 'accounts', 'Work', 'projects', '-home-me-code-shop', 'memory');
  mkdirSync(own, { recursive: true });
  for (const [name, text] of [['small-commits', 'One thing in each commit, with the reason in its text.'], ['the-key', `sk-ant-api03-${'a1B2'.repeat(20)}`]]) writeFileSync(join(own, `${name}.md`), `---\nname: ${name}\ndescription: About ${name.replace('-', ' ')}\nmetadata:\n  type: feedback\n---\n\n${text}\n`);
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'xdev-knowledge-web-'));
  const daemon = await startStandIn(sample());
  let browser;
  try {
    [browser] = await Promise.all([openBrowser(root, shotsFolder()), fill(daemon)]);
    const { problems, run, send, shot, shows } = browser;
    const resize = ([width, height]) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 700 });
    const find = name => `[...document.querySelectorAll('button, [role="menuitem"], summary')].find(item => [item.getAttribute('aria-label'), item.textContent].some(text => text?.replace(/\\s+/g, ' ').trim() === ${JSON.stringify(name)}))`;
    const click = name => until(() => run(`(() => { const found = ${find(name)}; if (!found || found.disabled) return false; found.click(); return true; })()`), `the control ${name}`);
    const noDialog = () => until(() => run(`!document.querySelector('[role="dialog"], [role="alertdialog"]')`), 'the dialog closed');
    const page = async () => {
      await until(() => run(`(() => { const found = [...document.querySelectorAll('nav button')].find(item => /^Knowledge/.test(item.textContent)); found?.click(); return !!found; })()`), 'Knowledge in the navigation');
      await shows(/What agents wrote down about a project/);
    };
    const fits = async what => {
      await until(() => run(`document.getAnimations().every(item => item.playState !== 'running' || item.effect.getComputedTiming().endTime === Infinity)`), 'the end of the animations');
      const over = await run(`(() => {
        const wider = [document.documentElement, ...document.querySelectorAll('main, [role="dialog"], [role="alertdialog"], .app-box')].filter(item => item.scrollWidth > item.clientWidth + 1).map(item => item.tagName + '.' + item.className);
        const out = [...document.querySelectorAll('main button, main input, main select, [role="dialog"] button, [role="dialog"] input, [role="alertdialog"] button')]
          .filter(item => { const box = item.getBoundingClientRect(); return box.width && (box.left < -1 || box.right > innerWidth + 1); }).map(item => item.getAttribute('aria-label') ?? item.textContent);
        // A frame that is wider than what holds it is cut off there, and nothing scrolls.
        const cut = [...document.querySelectorAll('.app-quote, .app-box, .app-memory')].filter(item => item.getBoundingClientRect().right > item.parentElement.getBoundingClientRect().right + 1).map(item => 'cut off: ' + item.className);
        return [...wider, ...out, ...cut];
      })()`);
      assert.deepEqual(over, [], `${what} is wider than the window`);
    };
    const opened = text => until(() => run(`(() => { const found = [...document.querySelectorAll('.app-memory')].find(item => item.textContent.includes(${JSON.stringify(text)})); found?.click(); return !!found; })()`), `the memory ${text}`);

    async function views(mark) {
      const see = async name => { await fits(`${name} (${mark})`); await shot(`knowledge-${name}-${mark}`); };
      await shows(/To check/);
      await see('list');
      await run(`document.querySelector('#knowledge-again').scrollIntoView()`);
      await see('list-below');
      await opened('The integration tests need Redis');
      await shows(/Written by/);
      await see('memory');
      await click('Change…');
      await shows(/Agents see this line first/);
      await see('change');
      await click('Cancel');
      await until(() => run(`document.querySelectorAll('[role="dialog"]').length === 1`), 'the form closed');
      await click('Close');
      await noDialog();
      await click('Settings…');
      await shows(/Accounts that take part/);
      await see('settings');
      await click('Cancel');
      await noDialog();
      await click('More of Knowledge');
      await click('Take over from Claude Code…');
      await shows(/It looks like it holds/);
      await see('take-over');
      await click('Cancel');
      await noDialog();
      await run(`(() => { const select = document.querySelector('main select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, ${JSON.stringify(handbook)}); select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await shows(/Shared memory is off for handbook/);
      await see('off');
      await run(`(() => { const select = document.querySelector('main select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, ${JSON.stringify(shop)}); select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await shows(/Accept all 4/);
      await run(`document.querySelector('main h1').scrollIntoView()`);
    }

    await resize(wide);
    await send('Page.navigate', { url: daemon.url });
    await page();
    for (const theme of ['Dark', 'Light']) {
      await run(`document.querySelector('[aria-label="${theme}"], [title="${theme}"]').click()`);
      for (const size of [wide, phone]) { await resize(size); await views(`${theme.toLowerCase()}-${size[0]}`); }
    }

    await keyboard();
    await longest();
    assert.deepEqual(problems, [], 'errors in the console');
    console.log('The page Knowledge works in a browser.');

    /** The person decides four proposals and opens a memory without a mouse: the focus is never lost to the start of the page. */
    async function keyboard() {
      const codes = { Tab: 9, Enter: 13, Escape: 27 };
      const key = async name => {
        const more = { key: name, code: name, windowsVirtualKeyCode: codes[name] }, text = name === 'Enter' ? '\r' : undefined;
        await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...more, ...(text ? { text } : {}) });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...more });
      };
      await resize(wide);
      const at = () => run(`(() => { const item = document.activeElement; return item === document.body ? 'nothing' : (item.getAttribute('aria-label') ?? item.textContent).replace(/\\s+/g, ' ').trim(); })()`);
      const to = async (pattern, what) => { for (let step = 0; step < 60; step++) { if (pattern.test(await at())) return; await key('Tab'); } throw new Error(`${what} is not reached with Tab; at ${await at()}`); };
      await run(`document.querySelector('main select').focus()`);
      await to(/^Accept “Error texts/, 'the first proposal');
      const ring = await run(`(() => { const { outlineStyle, outlineWidth, boxShadow } = getComputedStyle(document.activeElement); return outlineStyle !== 'none' && outlineWidth !== '0px' || boxShadow !== 'none'; })()`);
      assert.equal(ring, true, 'the focus is seen');
      await key('Enter');
      await until(async () => /^Accept “The integration tests/.test(await at()), 'the next proposal has the focus');
      await key('Enter');
      await until(async () => /^Use this text “The integration tests/.test(await at()), 'the other text of the same memory');
      await to(/^Refuse “The integration tests/, 'Refuse');
      await key('Enter');
      await until(async () => /^Accept “Install with pnpm/.test(await at()), 'the last one');
      await key('Enter');
      await until(() => run(`!document.querySelector('#knowledge-check')`), 'nothing to check');
      await until(async () => await at() !== 'nothing', 'the focus is on the page');
      await to(/^Error texts of the payment form/, 'the memory that was accepted');
      await key('Enter');
      await shows(/Written by/);
      await until(() => run(`!!document.activeElement.closest('[role="dialog"]')`), 'the focus is in the drawer');
      await key('Escape');
      await noDialog();
      await until(async () => /^Error texts of the payment form/.test(await at()), 'back at the memory');
    }

    async function longest() {
      const word = 'a-word-without-any-space-'.repeat(8), text = `${word}${word}\n${'Text of an agent. '.repeat(200)}`.slice(0, 4_000);
      for (const agent of daemon.state.agents) agent.name = agent.name === 'web' ? `web-${'n'.repeat(76)}` : agent.name;
      await daemon.memory.remember(daemon.state.agents.find(({ name }) => name.startsWith('web-')), { name: 'n'.repeat(64), description: word.slice(0, 200), text, type: 'reference' });
      for (const size of [phone, wide]) {
        await resize(size);
        await shows(/Show all 4,000 characters/);
        await fits('the longest proposal');
        await shot(`knowledge-longest-${size[0]}`);
      }
      await click('Show all 4,000 characters');
      await shows(/Show less/);
      await fits('all of the longest proposal');
    }
  } finally {
    await browser?.close();
    await daemon.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
