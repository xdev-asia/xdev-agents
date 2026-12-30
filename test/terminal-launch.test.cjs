// What a terminal of an account is started with (src/terminal-launch.ts), and the status line command it may get (media/).
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe } = require('node:test');
const { claudeLoginScript } = require('../dist/claude-login.js');
const { terminalLaunch } = require('../dist/terminal-launch.js');
const { terminalProfileEnv } = require('../dist/terminal-profiles.js');

const id = '11111111-2222-4333-8444-555555555555';
const profile = provider => ({ provider, name: 'Work', folder: join('/data', 'accounts', provider, id), configDir: join('/data', 'accounts', provider, id, 'home') });
const capture = { slot: 's1', hook: '/app/media/claude-quota.cjs', node: '/usr/bin/node', folder: profile('claude').folder, settingsFile: '/app/media/claude-quota-settings.json' };
const launch = (provider, extra = {}) => terminalLaunch({ profile: profile(provider), action: 'open', platform: 'linux', cli: `/bin/${provider}`, ...extra });
const codexStore = ['-c', 'cli_auth_credentials_store=file'];

describe('terminalLaunch', () => {
  test('the CLI starts with the folder and the id of its account, and without the keys of the computer', () => {
    for (const provider of ['claude', 'codex', 'gemini']) {
      const options = launch(provider, { cwd: '/work' });
      assert.equal(options.shellPath, `/bin/${provider}`);
      assert.deepEqual(options.shellArgs, provider === 'codex' ? codexStore : []);
      assert.equal(options.cwd, '/work');
      assert.deepEqual(options.env, { ...terminalProfileEnv(profile(provider)), XDEV_AGENTS_ACCOUNT: `${provider}:${id}` });
    }
    assert.equal(launch('claude').env.ANTHROPIC_API_KEY, null);
    assert.equal('cwd' in launch('claude'), false);
  });

  test('Codex of a linked account looks for its sign-in where it put it, which may be the keyring', () => {
    const linked = { ...profile('codex'), configDir: '/home/me/.codex-work', linked: true };
    assert.deepEqual(launch('codex', { profile: linked }).shellArgs, []);
    assert.deepEqual(launch('codex', { profile: linked, action: 'signIn' }).shellArgs, ['login']);
    assert.equal(launch('codex', { profile: linked }).env.CODEX_HOME, '/home/me/.codex-work');
  });

  test('the name says the CLI, the action and the account, unless one is given', () => {
    assert.deepEqual(['open', 'bypass', 'signIn'].map(action => launch('claude', { action }).name), ['Claude Code · Work', 'Claude Code · Bypass · Work', 'Claude Code · Sign in · Work']);
    assert.equal(launch('codex', { name: 'Leader' }).name, 'Leader');
  });

  test('the arguments come in one order: the action, the settings, more arguments, the session', () => {
    const { shellArgs, env } = launch('claude', { action: 'bypass', capture, args: ['--model', 'opus'], session: { args: ['--session-id', id], terminalId: 't1' } });
    assert.deepEqual(shellArgs, ['--dangerously-skip-permissions', '--settings', capture.settingsFile, '--model', 'opus', '--session-id', id]);
    assert.equal(env.XDEV_AGENTS_TERMINAL_ID, 't1');
    assert.deepEqual([env.XDEV_AGENTS_QUOTA_SLOT, env.XDEV_AGENTS_QUOTA_HOOK, env.XDEV_AGENTS_NODE, env.XDEV_AGENTS_QUOTA_FOLDER], ['s1', capture.hook, capture.node, capture.folder]);
    assert.deepEqual(launch('codex', { action: 'bypass', session: { args: ['resume', '--last'], terminalId: 't2' } }).shellArgs,
      [...codexStore, '--dangerously-bypass-approvals-and-sandbox', 'resume', '--last']);
    assert.deepEqual(launch('claude', { capture, settingsFile: '/data/own.json' }).shellArgs, ['--settings', '/data/own.json'], 'one settings file, the given one');
    const more = launch('claude', { capture, env: { MORE: '1', XDEV_AGENTS_NODE: '/other/node' } }).env;
    assert.deepEqual([more.MORE, more.XDEV_AGENTS_NODE, more.XDEV_AGENTS_QUOTA_SLOT], ['1', '/other/node', 's1'], 'more variables, which win');
  });

  test('a Claude sign-in runs the script that checks it; with a slot, the CLI it opens gets the settings', () => {
    const signIn = launch('claude', { action: 'signIn' });
    assert.deepEqual([signIn.shellPath, signIn.shellArgs], ['/bin/sh', ['-c', claudeLoginScript]]);
    assert.equal(signIn.env.XDEV_AGENTS_CLI_PATH, '/bin/claude');
    assert.equal('XDEV_AGENTS_CLAUDE_SETTINGS' in signIn.env, false);
    assert.equal(launch('claude', { action: 'signIn', capture }).env.XDEV_AGENTS_CLAUDE_SETTINGS, capture.settingsFile);
    assert.deepEqual(launch('codex', { action: 'signIn' }).shellArgs, [...codexStore, 'login']);
    assert.deepEqual(launch('gemini', { action: 'signIn' }).shellArgs, []);
    const windows = launch('claude', { action: 'signIn', platform: 'win32', cli: 'C:\\claude.exe' });
    assert.deepEqual([windows.shellPath, windows.shellArgs], ['C:\\claude.exe', ['auth', 'login', '--claudeai']]);
  });

  test('on Windows a .cmd runs through PowerShell, its arguments quoted and its path in a variable', () => {
    const { shellPath, shellArgs, env } = launch('claude', { platform: 'win32', cli: 'C:\\it\'s\\claude.CMD', systemRoot: 'D:\\Windows', args: ["a 'b'"] });
    assert.match(shellPath, /^D:\\Windows.System32.WindowsPowerShell.v1\.0.powershell\.exe$/);
    assert.deepEqual(shellArgs, ['-NoLogo', '-NoProfile', '-Command', "& $env:XDEV_AGENTS_CLI_PATH 'a ''b'''; exit $LASTEXITCODE"]);
    assert.equal(env.XDEV_AGENTS_CLI_PATH, 'C:\\it\'s\\claude.CMD');
    assert.equal(launch('claude', { cli: '/bin/claude.cmd' }).shellPath, '/bin/claude.cmd', 'elsewhere it is a program like any other');
  });
});

