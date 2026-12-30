const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { claudeConversationFile, sessionArguments, hasClaudeConversation } = require('../dist/terminal-restore.js');

const session = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

test('a session starts under its id and is resumed once it has a conversation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xdev-restore-'));
  try {
    const claude = { provider: 'claude', name: 'A', configDir: join(root, 'claude') };
    assert.deepEqual(await sessionArguments(claude, session, false), ['--session-id', session]);
    assert.deepEqual(await sessionArguments(claude, session, true), ['--session-id', session]);
    await mkdir(join(claude.configDir, 'projects', 'E--work'), { recursive: true });
    await writeFile(join(claude.configDir, 'projects', 'E--work', `${session}.jsonl`), '{}\n');
    assert.equal(await claudeConversationFile(claude.configDir, session), join(claude.configDir, 'projects', 'E--work', `${session}.jsonl`));
    assert.equal(await hasClaudeConversation(claude.configDir, session), true);
    assert.equal(await hasClaudeConversation(claude.configDir, '../../x'), false);
    assert.deepEqual(await sessionArguments(claude, session, true), ['--resume', session]);
    assert.deepEqual(await sessionArguments(claude, session, false), ['--session-id', session]);

    const codex = { provider: 'codex', name: 'B', configDir: join(root, 'codex') };
    assert.deepEqual(await sessionArguments(codex, undefined, true), []);
    await mkdir(join(codex.configDir, 'sessions', '2026'), { recursive: true });
    assert.deepEqual(await sessionArguments(codex, undefined, false), []);
    assert.deepEqual(await sessionArguments(codex, undefined, true), ['resume', '--last']);
    assert.deepEqual(await sessionArguments(codex, undefined, true, false), []);
    assert.deepEqual(await sessionArguments(claude, undefined, true), []);
    assert.deepEqual(await sessionArguments({ provider: 'gemini', name: 'C', configDir: root }, undefined, true), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
