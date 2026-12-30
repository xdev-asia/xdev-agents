// The daemon as the app starts it: from dist/ with this Node.js in place of the runtime, with a data folder of its own.
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { Daemon, olderThan } = require('./load.cjs')('daemon');

const built = join(__dirname, '..', 'build', 'runtime');
const skip = existsSync(join(built, 'runtime.json')) ? false : 'npm run app was not run';
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('versions are compared by their numbers', () => {
  for (const [a, b] of [['0.1.0', '0.1.1'], ['0.9.0', '0.10.0'], ['0.1.0', '1.0.0']]) {
    assert.equal(olderThan(a, b), true, `${a} < ${b}`);
    assert.equal(olderThan(b, a), false, `${b} < ${a}`);
  }
  for (const [a, b] of [['0.1.0', '0.1.0'], ['0.1.0-beta.1', '0.1.0'], ['', '0.1.0'], ['x', '0.1.0']]) assert.equal(olderThan(a, b), false, `${a} and ${b}`);
});

test('it starts from the runtime in the data folder, gives a code, goes on without the app and ends when it is told to', { skip, timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'xdev-desktop-daemon-')), data = join(root, 'data');
  const options = { data, port: 0, source: built, environment: async () => ({ ...process.env, ELECTRON_RUN_AS_NODE: undefined }), services: { platform: 'none' } };
  const daemon = new Daemon(options);
  const pids = [];
  try {
    assert.equal(await daemon.find(), undefined);
    const [one, two] = await Promise.all([daemon.start(), new Daemon(options).start()]);
    pids.push(one.pid);
    assert.deepEqual([one.pid, one.port, one.version], [two.pid, two.port, two.version], 'two apps, one daemon');
    assert.equal(one.version, JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')).version);
    assert.equal(daemon.runs(one), true);
    assert.equal(daemon.replaceable(one), false);
    assert.equal(daemon.replaceable({ ...one, version: '0.0.1' }), true);
    const [a, b] = [await daemon.address(one), await daemon.address(one)];
    assert.match(a, new RegExp(`^http://127\\.0\\.0\\.1:${one.port}/#code=[A-Za-z0-9_-]{43}$`));
    assert.notEqual(a, b);

    // The terminal host is up once its record is there; it runs from the data folder too, and it stays when only the daemon stops.
    const record = join(data, 'ptyhost.json');
    for (const end = Date.now() + 20_000; !existsSync(record) && Date.now() < end;) await new Promise(done => setTimeout(done, 50));
    const host = JSON.parse(readFileSync(record, 'utf8')).pid;
    pids.push(host);
    if (process.platform === 'linux') {
      for (const pid of pids) assert.ok(readFileSync(`/proc/${pid}/cmdline`, 'utf8').startsWith(join(data, 'runtime')), 'nothing runs from the folder of the app');
      assert.equal(readFileSync(`/proc/${host}/environ`, 'utf8').includes('ELECTRON_RUN_AS_NODE'), false);
    }
    await daemon.stop(false);
    assert.equal(daemon.runs(one), false);
    assert.equal(alive(one.pid), false, 'its lock is free for the next one');
    assert.equal(alive(host), true);
    const again = await daemon.start();
    pids.push(again.pid);
    assert.equal(JSON.parse(readFileSync(record, 'utf8')).pid, host, 'the same terminal host');
    await daemon.stop(true);
    assert.deepEqual(pids.filter(alive), []);
  } finally {
    await daemon.stop(true).catch(() => undefined);
    for (const pid of pids) if (alive(pid)) process.kill(pid);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('old runtimes go when nothing runs from them', { skip, timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'xdev-desktop-old-')), data = join(root, 'data'), old = join(data, 'runtime', '0.0.1-000000000000');
  mkdirSync(old, { recursive: true });
  const daemon = new Daemon({ data, port: 0, source: built, environment: async () => process.env, services: { platform: 'none' } });
  let pid;
  try {
    pid = (await daemon.start()).pid;
    assert.equal(existsSync(old), false);
    mkdirSync(old);
    // The terminal host goes on while the daemon stops, so a start does not know what it needs of the older version.
    const record = join(data, 'ptyhost.json');
    for (const end = Date.now() + 20_000; !existsSync(record) && Date.now() < end;) await new Promise(done => setTimeout(done, 50));
    await daemon.stop(false);
    pid = (await daemon.start()).pid;
    assert.equal(existsSync(old), true);
  } finally {
    await daemon.stop(true).catch(() => undefined);
    if (pid && alive(pid)) process.kill(pid);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('the Node.js of the runtime runs the hooks with nothing of Electron in the environment', { skip }, () => {
  const { execFileSync } = require('node:child_process');
  const folder = mkdtempSync(join(tmpdir(), 'xdev-desktop-hook-'));
  try {
    const node = join(built, 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
    execFileSync(node, ['-e', 'require(process.env.XDEV_AGENTS_QUOTA_HOOK)'], {
      env: { XDEV_AGENTS_QUOTA_HOOK: join(built, 'media', 'claude-quota.cjs'), XDEV_AGENTS_QUOTA_FOLDER: folder, ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) },
      input: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 12, resets_at: 1_900_000_000 } } })
    });
    assert.match(readFileSync(join(folder, 'quota.txt'), 'utf8'), /12/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
