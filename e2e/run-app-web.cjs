// The whole app in a real browser: the page of dist/web on the real daemon with its terminal host, hooks, git and tools, and fake-claude.cjs
// in place of Claude Code. A person makes a leader and an agent, gives tasks, answers a question in the terminal, lets a message out that was
// held back, stops, starts and removes an agent. The browser is that of browser.cjs.
//   node e2e/run-app-web.cjs [--shots <folder>]
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openBrowser, shotsFolder, until } = require('./browser.cjs');
const { codeFor } = require('./web-harness.cjs');
const { startDaemon } = require('../dist/daemon/main.js');
const { findPtyHost, processAlive } = require('../dist/daemon/pty-client.js');

async function main() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-app-web-')));
  const data = join(root, 'data'), project = join(root, 'shop'), cli = join(root, 'claude'), keys = join(root, 'keys.jsonl');
  for (const folder of [data, project]) mkdirSync(folder);
  const git = (...args) => execFileSync('git', ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args]);
  git('init', '-q');
  writeFileSync(join(project, 'readme.txt'), 'shop\n');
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
    await daemon.accounts.add({ provider: 'claude', name: 'Work' });
    browser = await openBrowser(root, shotsFolder());
    const { problems, run, send, shot, shows } = browser;
    const click = name => until(() => run(`(() => { const found = [...document.querySelectorAll('button, [role="tab"], [role="menuitem"]')].find(item => !item.disabled && (item.getAttribute('aria-label') ?? item.textContent).replace(/\\s+/g, ' ').trim() === ${JSON.stringify(name)}); found?.click(); return !!found; })()`), `the control ${name}`);
    const noDialog = () => until(() => run(`!document.querySelector('[role="dialog"], [role="alertdialog"]')`), 'the dialog closed');
    /** Types into the field with this label, as a person does. */
    const fill = async (label, text) => {
      await until(() => run(`(() => { const found = [...document.querySelectorAll('label')].find(item => item.textContent.trim().startsWith(${JSON.stringify(label)}))?.control ?? document.querySelector('[aria-label=${JSON.stringify(label)}]'); found?.focus(); return !!found && document.activeElement === found; })()`), `the field ${label}`);
      await send('Input.insertText', { text });
    };
    const tick = label => until(() => run(`(() => { const found = [...document.querySelectorAll('label')].find(item => item.textContent.trim().startsWith(${JSON.stringify(label)}))?.control; found?.click(); return !!found; })()`), `the box ${label}`);
    const choose = (label, option) => until(() => run(`(() => {
      const select = [...document.querySelectorAll('label')].find(item => item.textContent.trim().startsWith(${JSON.stringify(label)}))?.control, found = [...select?.options ?? []].find(item => item.textContent.trim().startsWith(${JSON.stringify(option)}));
      if (!found) return false;
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, found.value);
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`), `${option} in ${label}`);
    const agent = name => daemon.parts.agents.all().find(item => item.name === name);
    const state = name => daemon.parts.agents.status(agent(name).id).state;
    const column = title => daemon.parts.tasks.list().tasks.find(task => task.title === title)?.column;
    const inColumn = (title, wanted) => until(() => column(title) === wanted, `${title} in ${wanted}`);
    const screen = () => run(`document.querySelector('.xterm-rows')?.innerText ?? ''`);
    const log = () => (existsSync(keys) ? readFileSync(keys, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);
    const newTask = async (name, title, text) => {
      await click('New task');
      await choose('Agent', name);
      await fill('Title', title);
      await fill('What the agent should do', text);
      await click('Create task');
      await noDialog();
    };

    await send('Page.navigate', { url: `http://127.0.0.1:${daemon.port}/#code=${await codeFor(daemon.port, readFileSync(join(data, 'daemon.key')))}` });
    await shows(/Start an agent/);

    // The first agent: its project is trusted on the way.
    await click('New agent');
    await click('Trust it…');
    await shows(/Trust shop\?/);
    await click('Trust project');
    await fill('Name', 'lead');
    await tick('Leader');
    await shot('app-new-agent');
    await click('Create and start');
    await noDialog();
    await until(() => state('lead') === 'idle', 'the leader at its prompt');
    if (await run(`!!document.querySelector('.xterm')`)) await click('All agents');
    await click('New agent');
    await fill('Name', 'ana');
    await click('Create and start');
    await noDialog();
    await until(() => state('ana') === 'idle', 'ana at its prompt');
    if (await run(`!!document.querySelector('.xterm')`)) await click('All agents');
    await shows(/xdev\/agent\/ana/);
    await shot('app-agents');

    // The leader gives ana a part and closes it.
    await newTask('lead', 'Build the shop', 'LEAD the others.');
    await inColumn('Build the shop', 'check');
    await inColumn('Part of ana', 'done');
    await run(`document.querySelector('#agents-tab-tasks').click()`);
    await shows(/lead reported it done/);
    await shot('app-tasks');
    await click('Done: Build the shop');
    await inColumn('Build the shop', 'done');

    // A question: the title and the card say so, and the answer is typed in the terminal.
    await newTask('ana', 'Add a package', 'ASK before you install.');
    await inColumn('Add a package', 'needs');
    await until(async () => /^\(1\)/.test(await run('document.title')), 'the number in the title');
    await shows(/Allow "npm install"\?/);
    await click('Open the terminal of ana');
    await until(async () => /1 or Enter: yes/.test(await screen()), 'the question in the terminal');
    await shot('app-question');
    await run(`document.querySelector('.xterm-helper-textarea').focus()`);
    await send('Input.insertText', { text: '1' });
    await inColumn('Add a package', 'check');
    await until(() => state('ana') === 'idle', 'the end of the turn');

    // A turn that ends with an error leaves an idle agent that needs the person: in the list, in the title and with the reason.
    await click('All agents');
    await newTask('lead', 'Sign in', 'FAIL at once.');
    await inColumn('Sign in', 'needs');
    assert.equal(state('lead'), 'idle');
    await until(async () => /^\(1\)/.test(await run('document.title')), 'the failed turn in the title');
    await run(`document.querySelector('#agents-tab-agents').click()`);
    await shows(/Needs you[\s\S]*Please run \/login/);
    await shot('app-failed-turn');
    await run(`document.querySelector('#agents-tab-tasks').click()`);
    await click('More for Sign in');
    await click('Mark as done');
    await inColumn('Sign in', 'done');
    await until(async () => !/^\(/.test(await run('document.title')), 'nothing that waits any more');
    await run(`document.querySelector('#agents-tab-agents').click()`);
    await click('Open ana');
    await until(async () => (await screen()).trim(), 'the terminal of ana');

    // Something that the person began to type holds a message back, until the person says so.
    await run(`document.querySelector('.xterm-helper-textarea').focus()`);
    await send('Input.insertText', { text: 'and ' });
    await until(() => daemon.parts.sender.hold(agent('ana').id) === 'typed', 'the hold');
    await fill('Message to ana', 'Tell me the version.');
    await click('Send');
    await shows(/Messages wait/);
    await shot('app-hold');
    assert.equal(log().some(entry => entry.paste?.includes('Tell me the version.')), false, 'nothing was typed yet');
    await click('Send now');
    await until(() => log().some(entry => entry.prompt?.includes('Tell me the version.')), 'the message after Send now');
    await until(() => state('ana') === 'idle', 'the end of the turn');

    // Stopped, started with the same conversation, and removed with its worktree.
    const { folder, sessionId } = agent('ana');
    await click('Stop');
    await until(() => state('ana') === 'stopped', 'ana stopped');
    await click('Start');
    await until(() => state('ana') === 'idle', 'ana started again');
    assert.equal(agent('ana').sessionId, sessionId);
    await until(async () => /fake claude resumes/.test(await screen()), 'the conversation that goes on');
    await click('More for ana');
    await click('Remove…');
    await shows(/Remove ana\?/);
    await click('Remove agent');
    await until(() => !agent('ana'), 'ana removed');
    await noDialog();
    await shows(/lead/);
    assert.equal(existsSync(folder), false, 'the worktree without changes is gone');

    assert.deepEqual(log().filter(entry => entry.state === 'dialog' && entry.key !== undefined).map(({ key }) => key), ['1'], 'only the person answered the question');
    assert.deepEqual(problems, [], 'no error in the console of the page');
    console.log('The app works in a browser.');
  } catch (error) {
    await browser?.shot('app-failed').catch(() => undefined);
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
