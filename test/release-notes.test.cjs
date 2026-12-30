// scripts/release-notes.cjs: what the CI writes under a release, and what stops one with a wrong tag.
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { releaseNotes } = require('../scripts/release-notes.cjs');

const changelog = '# Changelog\n\n## Unreleased\n\n- Later.\n\n## 1.2.0\n\n- One.\n\n### Repairs\n\n- Two.\n\n## 1.2.0-beta.1\n\n- Early.\n\n## 1.1.0\n';

test('the notes are the part of the version, and nothing of its neighbours', () => {
  assert.equal(releaseNotes({ tag: 'v1.2.0', version: '1.2.0', changelog }), '- One.\n\n### Repairs\n\n- Two.');
  assert.equal(releaseNotes({ tag: 'v1.2.0-beta.1', version: '1.2.0-beta.1', changelog: changelog.replace(/\n/g, '\r\n') }), '- Early.');
});

test('a tag of another version, and a version without a text, are refused', () => {
  assert.throws(() => releaseNotes({ tag: 'v1.3.0', version: '1.2.0', changelog }), /v1\.3\.0.*1\.2\.0/);
  assert.throws(() => releaseNotes({ tag: '1.2.0', version: '1.2.0', changelog }), /v1\.2\.0/);
  assert.throws(() => releaseNotes({ tag: 'v1.1.0', version: '1.1.0', changelog }), /CHANGELOG\.md has nothing under "## 1\.1\.0"/);
  assert.throws(() => releaseNotes({ tag: 'v1.0.0', version: '1.0.0', changelog }), /CHANGELOG\.md has nothing/);
});

test('the command reads the files of the repository and ends with an error for a wrong tag', t => {
  const script = join(__dirname, '..', 'scripts', 'release-notes.cjs'), folder = mkdtempSync(join(tmpdir(), 'xdev-notes-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, 'package.json'), '{"version":"1.2.0"}');
  writeFileSync(join(folder, 'CHANGELOG.md'), changelog);
  assert.match(execFileSync(process.execPath, [script, 'v1.2.0'], { cwd: folder, encoding: 'utf8' }), /^- One\./);
  const wrong = spawnSync(process.execPath, [script, 'v9.9.9'], { cwd: folder, encoding: 'utf8' });
  assert.deepEqual([wrong.status, wrong.stdout, /v9\.9\.9/.test(wrong.stderr)], [1, '', true]);
});
