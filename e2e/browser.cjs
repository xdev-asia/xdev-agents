// Chrome or Chromium (CHROME, or one on the PATH) over its debugging port, for the checks of the page in a real browser: run-web.cjs and
// run-agents-web.cjs. It gets a profile of its own and reaches nothing but 127.0.0.1.
const { execFileSync, spawn } = require('node:child_process');
const { mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { WebSocket } = require('ws');

/** The folder of `--shots <folder>`, made; undefined without it. */
function shotsFolder() {
  const index = process.argv.indexOf('--shots');
  if (index < 0) return undefined;
  const folder = resolve(process.argv[index + 1]);
  mkdirSync(folder, { recursive: true });
  return folder;
}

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

/** A browser with one empty page. `root`: a folder for its profile and its home. `shots`: where `shot` writes; without it `shot` does nothing. */
async function openBrowser(root, shots) {
  const home = join(root, 'home'), profile = join(root, 'profile');
  mkdirSync(home, { recursive: true });
  const browser = spawn(findBrowser(), [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--window-size=1280,900', 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, HOME: home } });
  let errors = '', cdp;
  browser.stderr.on('data', chunk => { errors += chunk; });
  const close = async () => {
    cdp?.close();
    if (browser.exitCode === null) { const gone = new Promise(done => browser.once('exit', done)); browser.kill(); await gone; }
    // Its other programs end a little later and write until then, and Node.js 22 does not look again at a folder that got a file while it was removed.
    await until(() => { try { rmSync(profile, { recursive: true, force: true }); return true; } catch { return false; } }, 'the end of the other programs of the browser');
  };
  try {
    const [, address] = await until(() => /DevTools listening on (ws:\S+)/.exec(errors), 'the browser').catch(error => { throw new Error(`${error.message}\n${errors}`); });
    cdp = await connect(address);
    const problems = [];
    cdp.on(({ method, params }) => {
      if (method === 'Runtime.exceptionThrown') problems.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
      // The page has no icon of its own.
      if (method === 'Log.entryAdded' && params.entry.level === 'error' && !/\/favicon\.ico$/.test(params.entry.url ?? '')) problems.push(`${params.entry.text} ${params.entry.url ?? ''}`);
    });
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => cdp.send(method, params, sessionId);
    for (const domain of ['Runtime', 'Log', 'Page']) await send(`${domain}.enable`);
    const run = async expression => {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
      return result.value;
    };
    return {
      /** The errors of the page and its console so far. */
      problems, send, run, close,
      press: label => until(() => run(`(() => { const button = [...document.querySelectorAll('button')].find(item => item.textContent.trim() === ${JSON.stringify(label)}); button?.click(); return Boolean(button); })()`), `the button ${label}`),
      shows: pattern => until(() => run(`${pattern}.test(document.body?.innerText ?? '')`), `the text ${pattern}`),
      async shot(name) {
        if (!shots) return;
        await new Promise(done => setTimeout(done, 300));
        writeFileSync(join(shots, `${name}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      }
    };
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = { openBrowser, shotsFolder, until };
