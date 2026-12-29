// The daemon on a server reached through an SSH tunnel: the mode of the
// data folder , the fixed port of the terminal streams, `terminalPort`, and what /local/status says.
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { request } = require('node:http');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { describe, test } = require('node:test');

const harness = require(join(__dirname, '..', 'e2e', 'pty-harness.cjs'));
const { runCli } = require('../dist/daemon/cli.js');
const { provenRequest } = require('../dist/daemon/daemon-start.js');
const { startDaemon } = require('../dist/daemon/main.js');
const { findPtyHost, startPtyHost } = require('../dist/daemon/pty-client.js');
const { DaemonSettings } = require('../dist/daemon/settings.js');

const skip = harness.ptyLibrary().skip ?? false;
const key = 'terminalPort';
const quiet = { out() {}, err() {}, openUrl() {}, timeoutMs: 30_000 };

async function withFolder(run) {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-server-'));
  try {
    return await run(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

/** A program that holds a port of 127.0.0.1 until `close`. */
async function hold(port = 0) {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { port: server.address().port, close: () => new Promise(resolve => server.close(resolve)) };
}

async function freePort() {
  const holder = await hold();
  await holder.close();
  return holder.port;
}

const setPort = (data, value) => writeFileSync(join(data, 'settings.json'), JSON.stringify({ [key]: value }));
const status = (daemon, data) => provenRequest(daemon.port, readFileSync(join(data, 'daemon.key')), 'status', 30_000);
/** Stops the daemon, its pty host and every terminal. */
const stopAll = data => runCli(['stop', '--terminals', '--data', data], quiet);

function get(port, path) {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); }).on('error', reject).end();
  });
}

describe('the data folder', { skip: process.platform === 'win32' && 'modes are POSIX only' }, () => {
  const mode = path => statSync(path).mode & 0o777;

  test('a new data folder is its owner\'s only, whatever the umask; one that exists keeps its mode', () => withFolder(async folder => {
    const before = process.umask(0o022);
    try {
      for (const [name, made, expected] of [['new', false, 0o700], ['old', true, 0o755]]) {
        const data = join(folder, name);
        if (made) mkdirSync(data, { mode: 0o755 });
        const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
        await daemon.stop();
        assert.equal(mode(data), expected, name);
      }
    } finally {
      process.umask(before);
    }
  }));
});

