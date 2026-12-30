// The page in a real browser: `npm run test:web`, or `node e2e/run-web.cjs [--shots <folder>]` after `npm run build`.
// jsdom has no layout, no CSP and no canvas, so what only a browser decides is checked here: the page runs under its CSP, a terminal
// shows its screen over the WebSocket of the pty host and takes keys, both themes paint, and no page is wider than a phone. The browser
// is that of browser.cjs; the daemon has a data folder of its own.
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openBrowser, shotsFolder, until } = require('./browser.cjs');
const { codeFor } = require('./web-harness.cjs');
const { cliOptions } = require('./pty-harness.cjs');
const { startDaemon } = require('../dist/daemon/main.js');
const { findPtyHost, processAlive } = require('../dist/daemon/pty-client.js');

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'xdev-web-'));
  const data = join(root, 'data'), project = join(root, 'shop');
  for (const folder of [data, project]) mkdirSync(folder);
  const daemon = await startDaemon({ data, port: 0, log: () => {} });
  let browser;
  try {
    await daemon.projects.add({ path: project });
    // In place of the Claude Code of this computer, which would be asked whether the account is signed in.
    daemon.settings.set('claudeExecutable', process.execPath);
    await daemon.accounts.add({ provider: 'claude', name: 'Work' });
    await daemon.terminals.open(cliOptions('lines', ['200'], { name: 'A terminal' }));

    browser = await openBrowser(root, shotsFolder());
    const { problems, press, run, send, shot, shows } = browser;

    // Sign in with the code; the agents come first. On the Terminals page the terminal attaches, shows what its program printed, and takes keys.
    await send('Page.navigate', { url: `http://127.0.0.1:${daemon.port}/#code=${await codeFor(daemon.port, readFileSync(join(data, 'daemon.key')))}` });
    await shows(/Start an agent/);
    await press('Terminals');
    const screen = () => run(`document.querySelector('.xterm-rows')?.innerText ?? ''`);
    await until(async () => /line 000199/.test(await screen()), 'the screen of the terminal');
    assert.equal(await run('location.hash'), '', 'the code left the address');
    assert.equal(await run('document.title'), 'xDev Agents');
    await run(`document.querySelector('.xterm-helper-textarea').focus()`);
    await send('Input.insertText', { text: 'ok' });
    await until(async () => /got 6f6b/.test(await screen()), 'the answer to the keys');
    // The program was told the size of the view, and the page shows the same one.
    const [, cols, rows] = await until(async () => /size (\d+)x(\d+)/.exec(await screen()), 'the size of the view');
    assert.notEqual(`${cols}x${rows}`, '80x24');
    await shows(new RegExp(`${cols} × ${rows}`));
    // The wheel goes back through what has scrolled away, and forward again; xterm.js limits how far one turn goes.
    const { x, y } = await run(`(() => { const box = document.querySelector('.xterm-screen').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
    const wheel = deltaY => send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY });
    await until(async () => { await wheel(-1_000); return /line 000000/.test(await screen()); }, 'the first line after the wheel');
    await until(async () => { await wheel(1_000); return /got 6f6b/.test(await screen()); }, 'the last line after the wheel');
    await shot('terminals-dark');

    const pages = { Agents: /Start an agent/, Terminals: /A terminal/, Accounts: /Work/, Projects: /shop/, Settings: /terminalPort/ };
    const background = () => run('getComputedStyle(document.body).backgroundColor');
    const dark = await background();
    for (const theme of ['Dark', 'Light']) {
      await run(`document.querySelector('[aria-label="${theme}"], [title="${theme}"]').click()`);
      await until(async () => (await background() === dark) === (theme === 'Dark'), `the ${theme} theme`);
      for (const [name, text] of Object.entries(pages)) {
        await press(name);
        await shows(text);
        await shot(`${name}-${theme}`.toLowerCase());
      }
    }

    // On a phone nothing is cut off at the side.
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    for (const [name, text] of Object.entries(pages)) {
      await run(`[...document.querySelectorAll('button')].find(item => item.textContent.trim() === ${JSON.stringify(name)}).click()`);
      await shows(text);
      const [width, wide] = await until(() => run(`document.documentElement.clientWidth === 390 && [390, document.documentElement.scrollWidth]`), 'the narrow page');
      await shot(`${name}-phone`.toLowerCase());
      assert.ok(wide <= width, `${name} is ${wide} wide on a phone of ${width}`);
    }

    assert.deepEqual(problems, [], 'no error in the console of the page');
    // What the CSP keeps out; last, because the browser writes each refusal to the log as an error.
    assert.equal(await run(`fetch('http://127.0.0.1:1/').then(() => 'reached', () => 'blocked')`), 'blocked');
    assert.equal(await run(`new Promise(done => {
      document.addEventListener('securitypolicyviolation', event => done(event.effectiveDirective), { once: true });
      const script = document.createElement('script'); script.textContent = 'window.injected = true'; document.body.append(script); setTimeout(() => done('ran'), 2000);
    })`), 'script-src-elem', 'an inline script does not run');
    console.log('The pages work in a browser.');
  } catch (error) {
    await browser?.shot('failed').catch(() => undefined);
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
