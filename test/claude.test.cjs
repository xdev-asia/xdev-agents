const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtemp, readFile, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join } = require('node:path');
const { test } = require('node:test');
const { claudeLoginScript } = require('../dist/claude-login.js');
const { TerminalProfiles, terminalArguments, terminalProfileId, terminalProfileEnv, findTerminalExecutable } = require('../dist/terminal-profiles.js');

test('bypass uses fixed provider flags for one session and preserves normal sign-in', () => {
  assert.deepEqual(terminalArguments('claude', 'bypass'), ['--dangerously-skip-permissions']);
  assert.deepEqual(terminalArguments('codex', 'bypass'), [
    '-c', 'cli_auth_credentials_store=file', '--dangerously-bypass-approvals-and-sandbox'
  ]);
  assert.deepEqual(terminalArguments('gemini', 'bypass'), ['--approval-mode=yolo']);
  assert.deepEqual(terminalArguments('claude', 'open'), []);
  assert.deepEqual(terminalArguments('claude', 'signIn'), ['auth', 'login', '--claudeai']);
  assert.deepEqual(terminalArguments('codex', 'signIn'), ['-c', 'cli_auth_credentials_store=file', 'login']);
});

test('Claude accounts have folders of their own, and two readers of one data folder see the same accounts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xdev-claude-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const firstWindow = new TerminalProfiles(dir);
  const secondWindow = new TerminalProfiles(dir);
  assert.deepEqual(await firstWindow.list(), []);

  const [personal, work] = await Promise.all([
    firstWindow.add('claude', '  Cá nhân  '),
    secondWindow.add('claude', 'Công việc')
  ]);
  assert.notEqual(personal.configDir, work.configDir);
  await writeFile(join(personal.configDir, 'settings.json'), '{"account":"personal"}');
  await writeFile(join(work.configDir, 'settings.json'), '{"account":"work"}');
  assert.deepEqual(await secondWindow.list(), [personal, work]);
  assert.equal(dirname(personal.folder), join(dir, 'accounts', 'claude'));
  assert.equal(personal.configDir, join(personal.folder, 'home'), 'what the app keeps of an account is not in the folder of the CLI');
  assert.equal(terminalProfileId(personal), `claude:${basename(personal.folder)}`);
  assert.equal(terminalProfileEnv(personal).CLAUDE_CONFIG_DIR, personal.configDir);
  assert.equal(terminalProfileEnv(work).CLAUDE_CONFIG_DIR, work.configDir);
  await secondWindow.rename(work, '  Work  ');
  assert.deepEqual(await firstWindow.list(), [personal, { ...work, name: 'Work' }]);
  assert.equal(await readFile(join(work.configDir, 'settings.json'), 'utf8'), '{"account":"work"}');
  await assert.rejects(firstWindow.rename({ ...work, folder: dir }, 'Outside the store'), /no longer available/);
  await assert.rejects(firstWindow.add('claude', 'bad\nname'), /on one line/);
});

test('the times of an account survive a rename, and what is no time or no account in a manifest is ignored', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xdev-manifest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TerminalProfiles(dir);
  const profile = await store.add('codex', 'Team');
  assert.equal(typeof profile.createdAt, 'number');
  await store.touch(profile);
  await store.rename(profile, 'Team A');
  const [listed] = await store.list();
  assert.deepEqual([listed.name, listed.createdAt, typeof listed.lastUsedAt], ['Team A', profile.createdAt, 'number']);

  const manifest = join(profile.folder, 'account.json');
  await writeFile(manifest, JSON.stringify({ name: 'Hand edited', createdAt: 'yesterday', lastUsedAt: -1, extra: 1 }));
  const { name, createdAt, lastUsedAt, extra } = (await store.list())[0];
  assert.deepEqual([name, createdAt, lastUsedAt, extra], ['Hand edited', undefined, undefined, undefined]);
  for (const text of ['{ not json', '{}', 'null', JSON.stringify({ name: 'two\nlines' })]) {
    await writeFile(manifest, text);
    assert.deepEqual(await store.list(), [], text);
  }
});

test('terminal launches clear inherited overrides and reject non-executable paths', async () => {
  const env = terminalProfileEnv({ provider: 'claude', configDir: 'config' });
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'ANTHROPIC_PROFILE', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    assert.equal(env[key], null);
  }
  assert.equal(await findTerminalExecutable('claude', tmpdir()), undefined);
  assert.equal(await findTerminalExecutable('claude', process.execPath), process.execPath);
  assert.equal(await findTerminalExecutable('claude', './claude'), undefined);
});

