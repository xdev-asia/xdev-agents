const assert = require('node:assert/strict');
const { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { delimiter, join } = require('node:path');
const { test } = require('node:test');
const { daemonEnvironment, shellEnvironment } = require('./load.cjs')('environment');

/** Folders as this system writes them in one variable. */
const list = (...folders) => folders.join(delimiter);

test('what belongs to the app stays out of the environment of the daemon, and so of every terminal', () => {
  const mount = '/tmp/.mount_xdevAbCd';
  const env = daemonEnvironment({
    HOME: '/home/linh', PATH: list(mount, `${mount}/usr/sbin`, '/usr/bin', '/bin'), LD_LIBRARY_PATH: `${mount}/usr/lib`, XDG_DATA_DIRS: list(`${mount}/usr/share/`, '/usr/share/'),
    GSETTINGS_SCHEMA_DIR: `${mount}/usr/share/glib-2.0/schemas`, APPDIR: mount, APPIMAGE: '/home/linh/xdev.AppImage', ARGV0: 'xdev.AppImage', OWD: '/home/linh',
    ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ATTACH_CONSOLE: '1', CHROME_DESKTOP: 'x.desktop', NODE_OPTIONS: '--max-old-space-size=99', LANG: 'vi_VN.UTF-8'
  }, undefined);
  assert.deepEqual(env, { HOME: '/home/linh', PATH: list('/usr/bin', '/bin'), XDG_DATA_DIRS: '/usr/share/', NODE_OPTIONS: '--max-old-space-size=99', LANG: 'vi_VN.UTF-8' });
});

test('an app that no terminal started gets the PATH and the variables of the shell of the person', () => {
  const env = daemonEnvironment({ HOME: '/Users/linh', PATH: list('/usr/bin', '/bin', '/own'), LANG: 'C' }, { PATH: list('/opt/homebrew/bin', '/usr/bin'), LANG: 'vi_VN.UTF-8', HTTPS_PROXY: 'http://proxy:3128', SHLVL: '1', PWD: '/', OLDPWD: '/x', _: '/usr/bin/env', TERM: 'dumb', APPDIR: '/x' });
  assert.deepEqual(env, { HOME: '/Users/linh', PATH: list('/opt/homebrew/bin', '/usr/bin', '/bin', '/own'), LANG: 'C', HTTPS_PROXY: 'http://proxy:3128' });
});

test('the shell is asked as a login shell that is interactive, and what it prints besides does not matter', { skip: process.platform === 'win32' }, async () => {
  const folder = mkdtempSync(join(tmpdir(), "xdev it's a shell-"));
  try {
    const shell = join(folder, 'shell');
    writeFileSync(shell, `#!/bin/sh\n[ "$1" = -ilc ] || exit 9\necho "Welcome!"\nexport TOOLS="two\nlines" PATH="/opt/tools:$PATH"\neval "$2"\necho bye\n`);
    chmodSync(shell, 0o755);
    const env = await shellEnvironment(process.execPath, { PATH: '/usr/bin:/bin', SHELL: shell }, process.platform);
    assert.equal(env.PATH, '/opt/tools:/usr/bin:/bin');
    assert.equal(env.TOOLS, 'two\nlines');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('the shell has a group of its own, so it cannot take the terminal of the app, and one that hangs ends with what it started', { skip: process.platform === 'win32' }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-shell-group-')), shell = join(folder, 'shell'), started = join(folder, 'started');
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    writeFileSync(shell, '#!/bin/sh\nexport SELF="$$" GROUP="$(ps -o pgid= -p $$)"\neval "$2"\n');
    chmodSync(shell, 0o755);
    const env = await shellEnvironment(process.execPath, { PATH: process.env.PATH, SHELL: shell }, process.platform);
    assert.equal(env.GROUP.trim(), env.SELF);
    writeFileSync(shell, `#!/bin/sh\nsleep 20 &\necho $! > '${started}'\nwait\n`);
    assert.equal(await shellEnvironment(process.execPath, { PATH: process.env.PATH, SHELL: shell }, process.platform, 500), undefined);
    const pid = Number(readFileSync(started, 'utf8'));
    for (const end = Date.now() + 2_000; alive(pid) && Date.now() < end;) await new Promise(done => setTimeout(done, 20));
    assert.equal(alive(pid), false);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('a shell that fails, hangs or is none leaves the environment as it is', async () => {
  assert.equal(await shellEnvironment(process.execPath, { SHELL: '/nowhere/shell' }, 'linux'), undefined);
  assert.equal(await shellEnvironment(process.execPath, { SHELL: process.execPath }, 'linux'), undefined);
  assert.equal(await shellEnvironment(process.execPath, {}, 'win32'), undefined, 'Windows gives every program the same environment');
  if (process.platform === 'win32') return;
  const folder = mkdtempSync(join(tmpdir(), 'xdev-shell-'));
  try {
    const shell = join(folder, 'shell');
    writeFileSync(shell, '#!/bin/sh\nexec sleep 20\n');
    chmodSync(shell, 0o755);
    const began = Date.now();
    assert.equal(await shellEnvironment(process.execPath, { PATH: process.env.PATH, SHELL: shell }, 'linux', 100), undefined);
    assert.ok(Date.now() - began < 5_000);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
