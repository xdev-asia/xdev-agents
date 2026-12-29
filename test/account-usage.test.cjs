const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdir, mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const {
  canCaptureClaudeQuota, claudeQuotaFile, claudeQuotaStampFile, claudeQuotaTextFile, clearClaudeQuota, highestUse, readClaudeQuota
} = require('../dist/account-usage.js');
const { variables } = require('../dist/names.js');

test('Claude stores numeric limits only and hides windows past reset', async t => {
  const root = await mkdtemp(join(tmpdir(), 'xdev-quota-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reset = Math.floor(Date.now() / 1000) + 900;
  const input = {
    transcript_path: 'private',
    rate_limits: {
      five_hour: { used_percentage: 0, resets_at: reset, extra: 'private' },
      seven_day: { used_percentage: 87, resets_at: 1 },
      spend_limit: { used_percentage: 7, resets_at: 'private' }
    }
  };
  execFileSync(process.execPath, [join(__dirname, '..', 'media', 'claude-quota.cjs')], {
    env: { ...process.env, [variables.quotaFolder]: root }, input: JSON.stringify(input), timeout: 5000
  });
  assert.doesNotMatch(await readFile(join(root, claudeQuotaFile), 'utf8'), /private/);
  assert.deepEqual((await readClaudeQuota(root)).windows, [
    { label: '5h', used: 0, resetsAt: reset * 1000 },
    { label: 'Spend limit', used: 7, resetsAt: undefined }
  ]);

  const workspace = join(root, 'project');
  await mkdir(join(workspace, '.claude'), { recursive: true });
  assert.equal(await canCaptureClaudeQuota(root, workspace), true);
  await writeFile(join(workspace, '.claude', 'settings.local.json'), JSON.stringify({ statusLine: { type: 'command', command: 'custom' } }));
  assert.equal(await canCaptureClaudeQuota(root, workspace), false);
});

test('highestUse is the most used window that has not reset', () => {
  const now = 1_000_000;
  assert.equal(highestUse(undefined, now), undefined);
  assert.equal(highestUse({ windows: [] }, now), undefined);
  assert.equal(highestUse({ windows: [{ label: 'a', used: 10 }, { label: 'b', used: 40, resetsAt: now + 1 }, { label: 'c', used: 90, resetsAt: now - 1 }] }, now), 40);
});

test('a sign-in clears the quota snapshot, its text, and its stamp, and leaves other files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'xdev-clear-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const file of [claudeQuotaFile, claudeQuotaTextFile, claudeQuotaStampFile, 'settings.json']) await writeFile(join(root, file), '1\n');
  await clearClaudeQuota(root);
  assert.deepEqual(await readdir(root), ['settings.json']);
  await clearClaudeQuota(root);
  await clearClaudeQuota(join(root, 'missing'));
});
