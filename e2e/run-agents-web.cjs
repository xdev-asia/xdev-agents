// The Agents page of the built page (dist/web) in a real browser, against the stand-in of test/agents-stand-in.cjs under the daemon's CSP:
// every view at 360 and 1280 px in both themes without an error in the console or a page that is wider than the window, the same with the
// longest names and texts, a run with the keyboard only, and what only a browser does with a terminal: a link of a program, the text for a
// screen reader, and a stream that the CSP refuses. The browser is that of browser.cjs.
//   node e2e/run-agents-web.cjs [--shots <folder>]
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openBrowser, shotsFolder, until } = require('./browser.cjs');
const { sample, startStandIn } = require('../test/agents-stand-in.cjs');

const wide = [1280, 800], phone = [360, 780];

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'xdev-agents-web-'));
  const daemon = await startStandIn();
  let browser;
  try {
    browser = await openBrowser(root, shotsFolder());
    const { problems, run, send, shot, shows } = browser;
    const resize = ([width, height]) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 700 });
    const click = name => until(() => run(`(() => { const found = [...document.querySelectorAll('button, [role="tab"], [role="menuitem"], [data-focus-key^="task:"]')].find(item => (item.getAttribute('aria-label') ?? item.textContent).replace(/\\s+/g, ' ').trim() === ${JSON.stringify(name)}); found?.click(); return !!found; })()`), `the control ${name}`);
    const tab = name => run(`document.querySelector('#agents-tab-${name}').click()`);
    const noDialog = () => until(() => run(`!document.querySelector('[role="dialog"], [role="alertdialog"]')`), 'the dialog closed');
    /** Nothing is cut off at the side: not the page, and not what it scrolls in or shows above it. */
    const fits = async what => {
      // A panel that still slides in is outside for a moment. The dot of an agent that works moves for ever.
      await until(() => run(`document.getAnimations().every(item => item.playState !== 'running' || item.effect.getComputedTiming().endTime === Infinity)`), 'the end of the animations');
      const over = await run(`(() => {
        const wider = [document.documentElement, ...document.querySelectorAll('main, [role="dialog"], [role="alertdialog"], .app-agent-side')].filter(item => item.scrollWidth > item.clientWidth + 1).map(item => item.tagName + '.' + item.className);
        const out = [...document.querySelectorAll('main button, main input, main select, main textarea, [role="dialog"] button, [role="alertdialog"] button')]
          .filter(item => { const box = item.getBoundingClientRect(); return box.width && !item.closest('.xterm') && (box.left < -1 || box.right > innerWidth + 1); }).map(item => item.getAttribute('aria-label') ?? item.textContent);
        return [...wider, ...out];
      })()`);
      assert.deepEqual(over, [], `${what} is wider than the window`);
    };

    /** Each view once: a screenshot, and its width. `mark` begins the name of the screenshots. */
    async function views(mark, agent, task) {
      const see = async name => { await fits(`${name} (${mark})`); await shot(`${name}-${mark}`); };
      await see('agents');
      await click(`Open ${agent}`);
      await until(() => run(`document.querySelector('.xterm-rows')?.innerText.trim().length > 0`), 'the terminal');
      await see('agent');
      await run(`document.querySelector('.app-agent-side').scrollIntoView()`);
      await see('agent-tasks');
      await click('All agents');
      await tab('tasks');
      await shows(/To check/);
      await see('tasks');
      await run(`document.querySelector('[data-focus-key="task:${task}"]').click()`);
      await shows(/What to do/);
      await see('task');
      await click('Close');
      await noDialog();
      await click('New task');
      await shows(/What the agent should do/);
      await see('new-task');
      await click('Cancel');
      await tab('agents');
      await click('New agent');
      await shows(/A worktree of its own/);
      await see('new-agent');
      await click('Cancel');
      await noDialog();
    }

    await resize(wide);
    await send('Page.navigate', { url: daemon.url });
    await shows(/Allow "npm install stripe"/);
    assert.equal(await run('document.title'), '(1) xDev Agents');
    assert.deepEqual(await run(`(() => { const said = document.querySelector('main [role="status"]'); return [said.textContent, said.offsetHeight <= 1]; })()`), ['1 agent needs you', true], 'said to a screen reader, and not drawn');
    for (const theme of ['Dark', 'Light']) {
      await run(`document.querySelector('[aria-label="${theme}"], [title="${theme}"]').click()`);
      for (const size of [wide, phone]) {
        await resize(size);
        await views(`${theme.toLowerCase()}-${size[0]}`, 'backend', 'task-6');
      }
    }
    // The other states of an agent that is open, and the sign-in of this computer.
    for (const size of [wide, phone]) {
      await resize(size);
      for (const [name, text] of [['docs', /Messages wait/], ['tests', /Messages and tasks/], ['release', /release is stopped/]]) {
        await click(`Open ${name}`);
        await shows(text);
        await fits(name);
        await shot(`agent-${name}-${size[0]}`);
        await click('All agents');
      }
    }
    for (const size of [phone, wide]) {
      await resize(size);
      await click('Accounts');
      await shows(/This computer/);
      await fits('Accounts');
      await shot(`accounts-${size[0]}`);
      await click('Use a sign-in of this computer');
      await shows(/Folder with the sign-in/);
      await fits('the sign-in of this computer');
      await shot(`link-account-${size[0]}`);
      await click('Cancel');
      await noDialog();
    }
    // The page's name comes with how many agents need the person.
    await until(() => run(`(() => { const found = [...document.querySelectorAll('nav button')].find(item => /^Agents\\W*1 agent needs you/.test(item.textContent)); found?.click(); return !!found; })()`), 'Agents in the navigation, with what waits');

    await terminals();
    await waiting();
    await keyboard();
    await longest();

    assert.deepEqual(problems, [], 'errors in the console');
    console.log('The Agents page works in a browser.');

    async function terminals() {
      const rows = () => run(`document.querySelector('.xterm-rows')?.innerText ?? ''`);
      daemon.state.screens['terminal-web'] = ['See \x1b]8;;https://example.invalid/other?a=1\x1b\\the documentation\x1b]8;;\x1b\\ and \x1b]8;;javascript:alert(1)\x1b\\this one\x1b]8;;\x1b\\.', '> '];
      await resize(wide);
      await click('Open web');
      await until(async () => /the.documentation/.test(await rows()), 'the terminal of web');
      await run(`window.opened = []; window.open = (...given) => { window.opened.push(given); return null; }; true`);
      /** A click of the mouse on a column of the first row, as the person sees it. */
      const press = async column => {
        const [x, y] = await run(`(() => { const box = document.querySelector('.xterm-screen').getBoundingClientRect(), term = document.querySelector('.xterm-rows'); return [box.left + (${column} + 0.5) * box.width / ${daemon.terminals.find(item => item.id === 'terminal-web').cols}, box.top + term.firstElementChild.getBoundingClientRect().height / 2]; })()`);
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
      };
      await until(async () => { await press(8); return run(`!!document.querySelector('[role="dialog"], [role="alertdialog"]')`); }, 'the question before the link opens');
      await shows(/https:\/\/example\.invalid\/other\?a=1/);
      await shot('terminal-link');
      assert.deepEqual(await run('window.opened'), [], 'nothing opens before the answer');
      await click('Open address');
      await noDialog();
      assert.deepEqual(await run('window.opened'), [['https://example.invalid/other?a=1', '_blank', 'noopener,noreferrer']]);
      await press(26);
      assert.equal(await run(`!!document.querySelector('[role="dialog"], [role="alertdialog"]')`), false, 'no address of another kind');

      // A screen reader gets the rows only with the switch.
      await send('Accessibility.enable');
      const read = async () => (await send('Accessibility.getFullAXTree')).nodes.filter(node => !node.ignored).map(node => node.name?.value ?? '').join('\n');
      assert.doesNotMatch(await read(), /the documentation/);
      await run(`document.querySelector('.app-term-bar [role="switch"]').click()`);
      await until(async () => /the documentation/.test(await read()), 'the rows for a screen reader');
      for (const size of [phone, wide]) { await resize(size); await fits('the bar of the terminal'); await shot(`terminal-reader-${size[0]}`); }
      await run(`document.querySelector('.app-term-bar [role="switch"]').click()`);
      await send('Accessibility.disable');
      await click('All agents');

      // The page was loaded before the daemon had a terminal host: its CSP does not name the port of the streams.
      daemon.streamsOn(1);
      const before = problems.length;
      await click('Open web');
      await shows(/This terminal is not connected/);
      await shows(/loaded before the terminals were ready/);
      await fits('a terminal that is not connected');
      await shot('terminal-refused');
      await until(() => problems.length > before, 'the word of the browser about it');
      for (const problem of problems.splice(before)) assert.match(problem, /Content Security Policy|connect-src/);
      daemon.streamsOn(undefined);
      await click('Load the page again');
      await until(() => run(`window.opened === undefined && [...document.querySelectorAll('button')].some(item => item.getAttribute('aria-label') === 'Open web')`), 'the page again, signed in');
      await click('Open web');
      await until(async () => /the.documentation/.test(await rows()), 'the terminal again');
      await click('All agents');
    }

    /** What the page says when something waits for the person or could not be done. */
    async function waiting() {
      const fill = text => run(`(() => { const box = document.querySelector('.app-message textarea'); box.focus(); return document.activeElement === box; })()`).then(() => send('Input.insertText', { text }));
      daemon.failTurn('agent-web', 'task-3', 'Please run /login');
      await until(async () => await run('document.title') === '(2) xDev Agents', 'the failed turn in the title');
      for (const size of [wide, phone]) { await resize(size); await fits('a failed turn'); await shot(`failed-turn-${size[0]}`); }
      await click('Open docs');
      await shows(/Replies on “Describe the refund process”/);
      await fill('Support approves it.');
      daemon.changeTask('task-7', {});
      await shows(/This reply is for “Describe the refund process”/);
      for (const size of [wide, phone]) { await resize(size); await run(`document.querySelector('.app-message').scrollIntoView()`); await fits('a reply for another task'); await shot(`reply-target-${size[0]}`); }
      await click('Reply on that one instead');
      await shows(/Replies on “Glossary”/);
      await run(`(() => { const box = document.querySelector('.app-message textarea'); box.focus(); box.select(); })()`);
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      await until(() => run(`document.querySelector('.app-message textarea').value === ''`), 'the empty field');
      await click('All agents');
      daemon.refuse('/api/agents', 500, 'Internal error.');
      daemon.drop();
      await shows(/The agents could not be read again/);
      await fits('a list that may be old');
      await shot('old-list-360');
      await click('Try again');
      await until(() => run(`!/could not be read again/.test(document.body.innerText)`), 'the list of now');
      problems.splice(0, problems.length, ...problems.filter(problem => !/500|WebSocket/.test(problem)));
      const { agents, tasks } = sample();
      daemon.changeAgent('agent-web', { status: agents.find(item => item.id === 'agent-web').status });
      daemon.changeTask('task-3', { column: 'doing', report: undefined });
      daemon.changeTask('task-6', { changedAt: tasks.find(item => item.id === 'task-6').changedAt });
      await until(async () => await run('document.title') === '(1) xDev Agents', 'the title as before');
    }

    /** What a person does without a mouse: make an agent, answer one, leave its terminal, and look after the tasks. */
    async function keyboard() {
      const codes = { Tab: 9, Enter: 13, Escape: 27, ' ': 32, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, F6: 117 };
      const key = async (name, modifiers = 0) => {
        const more = { key: name, code: name === ' ' ? 'Space' : name, windowsVirtualKeyCode: codes[name], modifiers };
        const text = { Enter: '\r', ' ': ' ' }[name];
        await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...more, ...(text ? { text } : {}) });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...more });
      };
      const write = text => send('Input.insertText', { text });
      const focused = () => run(`(() => {
        const item = document.activeElement, label = item.labels?.[0]?.innerText.split('\\n')[0] ?? item.getAttribute('aria-label') ?? item.textContent;
        return item === document.body ? '' : label.replace(/\\s+/g, ' ').trim();
      })()`);
      /** A person has to see where the focus is: some outline, border or shadow around the control or what holds it. */
      const visible = () => run(`(() => {
        for (let item = document.activeElement, up = 0; item && up < 4; item = item.parentElement, up++) {
          const style = getComputedStyle(item);
          if ((style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) || (up === 0 && style.boxShadow !== 'none')) return true;
        }
        return false;
      })()`);
      /** Tab, or Shift+Tab, until the control with this name has the focus. */
      const reach = async (name, backwards = false) => {
        const way = [];
        for (let step = 0; step < 60; step++) {
          await key('Tab', backwards ? 8 : 0);
          const at = await focused();
          way.push(at);
          if (at) assert.ok(await visible(), `the focus shows on ${at}`);
          if (at === name) return;
        }
        assert.fail(`${name} is not reached with Tab: ${way.join(' > ')}`);
      };
      const isFocused = (name, what) => until(async () => await focused() === name, what).catch(async error => { throw new Error(`${error.message}; the focus is on "${await focused()}"`); });
      const last = path => daemon.calls.filter(item => item.path === path).at(-1)?.body;

      await resize(wide);
      await run('document.activeElement.blur()');
      await reach('New agent');
      await key('Enter');
      await isFocused('Name', 'the first field of the dialog');
      await write('search');
      await reach('Leader');
      await key(' ');
      await key('Enter');
      await until(() => last('/api/agents/start'), 'the new agent started');
      await noDialog();
      assert.equal(last('/api/agents/add').leader, true);
      await isFocused('New agent', 'the focus back on New agent');

      // Open an agent that asks something: Enter opens it and reaches no terminal. Its terminal takes the keys, Tab too, until F6.
      await reach('Open backend');
      await key('Enter');
      await isFocused('backend', 'the heading of the agent');
      await until(() => run(`/Do you want to proceed/.test(document.querySelector('.xterm-rows')?.innerText)`), 'its terminal');
      const inTerminal = () => run(`!!document.activeElement.closest('.xterm')`);
      for (let step = 0; step < 20 && !await inTerminal(); step++) await key('Tab');
      assert.ok(await inTerminal(), 'the terminal is reached with Tab');
      assert.equal(daemon.typed.get('terminal-backend'), undefined, 'no key came there on the way');
      await shot('keyboard-terminal');
      await key('Tab');
      await until(() => daemon.typed.get('terminal-backend') === '\t', 'Tab in the program');
      assert.ok(await inTerminal());
      await key('F6');
      await isFocused('Message to backend', 'the field after the terminal');
      assert.equal(daemon.typed.get('terminal-backend'), '\t', 'the program did not get F6');
      await write('Use the test key.');
      await key('Enter');
      await until(() => last('/api/tasks/reply')?.text === 'Use the test key.', 'the reply');
      await reach('All agents', true).catch(async () => { await key('F6', 8); await reach('All agents', true); });
      await key('Enter');
      await isFocused('Open backend', 'the focus back in the list');

      // A task that was begun is still there, and the focus is in it and not on the button that empties the form.
      await reach('New task');
      await key('Enter');
      await isFocused('Title', 'the title');
      await write('Cart');
      await key('Escape');
      await noDialog();
      await isFocused('New task', 'the focus back on New task');
      await key('Enter');
      await shows(/This is what you began before/);
      await isFocused('Title', 'the title of the draft');
      assert.equal(await run('document.activeElement.value'), 'Cart');
      await reach('Start empty');
      await key('Enter');
      await until(() => run(`document.activeElement.value === ''`), 'the empty title with the focus');
      await key('Escape');
      await noDialog();

      // A dialog that begins in a field of its own gives the focus back too, also to a menu.
      await reach('More for docs');
      await key('Enter');
      await until(() => run(`!!document.querySelector('[role="menu"]')`), 'the menu of docs');
      await click('Rename…');
      await isFocused('Name', 'the name');
      await key('Escape');
      await noDialog();
      await isFocused('More for docs', 'the focus back on the menu of docs');

      // The tabs with the arrows; a task with Enter, its details closed with Escape; its menu; the board needs no dragging.
      await run(`document.querySelector('#agents-tab-agents').focus()`);
      await key('ArrowRight');
      await shows(/To check/);
      await reach('Assign Look for unused packages');
      await key('Enter');
      await isFocused('Agent', 'the choice of the agent');
      await key('Enter');
      await key('Escape');
      await noDialog().catch(() => key('Escape'));
      await noDialog();
      await isFocused('Assign Look for unused packages', 'the focus back on Assign');
      await reach('More for Checkout page');
      await key('Enter');
      await until(() => run(`!!document.querySelector('[role="menu"]')`), 'the menu');
      await key('ArrowUp');
      await isFocused('Drop…', 'the last item of the menu');
      await key('Enter');
      await shows(/Drop “Checkout page”/);
      await key('Escape');
      await noDialog();
      await isFocused('More for Checkout page', 'the focus back on the menu');
      await reach('Done: Glossary');
      await key('Enter');
      await until(() => last('/api/tasks/close')?.task === 'task-7', 'the task closed');
      await until(() => run(`document.activeElement.closest('[data-focus-key="task:task-7"]') !== null`), 'the focus on the card where it went');
      await tab('agents');
    }

    /** The longest name, title and text the daemon takes, without a place to break. */
    async function longest() {
      const long = 'W'.repeat(80), more = sample();
      daemon.changeAgent('agent-backend', { name: long, accountName: long, status: { state: 'needs', since: Date.now() - 100 * 3_600_000, detail: 'x'.repeat(200) }, bypass: true, leader: true, toolsLost: true });
      daemon.changeAgent('agent-web', { name: 'M'.repeat(80), status: { state: 'needs', since: Date.now(), detail: 'Which one?' } });
      daemon.changeTask('task-6', { title: 'T'.repeat(200), text: `${'y'.repeat(4_000)}\n${'line\n'.repeat(500)}`, by: { kind: 'agent', id: 'agent-backend', name: long }, report: { ...more.tasks[5].report, text: 'z'.repeat(8_000) } });
      for (const size of [wide, phone]) {
        await resize(size);
        await views(`long-${size[0]}`, long, 'task-6');
      }
    }
  } catch (error) {
    await browser?.shot('failed').catch(() => undefined);
    throw error;
  } finally {
    await browser?.close();
    await daemon.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
