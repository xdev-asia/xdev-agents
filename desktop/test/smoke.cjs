// The real app, after `npm run app`: `npm run test:app`, with `-- --packed` that of `npm run build:dir`, with `-- --app <file>` another. It opens a
// window, so on Linux it runs under xvfb-run where that is installed (`--here` uses the display of this computer). The home folder, the data folder and
// the profile are its own, the ports are free ones, and it stops the daemon and the terminal host that it started. `--shots <folder>` keeps pictures.
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { WebSocket } = require('ws');

const linux = process.platform === 'linux', desktop = join(__dirname, '..');
const option = name => process.argv.includes(name) ? resolve(process.argv[process.argv.indexOf(name) + 1]) : undefined;
/** Where `npm run build:dir` puts the app. */
const built = join(desktop, 'dist', { linux: 'linux-unpacked/xdev-agents-desktop', win32: 'win-unpacked/xDev Agents.exe', darwin: `mac${process.arch === 'arm64' ? '-arm64' : ''}/xDev Agents.app/Contents/MacOS/xDev Agents` }[process.platform]);
const packed = option('--app') ?? (process.argv.includes('--packed') ? built : undefined), shots = option('--shots');

if (linux && !process.argv.includes('--here') && !process.env.XDEV_DESKTOP_XVFB && spawnSync('which', ['xvfb-run']).status === 0) {
  const { status } = spawnSync('xvfb-run', ['-a', '-s', '-screen 0 1400x1000x24', process.execPath, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, XDEV_DESKTOP_XVFB: '1' } });
  process.exit(status ?? 1);
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

async function until(find, what, ms = 30_000) {
  for (const end = Date.now() + ms; ;) {
    const found = await find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(done => setTimeout(done, 50));
  }
}

