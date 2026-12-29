const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = fs;
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { loadOrCreateKey, Sessions } = require('../dist/daemon/auth.js');
const { writePrivateFile, currentUserSid } = require('../dist/daemon/private-file.js');

// daemon.key and sessions.json, which only this user can read, get an explicit user-only ACL on Windows (icacls) and mode 0600
// elsewhere. Processes of the same user are out of scope.

const system32 = program => join(process.env.SystemRoot || 'C:\\Windows', 'System32', program);

/** The access entries of a file as icacls prints them, by SID so names in another language do not matter. */
function aclEntries(path) {
  const text = execFileSync(system32('icacls.exe'), [path, '/q'], { encoding: 'utf8' });
  return text.replace(path, '').split(/\r?\n/).map(l => l.trim()).filter(l => /:\(/.test(l));
}

function userName() {
  return execFileSync(system32('whoami.exe'), { encoding: 'utf8' }).trim().toLowerCase();
}

function assertPrivate(path) {
  if (process.platform === 'win32') {
    const entries = aclEntries(path);
    assert.equal(entries.length, 1, `${path} should have one entry, has: ${entries.join(' | ')}`);
    assert.doesNotMatch(entries[0], /\(I\)/, 'no inherited entry');
    const [who, rights] = [entries[0].slice(0, entries[0].indexOf(':(')), entries[0].slice(entries[0].indexOf(':('))];
    assert.ok(who.toLowerCase() === userName() || who === currentUserSid(), `${who} is not this user`);
    assert.equal(rights, ':(F)');
  } else {
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
}

function withFolder(fn) {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-daemon-files-'));
  return Promise.resolve(fn(folder)).finally(() => rmSync(folder, { recursive: true, force: true }));
}

test('daemon.key is 32 bytes only this user can read, and the same key on the next start', () => withFolder(folder => {
  const key = loadOrCreateKey(folder);
  assert.equal(key.length, 32);
  assertPrivate(join(folder, 'daemon.key'));
  assert.deepEqual(loadOrCreateKey(folder), key);
}));

test('a daemon.key written with wider rights is narrowed when the daemon reads it', () => withFolder(folder => {
  const path = join(folder, 'daemon.key');
  writeFileSync(path, Buffer.alloc(32, 7), { mode: 0o644 });
  loadOrCreateKey(folder);
  assertPrivate(path);
}));

test('a daemon.key with an extra explicit entry (Users may read) loses it when the daemon reads it', { skip: process.platform !== 'win32' && 'Windows ACLs only' }, () => withFolder(folder => {
  const path = join(folder, 'daemon.key');
  writeFileSync(path, Buffer.alloc(32, 7));
  execFileSync(system32('icacls.exe'), [path, '/inheritance:r', '/grant:r', `*${currentUserSid()}:F`, '/grant', '*S-1-5-32-545:R'], { stdio: 'pipe' });
  // An elevated creator (the CI runner) also leaves explicit SYSTEM and Administrators entries, so only the Users grant is asserted.
  assert.match(dacl(path), /\(A;[^)]*;BU\)/, 'the test file has the extra entry for Users');
  loadOrCreateKey(folder);
  assertPrivate(path);
  assert.deepEqual(readdirSync(folder), ['daemon.key'], 'no temporary file is left');
}));

/** The DACL of a file as SDDL, from `icacls /save`: entries by SID or SDDL alias, never by a localized name. */
function dacl(path) {
  const saved = mkdtempSync(join(tmpdir(), 'xdev-acl-'));
  try {
    execFileSync(system32('icacls.exe'), [path, '/save', join(saved, 'acl')], { stdio: 'pipe' });
    const lines = readFileSync(join(saved, 'acl')).toString('utf16le').replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
    return lines[1];
  } finally { rmSync(saved, { recursive: true, force: true }); }
}

test('explicit grants for SYSTEM and Administrators (as an elevated creator leaves them) are removed; only the user\'s entry stays', { skip: process.platform !== 'win32' && 'Windows ACLs only' }, () => withFolder(folder => {
  const { restrictAclToUser } = require('../dist/daemon/private-file.js');
  const path = join(folder, 'elevated.json');
  writeFileSync(path, '{}');
  execFileSync(system32('icacls.exe'), [path, '/grant', '*S-1-5-18:F', '/grant', '*S-1-5-32-544:F'], { stdio: 'pipe' });
  assert.match(dacl(path), /\(A;[^)]*;SY\)/, 'the test file has an explicit grant for SYSTEM');
  assert.match(dacl(path), /\(A;[^)]*;BA\)/, 'and one for Administrators');
  restrictAclToUser(path);
  const aces = dacl(path).match(/\([^)]*\)/g);
  // SDDL writes the built-in Administrator account (RID 500, the CI runner's user) as LA instead of its SID.
  const me = /-500$/.test(currentUserSid()) ? 'LA' : currentUserSid();
  assert.deepEqual(aces, [`(A;;FA;;;${me})`], dacl(path));
  assert.match(dacl(path), /^D:P/, 'inheritance is off');
  assertPrivate(path);
  assert.deepEqual(readdirSync(folder), ['elevated.json'], 'no helper file is left');
}));

test('sessions.json is only this user\'s', () => withFolder(folder => {
  new Sessions(join(folder, 'sessions.json')).create();
  assertPrivate(join(folder, 'sessions.json'));
}));

test('writing a private file replaces the old one and leaves no temporary file', () => withFolder(folder => {
  const path = join(folder, 'private.json');
  writeFileSync(path, 'old', { mode: 0o644 });
  writePrivateFile(path, 'new');
  assert.equal(readFileSync(path, 'utf8'), 'new');
  assertPrivate(path);
  // A disk that is nearly full takes a part of each write and says so in its answer only.
  const { writeSync } = fs;
  fs.writeSync = (fd, buffer, offset = 0, length = buffer.length - offset, ...more) => writeSync(fd, buffer, offset, Math.min(length, 1_000), ...more);
  try {
    writePrivateFile(path, 'x'.repeat(10_000));
  } finally {
    fs.writeSync = writeSync;
  }
  assert.equal(readFileSync(path, 'utf8').length, 10_000);
  assert.deepEqual(readdirSync(folder), ['private.json']);
}));
