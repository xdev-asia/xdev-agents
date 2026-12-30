// The daemon's projects and trust API:
// the folders in <data>/projects.json, kept as the user gave them, and the trust of their folders in
// <data>/trust.json, the file `isTrusted` reads. Every route needs the session.
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } = require('node:fs');
const { request } = require('node:http');
const { tmpdir } = require('node:os');
const { join, sep } = require('node:path');
const { test, describe } = require('node:test');

const { startDaemon } = require('../dist/daemon/main.js');
const { proof, token } = require('../dist/daemon/auth.js');
const { isTrusted } = require('../dist/daemon/accounts.js');
const { DaemonProjects } = require('../dist/daemon/projects.js');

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

function shell(port, secret) {
  const headers = { Origin: `http://127.0.0.1:${port}`, Authorization: `Bearer ${secret}` };
  const post = (path, body) => call(port, path, { method: 'POST', headers, body });
  return {
    list: () => call(port, '/api/projects', { headers }),
    add: path => post('/api/projects/add', { path }),
    remove: path => post('/api/projects/remove', { path }),
    trust: (path, trusted) => post('/api/projects/trust', { path, trusted }),
    commands: body => post('/api/projects/commands', body),
  };
}

const folder = () => mkdtempSync(join(tmpdir(), 'xdev-daemon-projects-'));
const remove = path => { try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left in the temporary folder */ } };

/** A daemon without a pty host (the projects need none), a data folder, and a work folder. */
async function start() {
  const data = folder(), work = folder();
  const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
  const page = shell(daemon.port, (await signIn(daemon.port, readFileSync(join(data, 'daemon.key')))).secret);
  return { data, work, daemon, page, async stop() { await daemon.stop(); remove(data); remove(work); } };
}

const trustedFolders = data => JSON.parse(readFileSync(join(data, 'trust.json'), 'utf8')).folders;