/** The debugging protocol of the browser engine. */
async function connect(address) {
  const socket = new WebSocket(address, { perMessageDeflate: false });
  await new Promise((done, failed) => { socket.once('open', done); socket.once('error', failed); });
  let last = 0;
  const waiting = new Map();
  socket.on('message', data => {
    const { id, error, result } = JSON.parse(String(data));
    if (!id) return;
    const { done, failed } = waiting.get(id);
    if (error) failed(new Error(error.message)); else done(result);
  });
  socket.on('close', () => { for (const { failed } of waiting.values()) failed(new Error('The app closed the connection.')); });
  const send = (method, params = {}, sessionId) => new Promise((done, failed) => { const id = ++last; waiting.set(id, { done, failed }); socket.send(JSON.stringify({ id, method, params, sessionId })); });
  return { send, close: () => socket.close() };
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'xdev-desktop-')), data = join(root, 'data'), home = join(root, 'home'), profile = join(root, 'profile');
  mkdirSync(home);
  if (shots) mkdirSync(shots, { recursive: true });
  const runtime = join(desktop, 'build', 'runtime');
  assert.ok(existsSync(join(runtime, 'runtime.json')), `no runtime in ${runtime}: npm run app makes it`);
  const node = join(runtime, 'bin', process.platform === 'win32' ? 'node.exe' : 'node');

  const env = { ...process.env, HOME: home, USERPROFILE: home, NO_AT_BRIDGE: '1' };
  if (process.env.XDEV_DESKTOP_XVFB) { delete env.WAYLAND_DISPLAY; env.XDG_SESSION_TYPE = 'x11'; }
  const command = packed ? [packed, []] : [require('electron'), [desktop]];
  const flags = ['--data', data, '--port', '0', `--user-data-dir=${profile}`, '--remote-debugging-port=0'];
  const running = new Set(), pids = new Set();
  let output = '';

  /** Starts the app and waits for its page. */
  async function open() {
    const child = spawn(command[0], [...command[1], ...flags], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    running.add(child);
    child.once('exit', () => running.delete(child));
    let errors = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { errors += chunk; output += chunk; });
    const [, address] = await until(() => {
      if (child.exitCode !== null || child.signalCode) throw new Error(`The app ended (${child.exitCode ?? child.signalCode}).\n${errors}`);
      return /DevTools listening on (ws:\S+)/.exec(errors);
    }, 'the app').catch(error => { throw new Error(`${error.message}\n${errors}`); });
    const cdp = await connect(address);
    const target = await until(async () => (await cdp.send('Target.getTargets')).targetInfos.find(each => each.type === 'page'), 'the window');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const run = async expression => {
      const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sessionId);
      if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
      return result.value;
    };
    return {
      child, cdp, run,
      signedIn: () => until(() => run(`location.protocol === 'http:' && /Connected/.test(document.body.innerText) && Boolean(sessionStorage.getItem('xdev-agents.session'))`).catch(() => false), 'the page, signed in'),
      press: label => run(`[...document.querySelectorAll('a')].find(link => link.textContent === ${JSON.stringify(label)}).click()`),
      shows: text => until(() => run(`document.body.innerText.includes(${JSON.stringify(text)})`).catch(() => false), `the text ${text}`),
      async shot(name) {
        if (!shots) return;
        await new Promise(done => setTimeout(done, 300));
        writeFileSync(join(shots, `${packed ? 'packed' : 'repository'}-${name}.png`), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)).data, 'base64'));
      },
      async quit() {
        const ended = new Promise(done => child.once('exit', done));
        cdp.send('Browser.close').catch(() => undefined);
        // On macOS an app goes on without a window; it ends in order at SIGTERM.
        const late = [setTimeout(() => { if (process.platform === 'darwin') child.kill('SIGTERM'); }, 3_000), setTimeout(() => child.kill('SIGKILL'), 20_000)];
        await ended;
        late.forEach(clearTimeout);
        cdp.close();
        assert.equal(child.signalCode, null, 'the app ended by itself');
      }
    };
  }

  const record = name => { try { return JSON.parse(readFileSync(join(data, name), 'utf8')); } catch { return undefined; } };
  const stop = (...more) => execFileSync(node, [join(runtime, 'dist', 'daemon', 'cli.js'), 'stop', ...more, '--data', data], { env, encoding: 'utf8' });

  // The one-time code may stand in no command line while the app starts and signs in.
  const seen = new Set();
  const watch = linux && setInterval(() => {
    for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
      try { if (/code=[A-Za-z0-9_-]{43}/.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8'))) seen.add(pid); } catch { /* gone, or another user's */ }
    }
  }, 20);
  const visits = [], elsewhere = createServer((request, response) => { visits.push(request.url); response.end('elsewhere'); });
  await new Promise(done => elsewhere.listen(0, '127.0.0.1', done));
  const other = `http://127.0.0.1:${elsewhere.address().port}/`;
  try {
    let app = await open();
    await app.signedIn();
    if (linux) clearInterval(watch);
    assert.deepEqual([...seen], [], 'the code was in a command line');
    const daemon = record('daemon.json'), host = await until(() => record('ptyhost.json'), 'the terminal host');
    for (const { pid } of [daemon, host]) pids.add(pid);
    await app.shot('signed-in');

    // The page is a page: nothing of Node.js, no way out of the daemon's address, no window, no permission but to write to the clipboard and to notify.
    assert.equal(await app.run('[typeof require, typeof process, typeof module].join()'), 'undefined,undefined,undefined');
    assert.match(await app.run('navigator.userAgent'), / xDevAgentsDesktop\/\d+\.\d+\.\d+$/);
    assert.equal(await app.run('location.hash'), '');
    const address = await app.run('location.href');
    await app.run(`location.href = ${JSON.stringify(other)}; new Promise(done => setTimeout(done, 500))`);
    assert.equal(await app.run('location.href'), address);
    assert.equal(await app.run(`window.open('file:///') === null`), true);
    assert.deepEqual(visits, []);
    const allowed = name => app.run(`navigator.permissions.query({ name: '${name}' }).then(found => found.state)`);
    assert.deepEqual([await allowed('clipboard-write'), await allowed('clipboard-read'), await allowed('notifications'), await allowed('geolocation')], ['granted', 'denied', 'granted', 'denied']);
    if (linux) {
      const renderers = readdirSync('/proc').filter(name => {
        try { const line = readFileSync(`/proc/${name}/cmdline`, 'utf8'); return line.includes('--type=renderer') && line.includes(profile); } catch { return false; }
      });
      assert.ok(renderers.length, 'the process of the page');
      for (const pid of renderers) {
        assert.match(readFileSync(`/proc/${pid}/status`, 'utf8'), /^Seccomp:\t2$/m, 'the inner part of the sandbox');
        assert.notEqual(readlinkSync(`/proc/${pid}/ns/pid`), readlinkSync('/proc/self/ns/pid'), 'the outer part of the sandbox');
      }
    }

    // A terminal opens on the Node.js of the runtime, in the data folder, with nothing of the app in its environment.
    const told = join(root, 'told.json');
    const script = `require('node:fs').writeFileSync(${JSON.stringify(told)}, JSON.stringify({ node: process.execPath, env: process.env }))`;
    const answer = await app.run(`fetch('/api/terminals/open', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + JSON.parse(sessionStorage.getItem('xdev-agents.session')).secret },
      body: JSON.stringify(${JSON.stringify({ shellPath: join(data, 'runtime', JSON.parse(readFileSync(join(runtime, 'runtime.json'), 'utf8')).id, 'bin', process.platform === 'win32' ? 'node.exe' : 'node'), shellArgs: ['-e', script] })})
    }).then(answer => answer.status)`);
    assert.equal(answer, 200);
    const terminal = await until(() => { try { return JSON.parse(readFileSync(told, 'utf8')); } catch { return undefined; } }, 'the program in the terminal');
    assert.ok(terminal.node.includes('runtime'));
    assert.deepEqual(Object.keys(terminal.env).filter(name => /^(ELECTRON_|APPDIR$|APPIMAGE$|CHROME_DESKTOP$)/.test(name)), []);

    // A second start shows the window that is there; the end of the app ends neither the daemon nor the terminal host.
    const second = spawn(command[0], [...command[1], ...flags], { env, stdio: 'ignore' });
    running.add(second);
    assert.equal(await new Promise(done => second.once('exit', done)), 0);
    running.delete(second);
    assert.equal(await app.run('location.href'), address);
    await app.quit();
    assert.deepEqual([daemon.pid, host.pid].map(alive), [true, true], 'the daemon and the terminal host go on');

    // The next start finds them. When the daemon is stopped, the window says so, and its button starts it again.
    app = await open();
    await app.signedIn();
    assert.equal(record('daemon.json').pid, daemon.pid);
    stop();
    await app.shows('The daemon is stopped');
    await app.shot('stopped');
    await app.press('Start the daemon');
    await app.signedIn();
    pids.add(record('daemon.json').pid);
    assert.notEqual(record('daemon.json').pid, daemon.pid);
    assert.equal(record('ptyhost.json').pid, host.pid, 'the terminals went on');
    await app.quit();

    // An older daemon is there when the app starts: the person has it started again, and the terminals go on.
    stop();
    const { version } = JSON.parse(readFileSync(join(runtime, 'runtime.json'), 'utf8')), older = join(root, 'older');
    for (const part of ['dist', 'media', 'node_modules']) cpSync(join(runtime, part), join(older, part), { recursive: true });
    writeFileSync(join(older, 'package.json'), JSON.stringify({ version: '0.0.1' }));
    await until(() => !record('daemon.json'), 'the end of the daemon');
    spawn(node, [join(older, 'dist', 'daemon', 'main.js'), '--data', data, '--port', '0'], { env, detached: true, stdio: 'ignore', windowsHide: true }).unref();
    pids.add((await until(() => record('daemon.json'), 'the older daemon')).pid);
    app = await open();
    await app.shows('It has version 0.0.1');
    await app.shot('older');
    await app.press(`Start it again with ${version}`);
    await app.signedIn();
    pids.add(record('daemon.json').pid);
    assert.equal(record('daemon.json').version, version);
    assert.equal(record('ptyhost.json').pid, host.pid);
    await app.quit();

    assert.doesNotMatch(output, /code=/, 'the code is in the output of the app');
    for (const name of readdirSync(data).filter(each => each.endsWith('.log'))) assert.doesNotMatch(readFileSync(join(data, name), 'utf8'), /code=[A-Za-z0-9_-]{20}/, name);
    console.log(`The app works (${packed ?? 'from the repository'}).`);
  } finally {
    clearInterval(watch);
    elsewhere.close();
    for (const child of running) child.kill('SIGKILL');
    for (const name of ['daemon.json', 'ptyhost.json']) if (record(name)) pids.add(record(name).pid);
    try { stop('--terminals'); } catch (error) { console.error(`stop: ${error.message}`); }
    await until(() => [...pids].every(pid => !alive(pid)), 'the end of the daemon and the terminal host', 10_000).catch(() => { for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL'); });
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