test('a terminal is no part of the Claude Code session that the daemon was started from', () => {
  const env = terminalProfileEnv({ provider: 'claude', configDir: 'config' });
  for (const name of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SSE_PORT']) assert.equal(env[name], null, name);
  assert.equal('CLAUDE_CODE_ENABLE_TELEMETRY' in env, false, 'what the person sets for every session stays');
});

test('terminal accounts with identical labels use provider-specific home directories and IDs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xdev-terminal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profiles = new TerminalProfiles(dir);
  const claude = await profiles.add('claude', 'Work');
  const codex = await profiles.add('codex', 'Work');
  const gemini = await profiles.add('gemini', 'Work');
  assert.deepEqual(await profiles.list(), [claude, codex, gemini]);
  assert.deepEqual(await profiles.list('codex'), [codex]);
  assert.equal(new Set([claude, codex, gemini].map(terminalProfileId)).size, 3);
  const codexEnv = terminalProfileEnv(codex);
  assert.equal(codexEnv.CODEX_HOME, codex.configDir);
  assert.equal(codexEnv.CODEX_ACCESS_TOKEN, null);
  assert.equal(codexEnv.OPENAI_API_KEY, null);
  const geminiEnv = terminalProfileEnv(gemini);
  assert.equal(geminiEnv.GEMINI_CLI_HOME, gemini.configDir);
  assert.equal(geminiEnv.GEMINI_FORCE_FILE_STORAGE, 'true');
  assert.equal(geminiEnv.GEMINI_API_KEY, null);
});

test('deleting an account only removes the selected profile directory and its data', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xdev-delete-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profiles = new TerminalProfiles(dir);
  const deleted = await profiles.add('claude', 'Work');
  const kept = await profiles.add('claude', 'Work');

  await writeFile(join(deleted.configDir, 'history.jsonl'), 'deleted profile');
  await writeFile(join(kept.configDir, 'history.jsonl'), 'kept profile');
  await assert.rejects(profiles.remove({ ...deleted, folder: dir }), /no longer available/);
  await profiles.remove(deleted);

  assert.deepEqual(await new TerminalProfiles(dir).list(), [kept]);
  await assert.rejects(readFile(join(deleted.configDir, 'history.jsonl')), { code: 'ENOENT' });
  assert.equal(await readFile(join(kept.configDir, 'history.jsonl'), 'utf8'), 'kept profile');

  // An account folder that is a link is not followed out of the data folder.
  const linked = await mkdtemp(join(tmpdir(), 'xdev-linked-'));
  t.after(() => rm(linked, { recursive: true, force: true }));
  await writeFile(join(linked, 'account.json'), '{"name":"Linked"}');
  const link = join(dirname(kept.folder), '00000000-0000-4000-8000-000000000000');
  if (await symlink(linked, link, 'junction').then(() => true, () => false)) {
    await profiles.remove({ provider: 'claude', folder: link }).then(() => assert.fail('a link is no account'), error => assert.match(error.message, /no longer available|outside its folder/));
    assert.equal(await readFile(join(linked, 'account.json'), 'utf8'), '{"name":"Linked"}');
  }
});

test('Claude login opens the account only after status confirms sign-in', {
  skip: process.platform === 'win32'
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xdev-login-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = join(dir, 'Claude Code');
  await writeFile(cli, [
    '#!/bin/sh',
    'case "$*" in',
    '  "auth login --claudeai") echo "Profile: $CLAUDE_CONFIG_DIR"; [ "$CASE" != login-fails ] || { echo "OAuth error detail" >&2; exit 1; } ;;',
    '  "auth status --text") [ "$CASE" != status-fails ] ;;',
    '  "") echo "Interactive Claude opened" ;;',
    '  *) exit 2 ;;',
    'esac',
    ''
  ].join('\n'), { mode: 0o700 });
  function launch(scenario) {
    const result = spawnSync('/bin/sh', ['-c', claudeLoginScript], {
      cwd: dir,
      env: { ...process.env, CASE: scenario, CLAUDE_CONFIG_DIR: dir, XDEV_AGENTS_CLI_PATH: cli },
      input: 'echo "Fallback shell is still open"\nexit\n',
      encoding: 'utf8',
      timeout: 5_000
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('Profile: ' + dir));
    return result;
  }
  const success = launch('success');
  assert.match(success.stdout, /Signed in.*\nInteractive Claude opened/);
  assert.doesNotMatch(success.stdout, /Fallback shell/);
  const failed = launch('login-fails');
  assert.match(failed.stderr, /OAuth error detail/);
  assert.match(failed.stdout, /sign-in exited with status 1/);
  assert.match(failed.stdout, /Fallback shell is still open/);
  const unconfirmed = launch('status-fails');
  assert.match(unconfirmed.stdout, /did not confirm sign-in/);
  assert.match(unconfirmed.stdout, /Fallback shell is still open/);
  assert.doesNotMatch(unconfirmed.stdout, /Interactive Claude opened/);
});
