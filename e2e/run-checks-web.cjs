// The commands of a project in a real browser, on the real daemon with its terminal host, hooks and git, and fake-claude.cjs in place of Claude
// Code: Commands… with the keyboard alone, a set-up that fails and is tried again, checks before a merge, what the agent is asked, and Model.
// The home folder is one of its own. The browser is that of browser.cjs.
//   node e2e/run-checks-web.cjs [--shots <folder>]
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-checks-web-'))), home = join(root, 'home');
mkdirSync(join(home, '.claude'), { recursive: true });
process.env.HOME = home;
writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n');

const { openBrowser, shotsFolder, until } = require('./browser.cjs');
const { codeFor } = require('./web-harness.cjs');
const { startDaemon } = require('../dist/daemon/main.js');
const { findPtyHost, processAlive } = require('../dist/daemon/pty-client.js');

const wide = [1280, 800], phone = [360, 780];
const codes = { Tab: 9, Enter: 13, ' ': 32, ArrowDown: 40, Escape: 27 };

async function main() {
  const data = join(root, 'data'), project = join(root, 'shop'), cli = join(root, 'claude'), keys = join(root, 'keys.jsonl');
  for (const folder of [data, project]) mkdirSync(folder, { recursive: true });
  const gitIn = folder => (...args) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const git = gitIn(project), sign = name => join(root, name);
  const wait = name => `const wait = then => setInterval(() => { if (fs.existsSync(${JSON.stringify(sign(name))})) process.exit(then()); }, 20);`;
  git('init', '-q');
  writeFileSync(join(project, 'readme.txt'), 'one\n');
  writeFileSync(join(project, 'setup.cjs'), `const fs = require('node:fs'); ${wait('setup-go')}
console.log('Installing 212 packages…');
wait(() => { if (fs.existsSync(${JSON.stringify(sign('broken'))})) { console.error('npm error network <b>offline</b>'); return 1; } console.log('Installed.'); return 0; });`);
  writeFileSync(join(project, 'types.cjs'), "console.log('No type errors.');");
  writeFileSync(join(project, 'check.cjs'), `const fs = require('node:fs'); ${wait('check-go')}
for (let i = 1; i <= 60; i++) console.log('ok ' + i + ' - a test of the cart with a rather long name, so that a line has to break on a phone');
wait(() => { if (fs.existsSync('bug.txt')) { console.log('not ok 61 - the total of the cart'); return 1; } return 0; });`);
  git('add', '.');
  git('commit', '-qm', 'first');
  writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${join(__dirname, 'fake-claude.cjs')}" "$@"\n`);
  chmodSync(cli, 0o755);
  process.env.FAKE_CLAUDE_LOG = keys;
  const lines = [], daemon = await startDaemon({ data, port: 0, log: line => lines.push(line) });
  let browser;
  try {
    daemon.settings.set('claudeExecutable', cli);
    await daemon.projects.add({ path: project });
    await daemon.projects.trust({ path: project, trusted: true });
    const account = (await daemon.accounts.add({ provider: 'claude', name: 'Work' })).id;
    browser = await openBrowser(root, shotsFolder());
    const { problems, run, send, shot, shows } = browser;
    const resize = ([width, height]) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 700 });
    const words = `(item => (item.getAttribute('aria-label') ?? item.innerText).replace(/\\s+/g, ' ').trim())`;
    const click = name => until(() => run(`(() => { const found = [...document.querySelectorAll('button, [role="tab"], [role="menuitem"]')].find(item => !item.disabled && item.offsetParent && ${words}(item).startsWith(${JSON.stringify(name)})); found?.click(); return !!found; })()`), `the control ${name}`);
    const noDialog = () => until(() => run(`!document.querySelector('[role="dialog"], [role="alertdialog"]')`), 'the dialog closed');
    const control = label => `[...document.querySelectorAll('label')].find(item => item.offsetParent && item.innerText.trim().startsWith(${JSON.stringify(label)}))?.control`;
    const focus = label => until(() => run(`(() => { const found = ${control(label)}; found?.focus(); return !!found && document.activeElement === found; })()`), `the field ${label}`);
    const value = label => run(`${control(label)}?.value`);
    const key = async (name, modifiers = 0) => {
      const more = { key: name, code: name === ' ' ? 'Space' : name, windowsVirtualKeyCode: codes[name], modifiers }, text = { Enter: '\r', ' ': ' ' }[name];
      await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...more, ...(text ? { text } : {}) });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...more });
    };
    const write = text => send('Input.insertText', { text });
    const focused = () => run(`(() => { const item = document.activeElement; return item === document.body ? '' : item.labels?.[0]?.innerText.split('\\n')[0].trim() ?? ${words}(item); })()`);
    /** Tab until this control has the focus, as a person without a mouse does. */
    const tabTo = async (name, most = 30) => {
      for (let count = 0; count < most; count++) { if ((await focused()).startsWith(name)) return; await key('Tab'); }
      assert.fail(`Tab does not come to ${name}; it is at ${await focused()}`);
    };
    const fits = async what => {
      const over = await run(`[document.documentElement, ...document.querySelectorAll('main, [role="dialog"], [role="alertdialog"], .app-changes, .app-folders')].filter(item => item.scrollWidth > item.clientWidth + 1).map(item => item.tagName + '.' + item.className)`);
      assert.deepEqual(over, [], `${what} is wider than the window`);
    };
    /** What has the focus in a dialog can be seen: no message of the page lies over it. Behind a dialog these are inert, so a hit test does not find them. */
    const uncovered = async what => {
      const over = await run(`(item => {
        if (!item.closest('[role="dialog"], [role="alertdialog"]')) return [];
        const box = item.getBoundingClientRect();
        return [...document.querySelectorAll('.x-toast-live > *')].filter(toast => { const it = toast.getBoundingClientRect(); return it.left < box.right && it.right > box.left && it.top < box.bottom && it.bottom > box.top; }).map(toast => toast.innerText);
      })(document.activeElement)`);
      assert.deepEqual(over, [], `${what}: a message covers the control with the focus`);
    };
    /** The view at both sizes: nothing is cut off at the side. */
    const see = async name => {
      for (const theme of shotsFolder() ? ['Light', 'Dark'] : ['Dark']) {
        await run(`document.querySelector('[aria-label="${theme}"], [title="${theme}"]').click()`);
        for (const size of [phone, wide]) { await resize(size); await new Promise(done => setTimeout(done, 150)); await fits(`${name} at ${size[0]} px`); await uncovered(`${name} at ${size[0]} px`); await shot(`${name}-${theme}-${size[0]}`.toLowerCase()); }
      }
    };
    const { agents, runs } = daemon.parts;
    const log = () => (existsSync(keys) ? readFileSync(keys, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);
    const prompts = () => log().map(line => line.prompt).filter(Boolean);
    const agent = () => agents.all().find(item => item.name === 'web'), state = () => agents.status(agent().id).state;
    const ended = () => until(() => !runs.active(agent().id), 'the end of the commands');
    const scrolled = () => run(`(box => box.scrollHeight - box.scrollTop - box.clientHeight < 24)(document.querySelector('.app-output'))`);

    await resize(wide);
    await send('Page.navigate', { url: `http://127.0.0.1:${daemon.port}/#code=${await codeFor(daemon.port, readFileSync(join(data, 'daemon.key')))}` });
    await shows(/Start an agent/);

    // 1. The commands of the project, with the keyboard alone.
    await click('Projects');
    await until(() => run(`!!document.querySelector('[aria-label="Commands of shop"]')`), 'the projects');
    await see('projects');
    await run(`document.querySelector('[aria-label="Commands of shop"]').focus()`);
    await key('Enter');
    await until(async () => await focused() === 'Set-up, once in each new worktree', 'the keyboard in the first list');
    await write('node setup.cjs');
    await tabTo('Checks, before a merge');
    await write('node types.cjs\nnode check.cjs');
    await see('commands');
    await tabTo('Save');
    await key('Enter');
    await noDialog();
    await shows(/1 set-up command · 2 checks/);
    await until(async () => await focused() === 'Commands of shop', 'the keyboard back on the button');
    assert.deepEqual(daemon.projects.commandsOf(project), { setup: ['node setup.cjs'], checks: ['node types.cjs', 'node check.cjs'] });
    await see('projects-with-commands');

    // 2. A new agent gets ready first. When that fails it needs the person, and nothing runs.
    writeFileSync(sign('broken'), '');
    await click('Agents');
    await click('New agent');
    await until(() => run(`!!document.querySelector('[role="dialog"]')`), 'the dialog');
    await focus('Name');
    await write('web');
    await run(`(select => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'haiku'); select.dispatchEvent(new Event('change', { bubbles: true })); })(${control('Model')})`);
    await see('new-agent');
    await click('Create and start');
    await noDialog();
    await shows(/Working[\s\S]*web[\s\S]*Getting ready[\s\S]*node setup\.cjs/);
    assert.equal(agent().model, 'haiku');
    await see('list-getting-ready');
    await click('Open web');
    await shows(/web gets ready[\s\S]*Running/);
    await see('getting-ready');
    await click('Show output');
    await shows(/Installing 212 packages…/);
    writeFileSync(sign('setup-go'), '');
    await shows(/npm error network <b>offline<\/b>/);
    await see('output-of-the-set-up');
    await key('Escape');
    await noDialog();
    await shows(/“node setup\.cjs” ended with code 1/);
    await see('set-up-failed');
    assert.deepEqual([log(), agent().terminal], [[], undefined], 'nothing was started');
    await click('All agents');
    await shows(/Needs you[\s\S]*web[\s\S]*“node setup\.cjs” ended with code 1/);
    await see('list-set-up-failed');
    rmSync(sign('broken'));
    await click('Try again');
    await until(() => state() === 'idle', 'the agent, which starts by itself');
    await click('Open web');
    await until(() => run(`!!document.querySelector('.xterm-rows')`), 'its terminal');

    // 3. The checks: a message waits for them, one fails, and the agent gets what it wrote.
    const worktree = agent().worktree.path, own = gitIn(worktree);
    writeFileSync(join(worktree, 'bug.txt'), 'a bug\n');
    own('add', '.');
    own('commit', '-qm', 'The cart');
    await click('Changes');
    await shows(/Checks for [0-9a-f]{7}/);
    await see('checks-not-run');
    await click('Run checks');
    await shows(/node types\.cjs[\s\S]*Passed[\s\S]*node check\.cjs[\s\S]*Running/);
    await run(`document.querySelector('.app-message textarea').focus()`);
    await write('QUIET Hello');
    await key('Enter');
    await shows(/Messages wait[\s\S]*The checks of web run on its files/);
    await see('checks-running');
    await click('Show output');
    await shows(/ok 60 - a test of the cart/);
    assert.equal(await scrolled(), true, 'the end of the output is in view');
    await see('output-of-the-checks');
    await click('Close');
    await noDialog();
    assert.deepEqual(prompts(), [], 'no message went out');
    writeFileSync(sign('check-go'), '');
    await ended();
    await until(() => prompts().some(prompt => /Hello/.test(prompt)), 'the message, after the checks');
    await until(() => state() === 'idle', 'the end of its turn');
    await shows(/“node check\.cjs” ended with code 1/);
    await see('checks-failed');
    await click('Merge into main');
    await shows(/“node check\.cjs” failed\.[\s\S]*Merge anyway/);
    await see('merge-anyway');
    await click('Cancel');
    await noDialog();
    await click('Ask to fix');
    await until(() => prompts().some(prompt => /`node check\.cjs` failed/.test(prompt) && /not ok 61 - the total of the cart/.test(prompt)), 'the task of the agent');
    await until(() => state() === 'idle', 'the end of its turn');

    // 4. It is repaired: the old result does not count, the next one does, and the project went on meanwhile.
    own('rm', '-q', 'bug.txt');
    writeFileSync(join(worktree, 'cart.txt'), 'a cart\n');
    own('add', '.');
    own('commit', '-qm', 'The total');
    writeFileSync(join(project, 'news.txt'), 'news\n');
    git('add', 'news.txt');
    git('commit', '-qm', 'News');
    await click('Refresh');
    await shows(/This is the result of an older commit\. It does not count\./);
    await shows(/main has 1 commit that web does not have/);
    await see('checks-old-and-behind');
    await click('Run checks again');
    await shows(/All of them passed for this commit\./);
    await click('Merge into main');
    await shows(/The checks passed without 1 newer commit of main\./);
    await click('Cancel');
    await noDialog();
    own('merge', '-q', '--no-edit', 'main');
    await click('Refresh');
    await shows(/This is the result of an older commit/);
    await click('Run checks again');
    await shows(/All of them passed for this commit\./);
    await see('checks-passed');
    const checked = own('rev-parse', 'HEAD^{tree}');
    await click('Merge into main');
    await shows(/2 checks passed for this commit\./);
    await see('merge-checked');
    // The name of the button behind the dialog begins with the same word.
    await until(async () => { await key('Tab'); return await focused() === 'Merge'; }, 'the keyboard on Merge');
    await key('Enter');
    await noDialog();
    await shows(/Merged into main/);
    assert.equal(git('rev-parse', 'HEAD^{tree}'), checked, 'the merge has the files that were checked');

    // 5. Model…, from the menu with the keyboard.
    await until(() => state() === 'idle', 'the agent at rest');
    await run(`document.querySelector('[aria-label="More for web"]').focus()`);
    await key('Enter');
    await until(() => run(`!!document.querySelector('[role="menu"]')`), 'the menu');
    await see('menu');
    for (let count = 0; count < 12 && await focused() !== 'Model…'; count++) await key('ArrowDown');
    await key('Enter');
    await shows(/Model of web/);
    await until(async () => await value('Model') === 'haiku', 'the model it has');
    await run(`(select => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'other'); select.dispatchEvent(new Event('change', { bubbles: true })); })(${control('Model')})`);
    await focus('Name of the model');
    await write('claude-opus-5-6');
    await see('model');
    await tabTo('Save');
    await key('Enter');
    await noDialog();
    await until(() => agent().model === 'claude-opus-5-6', 'the new model');

    assert.ok(!log().some(line => line.state === 'dialog' && line.key), 'no key met a dialog');
    assert.deepEqual(problems, [], 'no error in the console of the page');
    console.log('The commands of a project work from the page to the merge in a browser.');
  } catch (error) {
    await browser?.shot('checks-failed').catch(() => undefined);
    console.error(lines.slice(-15).join('\n'));
    console.error(await browser?.run('document.body.innerText').catch(() => ''));
    throw error;
  } finally {
    await browser?.close();
    const host = findPtyHost(data);
    await daemon.stop();
    if (host) {
      try { process.kill(host.pid); } catch { /* gone */ }
      await until(() => !processAlive(host.pid), 'the end of the pty host');
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
