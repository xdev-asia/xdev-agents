// The daemon's settings: settings.json of the data folder, read and written as JSON with comments. Nothing of a project is read.
const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe } = require('node:test');
const { DaemonSettings, settingSchemas } = require('../dist/daemon/settings.js');

const program = 'claudeExecutable', perAccount = 'quota.terminalsPerAccount', port = 'terminalPort';

/** Settings over a data folder of their own, with `text` as settings.json. */
function setup(t, text) {
  const data = mkdtempSync(join(tmpdir(), 'xdev-daemon-settings-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const file = join(data, 'settings.json');
  if (text !== undefined) writeFileSync(file, text);
  return { settings: new DaemonSettings({ dataFolder: data }), file, read: () => readFileSync(file, 'utf8') };
}

describe('settings', () => {
  test('the settings are the programs of the CLIs, the quota terminals, the port and the limit of terminals; only a program is locked', () => {
    assert.deepEqual([...settingSchemas.keys()], [program, 'codexExecutable', 'geminiExecutable', perAccount, port, 'terminals.limit']);
    assert.deepEqual([...settingSchemas].filter(([, schema]) => schema.locked).map(([key]) => key), [program, 'codexExecutable', 'geminiExecutable']);
    for (const [key, schema] of settingSchemas) assert.ok(schema.description.length > 20, key);
  });

  test('a value of the person wins over the default; a file with comments and a trailing comma is read', t => {
    const { settings } = setup(t, `{\n  // mine\n  "${program}": "/user/claude",\n  "${port}": 9000,\n}\n`);
    assert.equal(settings.get(program), '/user/claude');
    assert.equal(settings.get(port), 9000);
    assert.equal(settings.get(perAccount), 2, 'the default');
    assert.equal(settings.get('noSuchSetting'), undefined);
  });

  test('a file that is missing, or is not an object, gives the defaults and not an error', t => {
    for (const text of [undefined, '', '{ not json', '[1, 2]', 'null']) {
      const { settings } = setup(t, text);
      assert.equal(settings.get(program), '', String(text));
      assert.equal(settings.get(port), undefined, String(text));
    }
  });

  test('a write keeps the comments and the other keys; null and undefined take the value out again', t => {
    const { settings, read } = setup(t, `{\n  // keep this comment\n  "unknown.key": 14,\n  "${perAccount}": 1, // and this one\n}\n`);
    settings.set(perAccount, 3);
    settings.set(program, '/usr/bin/claude');
    assert.match(read(), /\/\/ keep this comment/);
    assert.match(read(), /\/\/ and this one/);
    assert.match(read(), /"unknown\.key": 14/);
    assert.deepEqual([settings.get(perAccount), settings.get(program)], [3, '/usr/bin/claude']);
    settings.set(perAccount, undefined);
    settings.set(program, null);
    assert.deepEqual([settings.get(perAccount), settings.get(program)], [2, '']);
    assert.match(read(), /\/\/ keep this comment/);
    assert.doesNotMatch(read(), /claudeExecutable|terminalsPerAccount/);
  });

  test('a write makes the file when there is none, and refuses what does not fit without writing', t => {
    const { settings, file, read } = setup(t);
    for (const [key, value] of [
      ['noSuchSetting', 1], ['__proto__', 1], ['', 1], [program, 7], [program, 'x'.repeat(4097)], [perAccount, -2], [perAccount, 1.5], [perAccount, '2'],
      ['terminals.limit', 0], ['terminals.limit', 1_001], [port, 65_536], [port, -1], [port, true], [port, NaN]
    ]) assert.throws(() => settings.set(key, value), error => error.status === 400, `${key} ${String(value).slice(0, 20)}`);
    assert.equal(existsSync(file), false);
    for (const value of [0, 1, 65_535]) {
      settings.set(port, value);
      assert.equal(settings.terminalPort(), value);
    }
    assert.equal(read(), `{\n  "${port}": 65535\n}\n`);
  });

  test('a file that is not JSON is not overwritten', t => {
    const { settings, read } = setup(t, '{ not json');
    assert.throws(() => settings.set(port, 1), error => error.status === 409);
    assert.equal(read(), '{ not json');
  });
});
