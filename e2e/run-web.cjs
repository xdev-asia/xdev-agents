// The page in a real browser: `npm run test:web`, or `node e2e/run-web.cjs [--shots <folder>]` after `npm run build`.
// jsdom has no layout, no CSP and no canvas, so what only a browser decides is checked here: the page runs under its CSP, a terminal
// shows its screen over the WebSocket of the pty host and takes keys, both themes paint, and no page is wider than a phone. It drives
// Chrome or Chromium (CHROME, or one on the PATH) over its debugging port, with a profile and a data folder of its own, and lets it
// reach nothing but 127.0.0.1.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { WebSocket } = require('ws');
const { codeFor } = require('./web-harness.cjs');
const { cliOptions } = require('./pty-harness.cjs');
const { startDaemon } = require('../dist/daemon/main.js');
const { findPtyHost, processAlive } = require('../dist/daemon/pty-client.js');

const shots = process.argv.includes('--shots') ? resolve(process.argv[process.argv.indexOf('--shots') + 1]) : undefined;

function findBrowser() {
  if (process.env.CHROME) return process.env.CHROME;
  for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'google-chrome-stable']) {
    try { return execFileSync('which', [name], { encoding: 'utf8' }).trim(); } catch { /* the next one */ }
  }
  throw new Error('No Chrome or Chromium was found. Set CHROME to its path.');
}

async function until(find, what, ms = 15_000) {
  for (const end = Date.now() + ms; ;) {
    const found = await find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(done => setTimeout(done, 50));
  }
}

/** The debugging protocol of the browser. */
async function connect(address) {
  const socket = new WebSocket(address, { perMessageDeflate: false });
  await new Promise((done, failed) => { socket.once('open', done); socket.once('error', failed); });
  let last = 0;
  const waiting = new Map(), listeners = [];
  socket.on('message', data => {
    const message = JSON.parse(String(data));
    if (message.id) {
      const { done, failed } = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) failed(new Error(message.error.message)); else done(message.result);
    } else for (const listener of listeners) listener(message);
  });
  return {
    on: listener => listeners.push(listener),
    send: (method, params = {}, sessionId) => new Promise((done, failed) => { const id = ++last; waiting.set(id, { done, failed }); socket.send(JSON.stringify({ id, method, params, sessionId })); }),
    close: () => socket.close()
  };
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'xdev-web-'));
  const data = join(root, 'data'), project = join(root, 'shop');
  for (const folder of [data, project, join(root, 'home')]) mkdirSync(folder);
  if (shots) mkdirSync(shots, { recursive: true });
  const daemon = await startDaemon({ data, port: 0, log: () => {} });
  let browser, cdp, shot = async () => {};
  try {
    await daemon.projects.add({ path: project });
    await daemon.accounts.add({ provider: 'claude', name: 'Work' });
    await daemon.terminals.open(cliOptions('lines', ['200'], { name: 'A terminal' }));

    browser = spawn(findBrowser(), [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${join(root, 'profile')}`, '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--disable-component-update', '--disable-sync', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--window-size=1280,900', 'about:blank'
    ], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, HOME: join(root, 'home') } });
    let errors = '';
    browser.stderr.on('data', chunk => { errors += chunk; });
    const [, address] = await until(() => /DevTools listening on (ws:\S+)/.exec(errors), 'the browser').catch(error => { throw new Error(`${error.message}\n${errors}`); });
    cdp = await connect(address);
    const problems = [];
    cdp.on(({ method, params }) => {
      if (method === 'Runtime.exceptionThrown') problems.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
      // The page has no icon of its own.
      if (method === 'Log.entryAdded' && params.entry.level === 'error' && !/\/favicon\.ico$/.test(params.entry.url ?? '')) problems.push(`${params.entry.text} ${params.entry.url ?? ''}`);
    });
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: page } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    for (const domain of ['Runtime', 'Log', 'Page']) await cdp.send(`${domain}.enable`, {}, page);
    const run = async expression => {
      const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, page);
      if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
      return result.value;
    };
    const press = label => until(() => run(`(() => { const button = [...document.querySelectorAll('button')].find(item => item.textContent.trim() === ${JSON.stringify(label)}); button?.click(); return Boolean(button); })()`), `the button ${label}`);
    const shows = pattern => until(() => run(`${pattern}.test(document.body.innerText)`), `the text ${pattern}`);
    shot = async name => {
      if (!shots) return;
      await new Promise(done => setTimeout(done, 300));
      writeFileSync(join(shots, `${name}.png`), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' }, page)).data, 'base64'));
    };

    // Sign in with the code; the terminal attaches, shows what its program printed, and takes keys.
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${daemon.port}/#code=${await codeFor(daemon.port, readFileSync(join(data, 'daemon.key')))}` }, page);
    const screen = () => run(`document.querySelector('.xterm-rows')?.innerText ?? ''`);
    await until(async () => /line 000199/.test(await screen()), 'the screen of the terminal');
    assert.equal(await run('location.hash'), '', 'the code left the address');
    assert.equal(await run('document.title'), 'xDev Agents');
    await run(`document.querySelector('.xterm-helper-textarea').focus()`);
    await cdp.send('Input.insertText', { text: 'ok' }, page);
    await until(async () => /got 6f6b/.test(await screen()), 'the answer to the keys');
    // The program was told the size of the view, and the page shows the same one.
    const [, cols, rows] = await until(async () => /size (\d+)x(\d+)/.exec(await screen()), 'the size of the view');
    assert.notEqual(`${cols}x${rows}`, '80x24');
    await shows(new RegExp(`${cols} × ${rows}`));
    // The wheel goes back through what has scrolled away, and forward again; xterm.js limits how far one turn goes.
    const { x, y } = await run(`(() => { const box = document.querySelector('.xterm-screen').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
    const wheel = deltaY => cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY }, page);
    await until(async () => { await wheel(-1_000); return /line 000000/.test(await screen()); }, 'the first line after the wheel');
    await until(async () => { await wheel(1_000); return /got 6f6b/.test(await screen()); }, 'the last line after the wheel');
    await shot('terminals-dark');

    const pages = { Terminals: /A terminal/, Accounts: /Work/, Projects: /shop/, Settings: /terminalPort/ };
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
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, page);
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
    await shot('failed').catch(() => undefined);
    throw error;
  } finally {
    cdp?.close();
    if (browser && browser.exitCode === null) { const gone = new Promise(done => browser.once('exit', done)); browser.kill(); await gone; }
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