describe('the projects API', () => {
  test('every projects route needs the session secret, and nothing is written without it', { timeout: 60_000 }, async () => {
    const data = folder(), work = folder();
    const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    try {
      const origin = `http://127.0.0.1:${daemon.port}`;
      for (const [method, path] of [['GET', '/api/projects'], ['POST', '/api/projects/add'], ['POST', '/api/projects/remove'], ['POST', '/api/projects/trust'], ['POST', '/api/projects/commands']]) {
        const body = method === 'POST' ? { path: work, trusted: true } : undefined;
        assert.equal((await call(daemon.port, path, { method, headers: { Origin: origin }, body })).status, 401, `${method} ${path}`);
        assert.equal((await call(daemon.port, path, { method, headers: { Origin: origin, Authorization: `Bearer ${token()}` }, body })).status, 401, `${method} ${path} with a wrong secret`);
      }
      assert.equal(existsSync(join(data, 'projects.json')), false);
      assert.equal(existsSync(join(data, 'trust.json')), false);
    } finally { await daemon.stop(); remove(data); remove(work); }
  });

  test('add keeps the path as given, names it by its base name, and lists it; remove takes it out; a second add of one path is one project', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      assert.deepEqual((await t.page.list()).json, { projects: [], warnings: [] });
      const app = join(t.work, 'app');
      mkdirSync(app);
      // `..` is kept: the path is not made canonical.
      const given = `${t.work}${sep}other${sep}..${sep}app`;
      mkdirSync(join(t.work, 'other'));
      const added = await t.page.add(given);
      assert.equal(added.status, 200, added.text);
      assert.deepEqual(added.json.project, { path: given, name: 'app', trusted: false, missing: false });
      assert.deepEqual(added.json.warnings, []);

      const second = join(t.work, 'other');
      assert.equal((await t.page.add(second)).json.project.name, 'other');

      const again = await t.page.add(given);
      assert.equal(again.status, 200);
      const listed = (await t.page.list()).json;
      assert.deepEqual(listed.projects.map(project => project.path), [given, second], 'in the order they were added, each once');
      assert.deepEqual(JSON.parse(readFileSync(join(t.data, 'projects.json'), 'utf8')), { projects: [{ path: given }, { path: second }] });
      if (process.platform !== 'win32') assert.equal(statSync(join(t.data, 'projects.json')).mode & 0o777, 0o600, 'a private file');

      const gone = await t.page.remove(given);
      assert.equal(gone.status, 200, gone.text);
      assert.deepEqual((await t.page.list()).json.projects.map(project => project.path), [second]);
      assert.equal((await t.page.remove(given)).status, 404, 'removed already');
      assert.equal(existsSync(app), true, 'the folder itself is untouched');
    } finally { await t.stop(); }
  });

  test('the longest commands that are allowed fit, in whatever way JSON writes them', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      await t.page.add(t.work);
      const list = Array(20).fill('"\u00e9'.repeat(500)), body = { path: t.work, setup: list, checks: list };
      assert.equal((await t.page.commands(body)).status, 403, 'not without trust');
      await t.page.trust(t.work, true);
      const answer = await t.page.commands(body);
      assert.equal(answer.status, 200, answer.text.slice(0, 200));
      assert.deepEqual((await t.page.list()).json.projects[0].commands, { setup: list, checks: list });
      assert.equal((await t.page.commands({ ...body, setup: [5] })).status, 400);
    } finally { await t.stop(); }
  });

  test('a relative path, a missing path, a file, a path that is not text, and a project over the limit are refused', { timeout: 90_000 }, async () => {
    const t = await start();
    try {
      const file = join(t.work, 'notes.txt');
      writeFileSync(file, 'x');
      for (const path of ['relative', '.', '..', join('a', 'b'), join(t.work, 'missing'), file, 5, null, '', `${t.work}${sep}${'x'.repeat(4000)}`]) {
        const refused = await t.page.add(path);
        assert.equal(refused.status, 400, `${String(path).slice(0, 60)}: ${refused.text}`);
      }
      assert.equal((await t.page.add(`${t.work}${sep}${'x'.repeat(5000)}`)).status, 413, 'the body limit of 4096 bytes');
      assert.equal((await t.page.remove('relative')).status, 400);
      assert.equal((await t.page.remove(join(t.work, 'never-added'))).status, 404);
      assert.deepEqual((await t.page.list()).json.projects, [], 'nothing was kept');
      assert.equal(existsSync(join(t.data, 'trust.json')), false);
    } finally { await t.stop(); }
  });

  test('two projects with the same real path are listed with a warning; each keeps its own path', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      const real = join(t.work, 'real'), link = join(t.work, 'link');
      mkdirSync(real);
      try { symlinkSync(real, link, 'junction'); } catch (error) { return; /* no links on this computer */ }
      const lone = join(t.work, 'lone');
      mkdirSync(lone);
      assert.deepEqual((await t.page.add(real)).json.warnings, []);
      await t.page.add(lone);
      const added = await t.page.add(link);
      assert.equal(added.json.warnings.length, 1, added.text);
      assert.deepEqual(added.json.warnings[0].paths, [real, link]);
      assert.equal(added.json.warnings[0].code, 'same-real-path');
      const listed = (await t.page.list()).json;
      assert.deepEqual(listed.warnings, added.json.warnings);
      assert.deepEqual(listed.projects.map(project => project.path), [real, lone, link], 'the link is not replaced by its target');
      await t.page.remove(link);
      assert.deepEqual((await t.page.list()).json.warnings, [], 'the warning goes with the second path');
    } finally { await t.stop(); }
  });

  test('a project whose folder was deleted is listed as missing and untrusted, and cannot be trusted', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      const app = join(t.work, 'app');
      mkdirSync(app);
      await t.page.add(app);
      assert.equal((await t.page.trust(app, true)).json.project.trusted, true);
      rmSync(app, { recursive: true });
      const [project] = (await t.page.list()).json.projects;
      assert.equal(project.missing, true);
      assert.equal(project.trusted, false);
      assert.equal((await t.page.trust(app, true)).status, 400);
      const untrusted = await t.page.trust(app, false);
      assert.equal(untrusted.status, 200, 'a missing project can be untrusted, so its entry does not stay behind');
      assert.deepEqual(trustedFolders(t.data), []);
      assert.equal((await t.page.remove(app)).status, 200, 'a missing project can still be removed');
    } finally { await t.stop(); }
  });

  test('a path that does not answer in time is 400, not a hung request', { timeout: 30_000 }, async () => {
    const data = folder();
    try {
      const projects = new DaemonProjects({ dataFolder: data, statMs: 50, stat: () => new Promise(() => {}) });
      const started = Date.now();
      await assert.rejects(projects.add({ path: data }), error => error.status === 400);
      assert.ok(Date.now() - started < 5_000);
    } finally { remove(data); }
  });
});

