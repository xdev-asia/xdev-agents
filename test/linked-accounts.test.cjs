// Linked sign-in folders: an account that uses a folder of this computer, such as ~/.claude, in place. The home folder of these tests is
// a temporary one, and the terminals are stand-ins.
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } = require('node:fs');
const { homedir, tmpdir } = require('node:os');
const { dirname, join, sep } = require('node:path');
const { test, describe, beforeEach, afterEach } = require('node:test');
const { AccountsError, DaemonAccounts } = require('../dist/daemon/accounts.js');
const { DaemonSettings } = require('../dist/daemon/settings.js');
const { TerminalProfiles, terminalArguments, terminalProfileEnv } = require('../dist/terminal-profiles.js');

const homeVariable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
const savedHome = process.env[homeVariable];
let root, home, data, claude, profiles;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-linked-')));
  home = join(root, 'home');
  data = join(root, 'data');
  claude = join(home, '.claude');
  mkdirSync(join(claude, 'projects'), { recursive: true });
  mkdirSync(data);
  writeFileSync(join(claude, '.credentials.json'), '{"secret":1}');
  process.env[homeVariable] = home;
  assert.equal(homedir(), home);
  profiles = new TerminalProfiles(data);
});
afterEach(() => {
  if (savedHome === undefined) delete process.env[homeVariable]; else process.env[homeVariable] = savedHome;
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** Every file of a folder with its content and its time. */
const picture = folder => readdirSync(folder, { recursive: true }).sort().map(name => {
  const path = join(folder, name), info = statSync(path);
  return [name, info.mtimeMs, info.isFile() ? readFileSync(path, 'utf8') : ''];
});
const folderIn = (...names) => { const path = join(root, ...names); mkdirSync(path, { recursive: true }); return path; };

describe('TerminalProfiles.link', () => {
  test('keeps the path in the manifest of the account, survives a rename and a use, and changes nothing in the folder, also when the account goes', async () => {
    const before = picture(claude);
    const linked = await profiles.link('claude', '  Mine ', claude);
    assert.equal(linked.configDir, claude);
    assert.equal(linked.linked, true);
    assert.equal(dirname(linked.folder), join(data, 'accounts', 'claude'));
    assert.deepEqual(readdirSync(linked.folder), ['account.json'], 'no folder for a sign-in of its own');
    assert.equal(JSON.parse(readFileSync(join(linked.folder, 'account.json'), 'utf8')).path, claude);
    await profiles.touch(linked);
    await profiles.rename(linked, 'Renamed');
    const [listed] = await profiles.list();
    assert.deepEqual([listed.name, listed.configDir, listed.linked, typeof listed.lastUsedAt], ['Renamed', claude, true, 'number']);
    assert.equal('linked' in await profiles.add('claude', 'Own'), false);
    await profiles.remove(listed);
    assert.equal(existsSync(linked.folder), false);
    assert.deepEqual(picture(claude), before);
  });

  test('refuses a path that is relative, missing, a file, or in or around the accounts, and a folder that is linked already', async () => {
    const own = await profiles.add('claude', 'Own');
    const file = join(root, 'file');
    writeFileSync(file, '');
    const link = join(root, 'link');
    symlinkSync(own.configDir, link, 'junction');
    for (const [path, message] of [
      ['.claude', /absolute/], ['', /absolute/], [join(root, 'none'), /not a folder that exists/], [file, /not a folder that exists/],
      [own.configDir, /accounts of this app/], [join(data, 'accounts'), /accounts of this app/], [link, /accounts of this app/], [data, /accounts of this app/],
    ]) await assert.rejects(profiles.link('claude', 'x', path), message, path);
    await assert.rejects(profiles.link('claude', 'two\nlines', claude), /on one line/);
    assert.equal((await profiles.list()).length, 1, 'nothing was made');

    const work = folderIn('work'), alias = join(root, 'alias');
    symlinkSync(work, alias, 'junction');
    const both = await Promise.allSettled([profiles.link('claude', 'A', work), profiles.link('claude', 'B', work)]);
    assert.deepEqual(both.map(r => r.status), ['fulfilled', 'rejected'], 'also at the same time');
    for (const path of [work, `${work}${sep}`, join(work, '..', 'work'), alias]) await assert.rejects(profiles.link('claude', 'again', path), /linked already.*A/, path);
    assert.equal((await profiles.link('codex', 'Other CLI', work)).configDir, work, 'one folder for each CLI');
  });

  test('an account whose manifest has a path that is none is no account, instead of one with an empty sign-in', async () => {
    const linked = await profiles.link('claude', 'Mine', claude);
    for (const path of ['relative', 7, null, '']) {
      writeFileSync(join(linked.folder, 'account.json'), JSON.stringify({ name: 'Mine', path }));
      assert.deepEqual(await profiles.list(), [], String(path));
    }
  });

  test('Gemini CLI wants the folder named .gemini, since its variable names the one above', async () => {
    const gemini = folderIn('team', '.gemini');
    await assert.rejects(profiles.link('gemini', 'x', dirname(gemini)), /named \.gemini/);
    const linked = await profiles.link('gemini', 'Team', gemini);
    assert.equal(linked.configDir, gemini);
    assert.equal(terminalProfileEnv(linked).GEMINI_CLI_HOME, dirname(gemini));
  });
});

describe('what the CLI of a linked account is started with', () => {
  test('its variable names the folder, but is taken away for the one the CLI uses by itself', async () => {
    for (const [provider, name, variable] of [['claude', '.claude', 'CLAUDE_CONFIG_DIR'], ['codex', '.codex', 'CODEX_HOME'], ['gemini', '.gemini', 'GEMINI_CLI_HOME']]) {
      const standard = folderIn('home', name), alias = join(folderIn('alias'), name), other = folderIn('other', provider, '.gemini');
      const linked = await profiles.link(provider, 'Standard', standard);
      assert.equal(terminalProfileEnv(linked)[variable], null, `${variable} is unset for ${standard}`);
      await profiles.remove(linked);
      symlinkSync(standard, alias, 'junction');
      assert.equal(terminalProfileEnv(await profiles.link(provider, 'Alias', alias))[variable], null, 'also when another path leads to it');
      assert.equal(terminalProfileEnv(await profiles.link(provider, 'Other', other))[variable], provider === 'gemini' ? dirname(other) : other);
      const own = await profiles.add(provider, 'Own');
      assert.equal(terminalProfileEnv(own)[variable], own.configDir);
    }
  });

  test('the keys of the computer are left out as for every account; where the CLI keeps the sign-in stays its own choice', async () => {
    const env = terminalProfileEnv(await profiles.link('claude', 'Mine', claude));
    assert.deepEqual([env.ANTHROPIC_API_KEY, env.CLAUDE_CODE_OAUTH_TOKEN], [null, null]);
    assert.equal('GEMINI_FORCE_FILE_STORAGE' in terminalProfileEnv(await profiles.link('gemini', 'G', folderIn('home', '.gemini'))), false);
    assert.deepEqual(terminalArguments('codex', 'signIn', true), ['login']);
    assert.deepEqual(terminalArguments('codex', 'open', true), []);
    assert.deepEqual(terminalArguments('codex', 'open'), ['-c', 'cli_auth_credentials_store=file']);
  });
});

describe('DaemonAccounts with a linked account', () => {
  let accounts, opened, closed;
  beforeEach(async () => {
    const settings = new DaemonSettings({ dataFolder: data });
    for (const key of ['claudeExecutable', 'codexExecutable', 'geminiExecutable']) await settings.set(key, process.execPath);
    opened = []; closed = [];
    const terminals = {
      reserveSlot: async () => 'slot', releaseSlot: async () => {}, closeWhere: async env => { closed.push(env); },
      open: async launch => { opened.push(launch); return { id: 't', name: launch.name }; },
    };
    accounts = new DaemonAccounts({ dataFolder: data, mediaFolder: join(__dirname, '..', 'media'), settings, terminals });
  });
  const refused = (status, message) => error => error instanceof AccountsError && error.status === status && message.test(error.message);

  test('link answers with the account, without its path; the path may begin with ~/', async () => {
    const account = await accounts.link({ provider: 'claude', name: ' Mine ', path: '~/.claude' });
    assert.deepEqual(Object.keys(account).sort(), ['createdAt', 'id', 'linked', 'name', 'provider', 'quota']);
    assert.deepEqual([account.name, account.linked], ['Mine', true]);
    assert.deepEqual((await accounts.list()).accounts, [account]);
    assert.equal((await profiles.list())[0].configDir, claude);
    assert.equal('linked' in await accounts.add({ provider: 'claude', name: 'Own' }), false);
    assert.equal((await accounts.rename({ account: account.id, name: 'New' })).linked, true);
  });

  test('bad input is 400 and a folder that is linked already is 409', async () => {
    const link = extra => accounts.link({ provider: 'claude', name: 'x', path: claude, ...extra });
    for (const extra of [{ provider: 'other' }, { provider: 'constructor' }, { name: '' }, { name: 5 }, { path: undefined }, { path: 5 }, { path: '' }, { path: '~' }, { path: '~other/.claude' },
      { path: '.claude' }, { path: join(home, 'none') }, { path: `${claude}\0` }, { path: `${sep}${'x'.repeat(5000)}` }, { path: join(data, 'accounts') }]) {
      await assert.rejects(link(extra), refused(400, /./), JSON.stringify(extra).slice(0, 80));
    }
    await link();
    await assert.rejects(link(), refused(409, /linked already/));
  });

  test('a folder that does not answer does not hold the request', async () => {
    const slow = new DaemonAccounts({ dataFolder: data, mediaFolder: '', settings: new DaemonSettings({ dataFolder: data }), statMs: 20, stat: () => new Promise(() => {}) });
    await assert.rejects(slow.link({ provider: 'claude', name: 'x', path: claude }), refused(400, /did not answer/));
  });

  test('open, sign in, the quota and a removal write to the folder of the account only', async () => {
    const work = folderIn('work'), config = folderIn('home', '.claude-work');
    writeFileSync(join(config, 'quota.json'), 'of the person');
    writeFileSync(join(data, 'trust.json'), JSON.stringify({ folders: [work] }));
    const before = picture(config);
    const { id } = await accounts.link({ provider: 'claude', name: 'Work', path: config });
    const [{ folder }] = await profiles.list();

    assert.equal((await accounts.open({ account: id, action: 'open', cwd: work })).capture, true);
    assert.equal(opened[0].env.CLAUDE_CONFIG_DIR, config);
    assert.equal(opened[0].env.XDEV_AGENTS_QUOTA_FOLDER, folder, 'the status line writes there');
    for (const file of ['quota.json', 'quota.txt', 'quota.stamp']) writeFileSync(join(folder, file), 'old');
    await accounts.open({ account: id, action: 'signIn' });
    assert.equal(opened[1].env.CLAUDE_CONFIG_DIR, config, 'the sign-in is that of the linked folder');
    assert.deepEqual(readdirSync(folder).filter(name => name.startsWith('quota')), [], 'the old reading of the account is gone');
    assert.deepEqual(picture(config), before);

    writeFileSync(join(config, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }));
    assert.equal((await accounts.open({ account: id, action: 'open', cwd: work })).capture, false, 'the status line of the person stays');
    const after = picture(config);
    assert.deepEqual(await accounts.remove({ account: id }), { removed: true });
    assert.deepEqual(closed, [{ XDEV_AGENTS_ACCOUNT: id }]);
    assert.deepEqual(picture(config), after);
    assert.equal(existsSync(folder), false);
  });

  test('a linked folder that is gone is said when a terminal is opened, for a sign-in too, and the account can still be removed', async () => {
    const config = folderIn('usb', '.claude');
    const { id } = await accounts.link({ provider: 'claude', name: 'Usb', path: config });
    renameSync(config, `${config}-away`);
    for (const action of ['open', 'signIn']) {
      await assert.rejects(accounts.open({ account: id, action, cwd: root }), error => refused(409, /sign-in folder/)(error) && error.message.includes(config));
    }
    assert.deepEqual([opened, existsSync(config)], [[], false], 'nothing was opened or made');
    assert.equal((await accounts.list()).accounts.length, 1);
    renameSync(`${config}-away`, config);
    await accounts.open({ account: id, action: 'open', cwd: root });
    rmSync(config, { recursive: true });
    assert.deepEqual(await accounts.remove({ account: id }), { removed: true });
  });
});