describe(key, () => {
  test('without a value the terminals take a free port when the page has one, or when 8841 is busy, and say nothing is wrong', { skip, timeout: 120_000 }, () => withFolder(async data => {
    // 8841 is held here, or by a daemon of the person already; the page takes any free port.
    const holder = await hold();
    try {
      const daemon = await startDaemon({ data, port: 0, log: () => {} });
      const answer = await status(daemon, data);
      assert.ok(answer.ptyPort > 0 && answer.ptyPort !== 8841);
      assert.deepEqual([answer.terminalPort, answer.terminalsProblem], [null, null]);
      assert.equal(await stopAll(data), 0);
      const host = await startPtyHost({ dataFolder: data, script: join(__dirname, '..', 'dist', 'daemon', 'pty-host-main.js'), args: ['--port', String(holder.port), '--or-free'], timeoutMs: 30_000 });
      assert.ok(host.port > 0 && host.port !== holder.port, 'the busy port falls back to a free one');
    } finally {
      await holder.close();
      await stopAll(data);
    }
  }));

  test('the terminals listen there after each start of the pty host', { skip, timeout: 120_000 }, () => withFolder(async data => {
    const port = await freePort();
    setPort(data, port);
    try {
      for (let start = 1; start <= 3; start++) {
        const daemon = await startDaemon({ data, port: 0, log: () => {} });
        assert.equal(daemon.terminals.port, port, `start ${start}`);
        const answer = await status(daemon, data);
        assert.deepEqual([answer.ptyPort, answer.terminalPort, answer.terminalsProblem], [port, port, null]);
        assert.equal(await stopAll(data), 0);
      }
    } finally {
      await stopAll(data);
    }
  }));

  test('with that port held, the daemon serves its page and names the port; the terminals start once it is free', { skip, timeout: 120_000 }, () => withFolder(async data => {
    const holder = await hold();
    setPort(data, holder.port);
    let held = true;
    try {
      const daemon = await startDaemon({ data, port: 0, log: () => {} });
      assert.equal(await get(daemon.port, '/'), 200);
      const answer = await status(daemon, data);
      assert.equal(answer.ptyPort, null);
      assert.equal(answer.terminalPort, holder.port);
      assert.match(answer.terminalsProblem, new RegExp(`\\b${holder.port}\\b`));

      await holder.close();
      held = false;
      await daemon.terminals.list();
      const after = await status(daemon, data);
      assert.deepEqual([after.ptyPort, after.terminalsProblem], [holder.port, null]);
    } finally {
      if (held) await holder.close();
      await stopAll(data);
    }
  }));

  test('a value edited by hand that is no port counts as none, and status says so', () => withFolder(folder => {
    for (const value of ['8841', 70_000, -1, 1.5, null, true, [8841]]) {
      setPort(folder, value);
      assert.equal(new DaemonSettings({ dataFolder: folder }).terminalPort(), undefined, JSON.stringify(value));
    }
    const settings = new DaemonSettings({ dataFolder: folder });
    const problem = text => { writeFileSync(join(folder, 'settings.json'), text); return settings.terminalPortProblem(); };
    assert.match(problem(`{ "${key}": "8841" }`), /terminalPort is "8841".*ignored/);
    assert.match(problem(`{ "a": 1 "${key}": 8841 }`), /settings\.json is not valid JSON/);
    for (const text of ['', '{}', `{ "${key}": 0 }`, `{ "${key}": 8841, } // kept`]) assert.equal(problem(text), undefined, text);
    assert.equal(settings.terminalPort(), 8841);
  }));

  test('the daemon\'s own port: the page is served, and the terminals name the port', { skip, timeout: 120_000 }, () => withFolder(async data => {
    const port = await freePort();
    setPort(data, port);
    try {
      const daemon = await startDaemon({ data, port, log: () => {} });
      assert.equal(daemon.port, port);
      assert.equal(await get(port, '/'), 200);
      assert.match((await status(daemon, data)).terminalsProblem, new RegExp(`\\b${port}\\b`));
    } finally {
      await stopAll(data);
    }
  }));

  test('a pty host that runs keeps its port and its terminals when the setting changes', { skip, timeout: 120_000 }, () => withFolder(async data => {
    try {
      let daemon = await startDaemon({ data, port: 0, log: () => {} });
      const first = daemon.terminals.port;
      await daemon.stop();
      const port = await freePort();
      setPort(data, port);
      daemon = await startDaemon({ data, port: 0, log: () => {} });
      const answer = await status(daemon, data);
      assert.deepEqual([answer.ptyPort, answer.terminalPort], [first, port]);
      let said = '';
      assert.equal(await runCli(['status', '--data', data], { ...quiet, out: text => { said += text; } }), 0);
      assert.match(said, new RegExp(`terminalPort is ${port}`));
    } finally {
      await stopAll(data);
    }
  }));

  test('a pty host that ended is not "starting": status says so until the next one runs', { skip, timeout: 120_000 }, () => withFolder(async data => {
    try {
      const daemon = await startDaemon({ data, port: 0, log: () => {} });
      process.kill(findPtyHost(data).pid, 'SIGKILL');
      await harness.waitUntil(() => !daemon.terminals.port, 10_000, 'the control connection closes');
      const answer = await status(daemon, data);
      assert.equal(answer.ptyPort, null);
      assert.match(answer.terminalsProblem, /closed/);
      await daemon.terminals.list();
      assert.equal((await status(daemon, data)).terminalsProblem, null);
    } finally {
      await stopAll(data);
    }
  }));

  test('the code of open --print is in no file of the data folder', { skip, timeout: 120_000 }, () => withFolder(async data => {
    const lines = [];
    try {
      await startDaemon({ data, port: 0, log: line => lines.push(line) });
      let printed = '';
      assert.equal(await runCli(['open', '--print', '--data', data], { ...quiet, out: text => { printed += text; } }), 0);
      const code = /#code=([A-Za-z0-9_-]{43})/.exec(printed)[1];
      const files = readdirSync(data, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath ?? entry.path, entry.name));
      assert.ok(files.some(file => file.endsWith('daemon.key')), files.join(' | '));
      for (const file of files) assert.ok(!readFileSync(file, 'latin1').includes(code), file);
      assert.ok(!lines.join('\n').includes(code), 'nor in the log');
    } finally {
      await stopAll(data);
    }
  }));
});