describe('trust', () => {
  test('trusting a folder project adds its path to trust.json, as isTrusted reads it; untrusting takes it out and keeps the other folders and keys', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      const app = join(t.work, 'app'), keep = join(t.work, 'keep');
      mkdirSync(app);
      mkdirSync(keep);
      writeFileSync(join(t.data, 'trust.json'), JSON.stringify({ folders: [keep], note: 'mine' }));
      await t.page.add(app);
      assert.equal(isTrusted(t.data, app), false);

      const trusted = await t.page.trust(app, true);
      assert.equal(trusted.status, 200, trusted.text);
      assert.equal(trusted.json.project.trusted, true);
      assert.deepEqual(trustedFolders(t.data), [keep, app]);
      assert.equal(isTrusted(t.data, app), true);
      assert.equal(isTrusted(t.data, join(app, 'src')), true, 'a folder inside a trusted one');
      assert.equal(JSON.parse(readFileSync(join(t.data, 'trust.json'), 'utf8')).note, 'mine', 'other keys stay');
      assert.equal((await t.page.list()).json.projects[0].trusted, true);
      if (process.platform !== 'win32') assert.equal(statSync(join(t.data, 'trust.json')).mode & 0o777, 0o600, 'a private file');

      await t.page.trust(app, true);
      assert.deepEqual(trustedFolders(t.data), [keep, app], 'trusting twice adds it once');

      const untrusted = await t.page.trust(app, false);
      assert.equal(untrusted.status, 200, untrusted.text);
      assert.equal(untrusted.json.project.trusted, false);
      assert.deepEqual(trustedFolders(t.data), [keep]);
      assert.equal(isTrusted(t.data, app), false);
    } finally { await t.stop(); }
  });

  test('a path is trusted as given; a case difference on Windows and a `..` in it still find the entry again', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      const app = join(t.work, 'app');
      mkdirSync(app);
      mkdirSync(join(t.work, 'x'));
      const given = `${t.work}${sep}x${sep}..${sep}app`;
      await t.page.add(given);
      await t.page.trust(given, true);
      assert.deepEqual(trustedFolders(t.data), [given], 'written as the project was added');
      assert.equal(isTrusted(t.data, app), true, 'isTrusted compares the resolved paths');
      const asked = process.platform === 'win32' ? given.toUpperCase() : given;
      assert.equal((await t.page.trust(asked, false)).status, 200);
      assert.deepEqual(trustedFolders(t.data), []);
    } finally { await t.stop(); }
  });

  test('a folder trusted through its parent stays trusted when the project is untrusted; the answer says so', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      const parent = join(t.work, 'parent'), child = join(parent, 'child');
      mkdirSync(child, { recursive: true });
      await t.page.add(parent);
      await t.page.add(child);
      await t.page.trust(parent, true);
      await t.page.trust(child, true);
      const untrusted = await t.page.trust(child, false);
      assert.deepEqual(trustedFolders(t.data), [parent]);
      assert.equal(untrusted.json.project.trusted, true, 'the parent still covers it');
    } finally { await t.stop(); }
  });

  test('trust needs a boolean and a listed project; a bad trust.json or projects.json is 409 and is not overwritten', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      const app = join(t.work, 'app');
      mkdirSync(app);
      await t.page.add(app);
      for (const trusted of ['yes', 1, null, undefined]) assert.equal((await t.page.trust(app, trusted)).status, 400, String(trusted));
      assert.equal((await t.page.trust(join(t.work, 'unlisted'), true)).status, 404);
      assert.equal((await t.page.trust('relative', true)).status, 400);
      assert.equal(existsSync(join(t.data, 'trust.json')), false, 'nothing was written');

      writeFileSync(join(t.data, 'trust.json'), '{ not json');
      assert.equal((await t.page.trust(app, true)).status, 409);
      assert.equal(readFileSync(join(t.data, 'trust.json'), 'utf8'), '{ not json');

      writeFileSync(join(t.data, 'projects.json'), '[ not json');
      assert.deepEqual((await t.page.list()).json.projects, [], 'a bad file lists none');
      assert.equal((await t.page.add(app)).status, 409);
      assert.equal(readFileSync(join(t.data, 'projects.json'), 'utf8'), '[ not json');
    } finally { await t.stop(); }
  });
});

describe('trust.json and the changes of a project', () => {
  test('remove drops the trust entry of the project, also of a missing folder; a parent trusted elsewhere stays', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      const gone = join(t.work, 'gone'), one = join(t.work, 'one'), keep = join(t.work, 'keep');
      for (const path of [gone, one, keep]) mkdirSync(path);
      await t.page.add(gone);
      await t.page.add(one);
      writeFileSync(join(t.data, 'trust.json'), JSON.stringify({ folders: [keep, gone, one], note: 'mine' }));

      rmSync(gone, { recursive: true });
      assert.equal((await t.page.remove(gone)).status, 200);
      assert.deepEqual(trustedFolders(t.data), [keep, one], 'the missing folder is gone from trust.json');
      assert.equal((await t.page.remove(one)).status, 200);
      assert.deepEqual(trustedFolders(t.data), [keep], 'a folder that is no project stays');
      assert.equal(JSON.parse(readFileSync(join(t.data, 'trust.json'), 'utf8')).note, 'mine');

      // A parent trusted for another project still covers the removed child.
      const parent = join(t.work, 'parent'), child = join(parent, 'child');
      mkdirSync(child, { recursive: true });
      await t.page.add(parent);
      await t.page.add(child);
      await t.page.trust(parent, true);
      assert.equal((await t.page.remove(child)).status, 200);
      assert.deepEqual(trustedFolders(t.data), [keep, parent]);
      assert.equal(isTrusted(t.data, child), true);
    } finally { await t.stop(); }
  });

  test('add, and the remove of an untrusted project, leave trust.json as it was', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      const app = join(t.work, 'app'), other = join(t.work, 'other');
      mkdirSync(app);
      mkdirSync(other);
      const text = JSON.stringify({ folders: [other], note: 'x' }, null, 4);
      writeFileSync(join(t.data, 'trust.json'), text);
      await t.page.add(app);
      assert.equal(readFileSync(join(t.data, 'trust.json'), 'utf8'), text);
      await t.page.remove(app);
      assert.equal(readFileSync(join(t.data, 'trust.json'), 'utf8'), text);
      await t.page.add(app);
      await t.page.list();
      assert.equal(readFileSync(join(t.data, 'trust.json'), 'utf8'), text);
    } finally { await t.stop(); }
  });
});