describe('the status line command', { skip: process.platform === 'win32' && 'it runs in bash here' }, () => {
  const media = join(__dirname, '..', 'media');
  const { command } = JSON.parse(readFileSync(join(media, 'claude-quota-settings.json'), 'utf8')).statusLine;
  const now = Math.floor(Date.now() / 1000);

  function run(folder, extra = {}) {
    const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 42, resets_at: now + 900 } }, transcript_path: 'private' });
    const { status, stdout, stderr, error } = spawnSync('bash', ['-c', command], {
      input, encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, XDEV_AGENTS_QUOTA_FOLDER: folder, XDEV_AGENTS_QUOTA_HOOK: join(media, 'claude-quota.cjs'), XDEV_AGENTS_NODE: process.execPath, ...extra }
    });
    // The last text is printed without reading the input, so the command can be over before all of that is written.
    if (error && error.code !== 'EPIPE') throw error;
    assert.equal(status, 0, stderr);
    return stdout;
  }

  test('it writes the reading to the folder of the account, and for 30 s prints the last text without starting node', t => {
    const folder = mkdtempSync(join(tmpdir(), 'xdev status line '));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const text = run(folder);
    assert.match(text, /42/);
    assert.equal(JSON.parse(readFileSync(join(folder, 'quota.json'), 'utf8')).rate_limits.five_hour.used_percentage, 42);
    assert.equal(readFileSync(join(folder, 'quota.txt'), 'utf8').trim(), text.trim());

    writeFileSync(join(folder, 'quota.txt'), 'the last text\n');
    writeFileSync(join(folder, 'quota.stamp'), `${now}\n`);
    assert.equal(run(folder, { XDEV_AGENTS_QUOTA_NOW: String(now + 29), XDEV_AGENTS_QUOTA_HOOK: '/none' }), 'the last text');
    assert.match(run(folder, { XDEV_AGENTS_QUOTA_NOW: String(now + 31) }), /42/, 'then the reading is taken again');
  });

  test('where the PATH has no node, the Node of the daemon runs it', t => {
    const folder = mkdtempSync(join(tmpdir(), 'xdev-status-line-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const bash = execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim();
    const text = execFileSync(bash, ['-c', command], {
      input: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 7, resets_at: now + 900 } } }), encoding: 'utf8', timeout: 20_000,
      env: { PATH: folder, XDEV_AGENTS_QUOTA_FOLDER: folder, XDEV_AGENTS_QUOTA_HOOK: join(media, 'claude-quota.cjs'), XDEV_AGENTS_NODE: process.execPath }
    });
    assert.match(text, /7/);
  });
});
