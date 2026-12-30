// From an empty data folder to merged work, in a real browser on the real daemon with its terminal host, hooks and git, and fake-claude.cjs in
// place of Claude Code: the form for the first agent, a folder chosen with the keyboard alone, `.worktreeinclude`, notifications, the changes
// of an agent, a merge, a conflict, and an account that is not signed in. The home folder is one of its own, so neither the sign-in nor the
// git settings of this computer are used. The browser is that of browser.cjs.
//   node e2e/run-work-web.cjs [--shots <folder>]
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-work-web-'))), home = join(root, 'home');
mkdirSync(join(home, '.claude'), { recursive: true });
process.env.HOME = home;
writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n');

const { openBrowser, shotsFolder, until } = require('./browser.cjs');
const { codeFor } = require('./web-harness.cjs');
const { startDaemon } = require('../dist/daemon/main.js');
const { findPtyHost, processAlive } = require('../dist/daemon/pty-client.js');

const wide = [1280, 800], phone = [360, 780];
const codes = { Tab: 9, Enter: 13, ' ': 32, ArrowDown: 40, Home: 36 };
const page = `<img src=x onerror="document.title='broken'">.txt`;

async function main() {
  const data = join(root, 'data'), project = join(root, 'code', 'shop'), cli = join(root, 'claude'), keys = join(root, 'keys.jsonl');
  for (const folder of [data, project, join(root, 'code', 'notes')]) mkdirSync(folder, { recursive: true });
  const gitIn = folder => (...args) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const git = gitIn(project);
  git('init', '-q');
  writeFileSync(join(project, 'readme.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(project, 'old.txt'), 'old\n');
  writeFileSync(join(project, 'name.txt'), 'a file with\na few lines\nso that git\nsees its new name\n');
  writeFileSync(join(project, '.gitignore'), '.env\nlinked.env\n');
  writeFileSync(join(project, '.worktreeinclude'), '.env\nlinked.env\nnotes.txt\n');
  git('add', '.');
  git('commit', '-qm', 'first');
  writeFileSync(join(project, '.env'), 'KEY=1\n');
  writeFileSync(join(project, 'notes.txt'), 'git does not ignore this\n');
  symlinkSync(join(home, '.gitconfig'), join(project, 'linked.env'));
  writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${join(__dirname, 'fake-claude.cjs')}" "$@"\n`);
  chmodSync(cli, 0o755);
  process.env.FAKE_CLAUDE_LOG = keys;
  const lines = [], daemon = await startDaemon({ data, port: 0, log: line => lines.push(line) });
  let browser;
  try {
    daemon.settings.set('claudeExecutable', cli);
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
    const agent = () => daemon.parts.agents.all()[0], state = () => daemon.parts.agents.status(agent().id).state;
    const prompts = () => (existsSync(keys) ? readFileSync(keys, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).prompt).filter(Boolean) : []);

    // The notifications of the browser, kept as they are shown. Whether the page is in front is up to the test: a browser without a window has no front.
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.shown = []; window.front = true;
      window.Notification = class { static permission = 'default'; static async requestPermission() { return this.permission = 'granted'; } constructor(title, options) { Object.assign(this, options, { title }); shown.push(this); } close() { this.closed = true; } };
      document.hasFocus = () => window.front;` });
    await resize(wide);
    await send('Page.navigate', { url: `http://127.0.0.1:${daemon.port}/#code=${await codeFor(daemon.port, readFileSync(join(data, 'daemon.key')))}` });

    // 1. The form says what is missing, and then takes the folder, the task and the trust with the keyboard alone.
    await shows(/Start an agent/);
    await shows(/The sign-in of this computer/);
    await see('start-empty');
    await focus('Folder of the project');
    await write(root);
    await tabTo('Browse…');
    await key('Enter');
    await until(() => run(`[...document.querySelectorAll('.app-folders li')].some(item => item.innerText.trim() === 'code')`), 'the folders');
    await tabTo('code');
    await key('Enter');
    await until(async () => await value('Folder of the project') === join(root, 'code'), 'the folder in the field');
    await until(async () => (await focused()).startsWith('notes'), 'the keyboard on the first folder');
    await see('start-folders');
    await tabTo('shop');
    await key('Enter');
    await until(async () => await value('Folder of the project') === project, 'the project in the field');
    await tabTo('What is to be done');
    await write('Write the readme.\nAnd nothing else.');
    await tabTo('Start');
    await key('Enter');
    await shows(/Tick this to go on/);
    assert.equal(await focused(), 'I trust the files in this folder', 'the keyboard goes to what is missing');
    await resize([360, 560]);
    await key('Tab', 8);
    await tabTo('Start');
    await key('Enter');
    await until(async () => await focused() === 'I trust the files in this folder', 'the box again');
    assert.equal(await run(`(box => box.top >= 0 && box.bottom <= innerHeight)(document.querySelector('.app-start [role="alert"]').getBoundingClientRect())`), true, 'its words are on the screen of a phone too');
    await see('start-missing');
    assert.equal(daemon.parts.agents.all().length, 0);
    await key(' ');
    await tabTo('Start');
    await key('Enter');
    await until(() => agent(), 'the agent');
    await until(async () => (await run(`document.querySelector('.xterm-rows')?.innerText ?? ''`)).includes('Task: Write the readme.'), 'the task in its terminal');
    await until(() => daemon.parts.tasks.list().tasks[0]?.column === 'check' && state() === 'idle', 'the end of its first turn');
    const { name, worktree } = agent(), own = gitIn(worktree.path);
    assert.equal(name, 'shop-agent');
    assert.deepEqual(daemon.parts.tasks.list().tasks.map(task => task.title), ['Write the readme.']);

    // 7. What `.worktreeinclude` names and git ignores is in the worktree; what git does not ignore, and a link, is not.
    assert.equal(readFileSync(join(worktree.path, '.env'), 'utf8'), 'KEY=1\n');
    for (const file of ['notes.txt', 'linked.env']) assert.equal(existsSync(join(worktree.path, file)), false, `${file} was not copied`);

    // 3. A question gives one notification while the page is behind another window, none in front, and a click leads to the agent.
    await click('All agents');
    await click('Notify me');
    await until(() => run(`[...document.querySelectorAll('[aria-pressed="true"]')].some(item => item.innerText.trim() === 'Notify me')`), 'the switch on');
    const ask = text => daemon.parts.tasks.add({ project, agent: agent().id, title: text, text: `ASK ${text}` }, { kind: 'person' });
    const screen = () => run(`document.querySelector('.xterm-rows')?.innerText ?? ''`);
    /** Says yes in the terminal of the agent, which is open, once the last thing on it is the question. */
    const answer = async () => {
      await until(async () => /1 or Enter: yes, Escape: no\s*$/.test(await screen()), 'the question in the terminal');
      await run(`document.querySelector('.xterm-helper-textarea').focus()`);
      await write('1');
      await until(() => state() === 'idle', 'the end of the turn');
    };
    await ask('In front');
    await until(() => state() === 'needs', 'the question');
    await shows(/Needs you/);
    await new Promise(done => setTimeout(done, 900));
    assert.equal(await run('shown.length'), 0, 'nothing while the page is in front');
    await click('Open shop-agent');
    await answer();
    await click('All agents');
    // The end of that task is a matter of its own; it passes while the page is in front.
    await new Promise(done => setTimeout(done, 900));
    assert.equal(await run('shown.length'), 0);
    await run('window.front = false');
    await ask('Behind');
    await until(() => run('shown.length > 0'), 'the notification');
    await new Promise(done => setTimeout(done, 700));
    assert.deepEqual(await run('shown.map(({ title, tag }) => [title, tag])'), [['shop-agent needs you', `xdev-agents.${agent().id}`]]);
    await run('window.front = true; shown[0].onclick()');
    await until(() => run(`document.querySelector('[data-focus-home]')?.innerText.trim() === 'shop-agent'`), 'the agent after the click');
    await answer();
    await until(() => run('shown[0].closed'), 'the notification closed with its question');

    // 4. The changes: committed, not committed, new, deleted, renamed and binary, with HTML as text; looking leaves no trace.
    writeFileSync(join(worktree.path, 'readme.txt'), 'one\ntwo and <b>more</b>\nthree\n');
    own('commit', '-qam', 'more');
    own('mv', 'name.txt', 'new-name.txt');
    own('rm', '-q', 'old.txt');
    writeFileSync(join(worktree.path, page), '<script>document.title = "broken"</script>\n');
    writeFileSync(join(worktree.path, 'picture.bin'), Buffer.from([0, 1, 2, 0, 255]));
    const trace = () => [own('status', '--porcelain'), createHash('sha256').update(readFileSync(own('rev-parse', '--path-format=absolute', '--git-path', 'index'))).digest('hex')];
    const before = trace();
    await click('Changes');
    await shows(/5 files/);
    const files = await run(`[...document.querySelectorAll('.app-file')].map(item => item.innerText.replace(/\\s+/g, ' ').trim())`);
    for (const wanted of [/^Changed readme\.txt/, /^Deleted old\.txt/, /^Renamed new-name\.txt from name\.txt/, /^New <img src=x/, /^New picture\.bin Binary/]) assert.ok(files.some(file => wanted.test(file)), `${wanted} in ${JSON.stringify(files)}`);
    await click('New <img');
    await shows(/<script>document\.title/);
    await click('Changed readme.txt');
    await shows(/two and <b>more<\/b>/);
    assert.equal(await run(`document.querySelectorAll('.app-changes img, .app-changes b, .app-changes script').length`), 0, 'names and lines are text');
    assert.deepEqual(trace(), before, 'the worktree and its index are as they were');
    await see('changes');
    await run(`document.querySelector('[aria-label="Line 2, added"]').click()`);
    await until(async () => await run(`document.activeElement.tagName === 'TEXTAREA' && document.activeElement.value`) === 'readme.txt:2 ', 'the line in the message field');
    await run(`document.activeElement.select()`);
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });

    // 5. Work that is not committed is not merged; the agent is asked for it, and then the merge is a commit with two parents.
    await shows(/has work that is not committed/);
    await click('Ask to commit');
    await until(() => prompts().some(prompt => /Commit all your work/.test(prompt)), 'the request in the terminal');
    own('add', '-A');
    own('commit', '-qm', 'all');
    await until(() => state() === 'idle', 'the end of the turn');
    await until(async () => { await click('Refresh'); await new Promise(done => setTimeout(done, 300)); return run(`[...document.querySelectorAll('button')].some(item => item.innerText.trim() === 'Merge into main')`); }, 'the merge');
    /** With the keyboard alone, and after it the keyboard is in the pane and not lost with the button. */
    const merge = async (said, name) => {
      await run(`[...document.querySelectorAll('button')].find(item => item.innerText.trim() === 'Merge into main').focus()`);
      await key('Enter');
      await shows(/Merge into main\?/);
      if (name) await see(name);
      for (let count = 0; await focused() !== 'Merge'; count++) { assert.ok(count < 10, 'Tab does not come to Merge'); await key('Tab'); }
      await key('Enter');
      await shows(said);
      await noDialog();
      await until(() => run(`[...document.querySelectorAll('button')].every(item => item.innerText.trim() !== 'Merge into main')`), 'the end of the offer');
      await new Promise(done => setTimeout(done, 300));
      assert.equal(await run(`!!document.activeElement.closest('.app-changes')`), true, `the keyboard is in the pane, not at ${await run('document.activeElement.tagName')}`);
    };
    await merge(/Merged into main/, 'merge-question');
    assert.equal(git('log', '-1', '--pretty=%P').split(' ').length, 2);
    assert.equal(readFileSync(join(project, 'readme.txt'), 'utf8'), 'one\ntwo and <b>more</b>\nthree\n');
    assert.equal(git('status', '--porcelain'), '?? notes.txt', 'the file of the person is as it was');

    // A conflict: named, taken back, and given to the agent.
    writeFileSync(join(project, 'readme.txt'), 'one\nof the project\nthree\n');
    git('commit', '-qam', 'the project');
    writeFileSync(join(worktree.path, 'readme.txt'), 'one\nof the agent\nthree\n');
    own('commit', '-qam', 'the agent');
    const head = git('rev-parse', 'HEAD');
    await until(async () => { await click('Refresh'); await new Promise(done => setTimeout(done, 300)); return run(`[...document.querySelectorAll('button')].some(item => item.innerText.trim() === 'Merge into main')`); }, 'the second merge');
    await merge(/Not merged: there is a conflict/);
    await see('conflict');
    assert.deepEqual([git('rev-parse', 'HEAD'), git('status', '--porcelain'), readFileSync(join(project, 'readme.txt'), 'utf8')], [head, '?? notes.txt', 'one\nof the project\nthree\n']);
    await click('Ask to resolve');
    await until(() => prompts().some(prompt => /there is a conflict in/.test(prompt)), 'the task to resolve');

    // 2. An account that is not signed in says so and offers the sign-in; the one of this computer is signed in.
    const known = new Set(readdirSync(join(data, 'accounts', 'claude'), { recursive: true }));
    await daemon.accounts.add({ provider: 'claude', name: 'Second' });
    for (const folder of readdirSync(join(data, 'accounts', 'claude'), { recursive: true, withFileTypes: true })) {
      if (folder.isDirectory() && !known.has(join(folder.parentPath, folder.name).slice(join(data, 'accounts', 'claude').length + 1))) writeFileSync(join(folder.parentPath, folder.name, 'signed-out'), '');
    }
    await click('Accounts');
    await shows(/Signed in[\s\S]*Not signed in|Not signed in[\s\S]*Signed in/);
    assert.equal(await run(`!!document.querySelector('[aria-label="Sign in with Second"]')`), true);
    await see('sign-in');

    // 8. What an agent of one account learned, the agent of another one starts with, once the person accepted it on the page.
    const { agents, tasks } = daemon.parts, first = agent(), partner = (await daemon.accounts.add({ provider: 'claude', name: 'Partner' })).id;
    const logged = () => readFileSync(keys, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    await until(() => state() === 'idle', 'the end of the turn');
    await click('Knowledge');
    await shows(/Shared memory is off for shop/);
    await click('Set up shared memory');
    for (const name of ['This computer', 'Partner']) await until(() => run(`(() => { const found = ${control(name)}; if (found && !found.checked) found.click(); return !!found?.checked; })()`), `the account ${name}`);
    await see('memory-settings');
    await click('Turn on');
    await noDialog();
    await shows(/Nothing is written down yet/);
    await agents.stop({ agent: first.id });
    await until(() => state() === 'stopped', 'the end of the agent');
    await agents.start({ agent: first.id });
    await until(() => state() === 'idle', 'the agent again');
    tasks.add({ project, title: 'Look at the tests', text: 'REMEMBER {"name":"tests-need-redis","description":"The tests need Redis on port 6380","text":"Port <b>6379</b> is taken.","type":"project"}', agent: first.id }, { kind: 'person' });
    await shows(/To check[\s\S]*The tests need Redis on port 6380[\s\S]*Port <b>6379<\/b> is taken/);
    await see('memory-to-check');
    const { agent: second } = await agents.add({ name: 'partner', account: partner, project });
    await agents.start({ agent: second.id });
    const told = () => logged().filter(line => line.told !== undefined).at(-1);
    await until(() => told()?.source === 'startup' && agents.status(second.id).state === 'idle', 'the start of the second agent');
    assert.doesNotMatch(JSON.stringify(told()), /Redis/, 'nothing before it is accepted');
    await click('Accept “The tests need Redis');
    await shows(/Memories[\s\S]*The tests need Redis on port 6380/);
    await agents.stop({ agent: second.id });
    await until(() => agents.status(second.id).state === 'stopped', 'the end of the second agent');
    await agents.start({ agent: second.id });
    await until(() => /Redis on port 6380/.test(JSON.stringify(told())), 'the memory at the start of the agent of the other account');
    assert.equal(told().ownMemory, false, 'and its own memory is off');

    assert.deepEqual(await run('document.title.includes("broken")'), false);
    assert.deepEqual(problems, [], 'no error in the console of the page');
    console.log('The work goes from the form to the merge in a browser.');
  } catch (error) {
    await browser?.shot('work-failed').catch(() => undefined);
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
