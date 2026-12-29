// The settings API: what the Settings page lists and changes. Every route needs the session.
const assert = require('node:assert/strict');
const { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { request } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe } = require('node:test');
const { startDaemon } = require('../dist/daemon/main.js');
const { proof, token } = require('../dist/daemon/auth.js');
const { settingSchemas } = require('../dist/daemon/settings.js');

function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      host: '127.0.0.1', port, path, method,
      headers: { Host: `127.0.0.1:${port}`, ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }), ...headers },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json; try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: response.statusCode, headers: response.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function signIn(port, key) {
  const client = token();
  const hello = await call(port, '/local/hello', { method: 'POST', body: { challenge: client } });
  const code = await call(port, '/local/code', { method: 'POST', body: { challenge: hello.json.challenge, proof: proof(key, 'client', port, hello.json.challenge, client) } });
  const trade = await call(port, '/api/session', { method: 'POST', headers: { Origin: `http://127.0.0.1:${port}` }, body: { code: code.json.code } });
  assert.equal(trade.status, 200);
  return trade.json;
}

const folder = () => mkdtempSync(join(tmpdir(), 'xdev-daemon-settings-api-'));
const remove = path => { try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left in the temporary folder */ } };

const program = 'claudeExecutable', perAccount = 'quota.terminalsPerAccount', port = 'terminalPort';

async function start(t) {
  const data = folder();
  const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
  t.after(async () => { await daemon.stop(); remove(data); });
  const secret = (await signIn(daemon.port, readFileSync(join(data, 'daemon.key')))).secret;
  const headers = { Origin: `http://127.0.0.1:${daemon.port}`, Authorization: `Bearer ${secret}` };
  return {
    data, daemon, file: join(data, 'settings.json'),
    list: () => call(daemon.port, '/api/settings', { headers }),
    set: body => call(daemon.port, '/api/settings/set', { method: 'POST', headers, body })
  };
}

const byKey = (answer, key) => answer.json.settings.find(setting => setting.key === key);

describe('the settings API', { timeout: 60_000 }, () => {
  test('needs the session secret', async t => {
    const { daemon, file } = await start(t);
    const origin = `http://127.0.0.1:${daemon.port}`;
    for (const [method, path] of [['GET', '/api/settings'], ['POST', '/api/settings/set']]) {
      const body = method === 'POST' ? { key: port, value: 1 } : undefined;
      assert.equal((await call(daemon.port, path, { method, headers: { Origin: origin }, body })).status, 401, `${method} ${path}`);
      assert.equal((await call(daemon.port, path, { method, headers: { Origin: origin, Authorization: `Bearer ${token()}` }, body })).status, 401, `${method} ${path} with a wrong secret`);
    }
    assert.equal(existsSync(file), false);
  });

  test('lists every setting with its type, range, default and description, and the value of the person when there is one', async t => {
    const { list, file } = await start(t);
    const listed = await list();
    assert.equal(listed.status, 200, listed.text);
    assert.deepEqual(listed.json.settings.map(setting => setting.key), [...settingSchemas.keys()]);
    for (const setting of listed.json.settings) assert.equal('value' in setting, false, `${setting.key} has no value yet`);
    const { description, ...quota } = byKey(listed, perAccount);
    assert.deepEqual(quota, { key: perAccount, type: 'integer', minimum: -1, default: 2, locked: false });
    assert.match(description, /How many Claude Code terminals/);
    assert.equal(byKey(listed, program).locked, true);
    assert.deepEqual([byKey(listed, port).minimum, byKey(listed, port).maximum, 'default' in byKey(listed, port)], [0, 65_535, false]);

    writeFileSync(file, `{ // mine\n  "${program}": "/user/claude", "other": 1 }`);
    assert.equal(byKey(await list(), program).value, '/user/claude');
  });

  test('a change is written with the comments kept, and gives the setting back; null puts the default back', async t => {
    const { set, list, file } = await start(t);
    writeFileSync(file, `{\n  // keep me\n  "${perAccount}": 1 // and me\n}\n`);
    const changed = await set({ key: program, value: '/usr/bin/claude' });
    assert.equal(changed.status, 200, changed.text);
    assert.deepEqual([changed.json.setting.key, changed.json.setting.value, changed.json.setting.locked], [program, '/usr/bin/claude', true]);
    assert.match(readFileSync(file, 'utf8'), /\/\/ keep me[^]*\/\/ and me/);
    assert.equal(byKey(await list(), program).value, '/usr/bin/claude');
    const reset = await set({ key: program, value: null });
    assert.equal(reset.status, 200, reset.text);
    assert.equal('value' in reset.json.setting, false);
    assert.doesNotMatch(readFileSync(file, 'utf8'), /claudeExecutable/);
  });

  test('a value that does not fit, an unknown key or a bad request is 400, a body that is too big 413, a bad file 409; nothing is written', async t => {
    const { set, file } = await start(t);
    for (const body of [
      { key: perAccount, value: 'many' }, { key: perAccount, value: 1.5 }, { key: perAccount, value: -2 }, { key: port, value: 65_536 }, { key: program, value: 7 },
      { key: program, value: 'x'.repeat(4097) }, { key: 'noSuchSetting', value: 1 }, { key: '__proto__', value: 1 }, { key: 5, value: 1 }, { value: 1 }, { key: port }
    ]) {
      const refused = await set(body);
      assert.equal(refused.status, 400, `${JSON.stringify(body).slice(0, 80)}: ${refused.text.slice(0, 120)}`);
    }
    assert.equal((await set({ key: program, value: 'x'.repeat(70_000) })).status, 413);
    assert.equal(existsSync(file), false);
    writeFileSync(file, '{ not json');
    assert.equal((await set({ key: port, value: 1 })).status, 409);
    assert.equal(readFileSync(file, 'utf8'), '{ not json');
  });

  test('a write keeps the mode of the file, and leaves projects.json and trust.json as they were', { skip: process.platform === 'win32' && 'modes are POSIX only' }, async t => {
    const { set, file, data, daemon } = await start(t);
    await daemon.projects.add({ path: data });
    await daemon.projects.trust({ path: data, trusted: true });
    const others = () => ['projects.json', 'trust.json'].map(name => readFileSync(join(data, name), 'utf8'));
    const before = others();
    writeFileSync(file, '{}\n');
    chmodSync(file, 0o640);
    assert.equal((await set({ key: port, value: 0 })).status, 200);
    assert.equal(statSync(file).mode & 0o777, 0o640);
    assert.deepEqual(others(), before);
  });
});
