const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { request } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomBytes, createHash, createHmac } = require('node:crypto');
const { test, describe, before, after } = require('node:test');
const { WebSocket } = require('ws');
const { createDaemonServer, shellCsp } = require('../dist/daemon/http.js');
const { Sessions, proof, token } = require('../dist/daemon/auth.js');


function start(options = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-daemon-http-'));
  const clock = { now: options.now ?? Date.now };
  const lines = [];
  const context = {
    port: 0, key: randomBytes(32), version: '9.9.9', mediaFolder: join(__dirname, '..', 'media'),
    sessions: new Sessions(join(folder, 'sessions.json'), { now: () => clock.now(), log: line => lines.push(line) }),
    log: line => lines.push(line), stop: () => { context.stopped = true; }, now: () => clock.now(),
    ...(options.sweepMs ? { sessionSweepMs: options.sweepMs } : {}),
  };
  const daemon = createDaemonServer(context);
  return {
    context, daemon, lines, clock, folder,
    async listen() { this.port = await daemon.listen(0); this.origin = `http://127.0.0.1:${this.port}`; return this; },
    async close() { await daemon.close(); rmSync(folder, { recursive: true, force: true }); },
  };
}

function call(port, path, { method = 'GET', headers = {}, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = request({
      host: '127.0.0.1', port, path, method,
      headers: { Host: host ?? `127.0.0.1:${port}`, ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }), ...headers },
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

/** Runs the `xdev-agents` side of /local/hello and returns a one-time code. */
async function codeFrom(server) {
  const client = token();
  const hello = await call(server.port, '/local/hello', { method: 'POST', body: { challenge: client } });
  assert.equal(hello.status, 200);
  assert.equal(hello.json.proof, proof(server.context.key, 'daemon', server.port, client, hello.json.challenge));
  const answer = await call(server.port, '/local/code', { method: 'POST', body: { challenge: hello.json.challenge, proof: proof(server.context.key, 'client', server.port, hello.json.challenge, client) } });
  assert.equal(answer.status, 200);
  return answer.json.code;
}

async function signIn(server) {
  const code = await codeFrom(server);
  const trade = await call(server.port, '/api/session', { method: 'POST', headers: { Origin: server.origin }, body: { code } });
  assert.equal(trade.status, 200);
  return trade.json;
}

function upgrade(server, { origin, protocols, host } = {}) {
  return new Promise(resolve => {
    const headers = host ? { Host: host } : {};
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, protocols, { ...(origin === undefined ? {} : { origin }), headers });
    // The daemon's first message can arrive with the handshake, before 'open' resolves; keep it from the start.
    const messages = [], waiting = [];
    socket.on('message', data => { const m = JSON.parse(String(data)); const w = waiting.shift(); if (w) w(m); else messages.push(m); });
    const nextMessage = () => messages.length ? Promise.resolve(messages.shift()) : new Promise(r => waiting.push(r));
    socket.on('open', () => resolve({ open: true, socket, protocol: socket.protocol, nextMessage }));
    socket.on('unexpected-response', (_req, res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ open: false, status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    socket.on('error', error => resolve({ open: false, error }));
  });
}

describe('daemon HTTP guards ', () => {
  let server, session;
  before(async () => { server = await start().listen(); session = await signIn(server); });
  after(() => server.close());

  test('listens on 127.0.0.1 only', () => {
    assert.equal(server.daemon.server.address().address, '127.0.0.1');
  });

  test('a request for another Host gets 421, also with a valid secret', async () => {
    assert.equal((await call(server.port, '/', { host: 'evil.example' })).status, 421);
    assert.equal((await call(server.port, '/api/health', { host: `evil.example:${server.port}`, headers: { Authorization: `Bearer ${session.secret}` } })).status, 421);
    assert.equal((await call(server.port, '/', { host: '127.0.0.1:1' })).status, 421);
    assert.equal((await call(server.port, '/', { host: `[::1]:${server.port}` })).status, 421);
  });

  test('localhost on / is redirected to 127.0.0.1, other localhost requests get 421', async () => {
    const response = await call(server.port, '/', { host: `localhost:${server.port}` });
    assert.equal(response.status, 307);
    assert.equal(response.headers.location, `${server.origin}/`);
    assert.equal((await call(server.port, '/api/health', { host: `localhost:${server.port}`, headers: { Authorization: `Bearer ${session.secret}` } })).status, 421);
    assert.equal((await call(server.port, '/api/session', { method: 'POST', host: `localhost:${server.port}`, headers: { Origin: `http://localhost:${server.port}` }, body: {} })).status, 421);
  });

  test('a request with a body without the secret gets 401, with another Origin 403, with Origin: null 403', async () => {
    const auth = { Authorization: `Bearer ${session.secret}` };
    assert.equal((await call(server.port, '/api/session/end-all', { method: 'POST', headers: { Origin: server.origin }, body: {} })).status, 401);
    assert.equal((await call(server.port, '/api/session/end-all', { method: 'POST', headers: { Origin: 'http://127.0.0.1:1', ...auth }, body: {} })).status, 403);
    assert.equal((await call(server.port, '/api/session/end-all', { method: 'POST', headers: { Origin: 'null', ...auth }, body: {} })).status, 403);
    assert.equal((await call(server.port, '/api/session/end-all', { method: 'POST', headers: auth, body: {} })).status, 403, 'a body without Origin');
    assert.equal((await call(server.port, '/api/health', { headers: { Origin: 'null', ...auth } })).status, 403);
    assert.equal((await call(server.port, '/', { headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await call(server.port, '/api/health', { headers: auth })).status, 200);
  });

  test('a CORS preflight gets no CORS headers', async () => {
    const response = await call(server.port, '/api/health', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } });
    assert.equal(response.status, 403);
    assert.equal(response.headers['access-control-allow-origin'], undefined);
  });

  test('a WebSocket upgrade with another Origin, Origin: null, no Origin, or without the secret is refused', async () => {
    const good = ['xdev-agents.v1', `xdev-agents.auth.${session.secret}`];
    assert.equal((await upgrade(server, { origin: 'http://127.0.0.1:1', protocols: good })).status, 403);
    assert.equal((await upgrade(server, { origin: 'null', protocols: good })).status, 403);
    assert.equal((await upgrade(server, { protocols: good })).status, 403);
    assert.equal((await upgrade(server, { origin: server.origin, protocols: ['xdev-agents.v1'] })).status, 401);
    assert.equal((await upgrade(server, { origin: server.origin, protocols: ['xdev-agents.v1', `xdev-agents.auth.${token()}`] })).status, 401);
    assert.equal((await upgrade(server, { origin: server.origin, protocols: [`xdev-agents.auth.${session.secret}`] })).status, 401, 'without xdev-agents.v1');
    assert.equal((await upgrade(server, { origin: server.origin, protocols: good, host: 'evil.example' })).status, 421);
  });

  test('a good upgrade gets only xdev-agents.v1 back, never the secret', async () => {
    const result = await upgrade(server, { origin: server.origin, protocols: ['xdev-agents.v1', `xdev-agents.auth.${session.secret}`] });
    assert.ok(result.open);
    assert.equal(result.protocol, 'xdev-agents.v1');
    const hello = await result.nextMessage();
    assert.deepEqual(hello, { channel: 'events', type: 'hello', version: '9.9.9' });
    result.socket.close();
  });
});

describe('unauthenticated routes', () => {
  let server, session;
  before(async () => { server = await start().listen(); session = await signIn(server); });
  after(() => server.close());

  test('the routes without the session secret are exactly these', () => {
    const open = server.daemon.routes.filter(r => r.access !== 'session').map(r => `${r.access} ${r.method} ${String(r.path)}`);
    assert.deepEqual(open, [
      'static GET /',
      'static GET /^\\/web\\/(app\\.js|app\\.css)$/',
      'bootstrap POST /api/session',
      'bootstrap POST /api/session/verify',
      'local POST /local/hello',
      'local POST /local/code',
      'local POST /local/status',
      'local POST /local/stop',
    ]);
  });

  test('the routes that need the session secret are exactly these, the terminals API among them', () => {
    const guarded = server.daemon.routes.filter(r => r.access === 'session').map(r => `${r.method} ${String(r.path)}`);
    assert.deepEqual(guarded, [
      'GET /api/health',
      'GET /api/status',
      'POST /api/session/end',
      'POST /api/session/end-all',
      'GET /api/terminals',
      'POST /api/terminals/open',
      'POST /api/terminals/ticket',
      'POST /api/terminals/close',
      'POST /api/terminals/resize',
      'GET /api/accounts',
      'POST /api/accounts/add',
      'POST /api/accounts/link',
      'POST /api/accounts/rename',
      'POST /api/accounts/remove',
      'POST /api/accounts/open',
      'POST /api/folders',
      'GET /api/projects',
      'POST /api/projects/add',
      'POST /api/projects/remove',
      'POST /api/projects/trust',
      'POST /api/projects/commands',
      'GET /api/agents',
      'POST /api/agents/add',
      'POST /api/agents/start',
      'POST /api/agents/stop',
      'POST /api/agents/change',
      'POST /api/agents/remove',
      'POST /api/agents/setup',
      'POST /api/agents/output',
      'POST /api/agents/send-now',
      'POST /api/agents/changes',
      'POST /api/agents/changes/file',
      'POST /api/agents/merge',
      'POST /api/agents/checks',
      'POST /api/agents/checks/stop',
      'GET /api/tasks',
      'POST /api/tasks/add',
      'POST /api/tasks/assign',
      'POST /api/tasks/reply',
      'POST /api/tasks/close',
      'GET /api/knowledge', 'POST /api/memory/settings', 'POST /api/memory/save', 'POST /api/memory/judge', 'POST /api/memory/retire',
      'POST /api/memory/delete', 'POST /api/memory/history', 'POST /api/memory/found', 'POST /api/memory/connect',
      'GET /api/settings',
      'POST /api/settings/set',
    ]);
  });

  test('a daemon built without projects or settings answers their routes with 503 once signed in', async () => {
    const auth = { Origin: server.origin, Authorization: `Bearer ${session.secret}` };
    assert.equal((await call(server.port, '/api/projects', { headers: auth })).status, 503);
    assert.equal((await call(server.port, '/api/projects/add', { method: 'POST', headers: auth, body: { path: '/x' } })).status, 503);
    assert.equal((await call(server.port, '/api/settings', { headers: auth })).status, 503);
    assert.equal((await call(server.port, '/api/settings/set', { method: 'POST', headers: auth, body: { key: 'x', value: 1 } })).status, 503);
  });

  test('a daemon built without accounts answers the accounts API with 503 once signed in', async () => {
    const auth = { Origin: server.origin, Authorization: `Bearer ${session.secret}` };
    assert.equal((await call(server.port, '/api/accounts', { headers: auth })).status, 503);
    assert.equal((await call(server.port, '/api/accounts/add', { method: 'POST', headers: auth, body: { provider: 'claude', name: 'x' } })).status, 503);
  });

  test('a daemon without terminals answers the terminals API with 503 once signed in', async () => {
    const auth = { Origin: server.origin, Authorization: `Bearer ${session.secret}` };
    assert.equal((await call(server.port, '/api/terminals', { headers: auth })).status, 503);
    assert.equal((await call(server.port, '/api/terminals/open', { method: 'POST', headers: auth, body: { shellPath: 'x' } })).status, 503);
  });

  test('the static routes give no data', async () => {
    const page = await call(server.port, '/');
    assert.equal(page.status, 200);
    assert.ok(!page.text.includes(session.secret) && !page.text.includes('9.9.9'));
    assert.equal((await call(server.port, '/web/app.js')).status, 200);
    assert.equal((await call(server.port, '/web/app.css')).status, 200);
    assert.equal((await call(server.port, '/web/session.js')).status, 401, 'only the bundle and its stylesheet are served from the page folder');
    assert.equal((await call(server.port, '/web/app.js.LICENSE.txt')).status, 401);
    assert.equal((await call(server.port, '/media/claude-quota.cjs')).status, 401, 'nothing of media/ is served');
  });

  test('every other route, known or not, needs the secret', async () => {
    const guarded = server.daemon.routes.filter(r => r.access === 'session');
    assert.ok(guarded.length >= 4);
    for (const route of guarded) {
      const options = { method: route.method, headers: { Origin: server.origin }, ...(route.method === 'POST' ? { body: {} } : {}) };
      assert.equal((await call(server.port, route.path, options)).status, 401, `${route.method} ${route.path}`);
      assert.equal((await call(server.port, route.path, { ...options, headers: { ...options.headers, Authorization: `Bearer ${token()}` } })).status, 401, `${route.method} ${route.path} with a wrong secret`);
    }
    for (const path of ['/api/unknown', '/unknown', '/local', '/local/unknown', '/view', '/media/', '/api/session/../health']) {
      assert.equal((await call(server.port, path)).status, 401, path);
    }
    assert.equal((await call(server.port, '/api/unknown', { headers: { Authorization: `Bearer ${session.secret}` } })).status, 404);
  });
});

describe('local endpoints and the daemon challenge', () => {
  test('/local/* refuses any request with an Origin header, even the daemon\'s own', async () => {
    const server = await start().listen();
    try {
      for (const origin of [server.origin, 'null', 'https://evil.example']) {
        for (const path of ['/local/hello', '/local/code', '/local/status', '/local/stop']) {
          assert.equal((await call(server.port, path, { method: 'POST', headers: { Origin: origin }, body: { challenge: token() } })).status, 403, `${path} ${origin}`);
        }
      }
      assert.equal(server.context.stopped, undefined);
    } finally { await server.close(); }
  });

  test('/local/code, /local/status and /local/stop answer nothing without the proof, or with a wrong one', async () => {
    const server = await start().listen();
    try {
      for (const path of ['/local/code', '/local/status', '/local/stop']) {
        const client = token();
        const hello = await call(server.port, '/local/hello', { method: 'POST', body: { challenge: client } });
        const wrong = proof(Buffer.alloc(32), 'client', server.port, hello.json.challenge, client);
        for (const body of [{}, { challenge: token(), proof: token() }, { challenge: hello.json.challenge, proof: wrong }]) {
          const answer = await call(server.port, path, { method: 'POST', body });
          assert.equal(answer.status, 403, `${path} ${Object.keys(body)}`);
          assert.deepEqual(Object.keys(answer.json), ['error'], 'a refusal tells nothing else');
        }
      }
      assert.equal(server.context.stopped, undefined);
    } finally { await server.close(); }
  });

  test('a daemon challenge is good once', async () => {
    const server = await start().listen();
    try {
      const client = token();
      const hello = await call(server.port, '/local/hello', { method: 'POST', body: { challenge: client } });
      const body = { challenge: hello.json.challenge, proof: proof(server.context.key, 'client', server.port, hello.json.challenge, client) };
      assert.equal((await call(server.port, '/local/code', { method: 'POST', body })).status, 200);
      assert.equal((await call(server.port, '/local/code', { method: 'POST', body })).status, 403);
    } finally { await server.close(); }
  });

  test('a wrong proof uses up the challenge', async () => {
    const server = await start().listen();
    try {
      const client = token();
      const hello = await call(server.port, '/local/hello', { method: 'POST', body: { challenge: client } });
      assert.equal((await call(server.port, '/local/code', { method: 'POST', body: { challenge: hello.json.challenge, proof: token() } })).status, 403);
      const body = { challenge: hello.json.challenge, proof: proof(server.context.key, 'client', server.port, hello.json.challenge, client) };
      assert.equal((await call(server.port, '/local/code', { method: 'POST', body })).status, 403);
    } finally { await server.close(); }
  });

  test('a daemon challenge expires after 30 seconds', async () => {
    let now = 1_000_000;
    const server = await start({ now: () => now }).listen();
    try {
      const client = token();
      const hello = await call(server.port, '/local/hello', { method: 'POST', body: { challenge: client } });
      now += 30_001;
      const body = { challenge: hello.json.challenge, proof: proof(server.context.key, 'client', server.port, hello.json.challenge, client) };
      assert.equal((await call(server.port, '/local/code', { method: 'POST', body })).status, 403);
    } finally { await server.close(); }
  });

  test('a flood of hellos from one local process cannot block xdev-agents; the oldest open challenge is dropped instead', async () => {
    const server = await start().listen();
    try {
      const first = token();
      const firstHello = await call(server.port, '/local/hello', { method: 'POST', body: { challenge: first } });
      for (let i = 0; i < 100; i++) assert.equal((await call(server.port, '/local/hello', { method: 'POST', body: { challenge: token() } })).status, 200, `hello ${i}`);
      const dropped = { challenge: firstHello.json.challenge, proof: proof(server.context.key, 'client', server.port, firstHello.json.challenge, first) };
      assert.equal((await call(server.port, '/local/code', { method: 'POST', body: dropped })).status, 403, 'the oldest challenge was dropped');
      assert.ok(await codeFrom(server), 'xdev-agents still gets a code right after the flood');
    } finally { await server.close(); }
  });

  test('a challenge that is not 32 bytes is refused', async () => {
    const server = await start().listen();
    try {
      for (const challenge of ['short', randomBytes(16).toString('base64url'), randomBytes(64).toString('base64url'), 42]) {
        assert.equal((await call(server.port, '/local/hello', { method: 'POST', body: { challenge } })).status, 400);
      }
    } finally { await server.close(); }
  });
});

describe('the one-time code ', () => {
  test('a code works once', async () => {
    const server = await start().listen();
    try {
      const code = await codeFrom(server);
      assert.equal((await call(server.port, '/api/session', { method: 'POST', headers: { Origin: server.origin }, body: { code } })).status, 200);
      assert.equal((await call(server.port, '/api/session', { method: 'POST', headers: { Origin: server.origin }, body: { code } })).status, 401);
    } finally { await server.close(); }
  });

  test('a code fails after 60 seconds', async () => {
    let now = 1_000_000;
    const server = await start({ now: () => now }).listen();
    try {
      const code = await codeFrom(server);
      now += 60_001;
      assert.equal((await call(server.port, '/api/session', { method: 'POST', headers: { Origin: server.origin }, body: { code } })).status, 401);
    } finally { await server.close(); }
  });

  test('a code fails from another origin, from Origin: null, and without Origin, and is not used up by them', async () => {
    const server = await start().listen();
    try {
      const code = await codeFrom(server);
      assert.equal((await call(server.port, '/api/session', { method: 'POST', headers: { Origin: 'http://127.0.0.1:1' }, body: { code } })).status, 403);
      assert.equal((await call(server.port, '/api/session', { method: 'POST', headers: { Origin: 'null' }, body: { code } })).status, 403);
      assert.equal((await call(server.port, '/api/session', { method: 'POST', body: { code } })).status, 403);
      assert.equal((await call(server.port, '/api/session', { method: 'POST', headers: { Origin: `http://localhost:${server.port}` }, body: { code } })).status, 403);
      assert.equal((await call(server.port, '/api/session', { method: 'POST', headers: { Origin: server.origin }, body: { code } })).status, 200);
    } finally { await server.close(); }
  });

  test('the eleventh failed trade within a minute is refused, also with a good code, for a minute', async () => {
    let now = 1_000_000;
    const server = await start({ now: () => now }).listen();
    try {
      const code = await codeFrom(server);
      for (let i = 0; i < 10; i++) assert.equal((await call(server.port, '/api/session', { method: 'POST', headers: { Origin: server.origin }, body: { code: token() } })).status, 401, `try ${i + 1}`);
      assert.equal((await call(server.port, '/api/session', { method: 'POST', headers: { Origin: server.origin }, body: { code } })).status, 429);
      now += 59_000;
      assert.equal((await call(server.port, '/api/session', { method: 'POST', headers: { Origin: server.origin }, body: { code: token() } })).status, 429);
      now += 1_001;
      const fresh = await codeFrom(server);
      assert.equal((await call(server.port, '/api/session', { method: 'POST', headers: { Origin: server.origin }, body: { code: fresh } })).status, 200);
    } finally { await server.close(); }
  });
});

describe('sessions', () => {
  test('sessions.json keeps only the hash, and a new daemon on the same folder accepts the secret', async () => {
    const server = await start().listen();
    try {
      const { secret } = await signIn(server);
      const file = readFileSync(join(server.folder, 'sessions.json'), 'utf8');
      assert.ok(!file.includes(secret));
      assert.ok(file.includes(createHash('sha256').update(secret).digest('hex')));
      const again = new Sessions(join(server.folder, 'sessions.json'));
      assert.ok(again.check(secret));
    } finally { await server.close(); }
  });

  test('a session ends after 12 idle hours, and after 7 days however used', () => {
    const folder = mkdtempSync(join(tmpdir(), 'xdev-daemon-sessions-'));
    try {
      let now = 0;
      const sessions = new Sessions(join(folder, 'sessions.json'), { now: () => now });
      const idle = sessions.create();
      now = 12 * 3600_000 - 1;
      assert.ok(sessions.check(idle.secret));
      now += 12 * 3600_000;
      assert.equal(sessions.check(idle.secret), undefined);
      const busy = sessions.create();
      for (let hour = 0; hour < 7 * 24; hour += 6) { now += 6 * 3600_000; if (hour < 7 * 24 - 6) assert.ok(sessions.check(busy.secret), `hour ${hour}`); }
      assert.equal(sessions.check(busy.secret), undefined);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });

  test('sign out everywhere ends every session and closes their WebSockets', async () => {
    const server = await start().listen();
    try {
      const a = await signIn(server), b = await signIn(server);
      const socket = await upgrade(server, { origin: server.origin, protocols: ['xdev-agents.v1', `xdev-agents.auth.${b.secret}`] });
      const closed = new Promise(resolve => socket.socket.on('close', code => resolve(code)));
      assert.equal((await call(server.port, '/api/session/end-all', { method: 'POST', headers: { Origin: server.origin, Authorization: `Bearer ${a.secret}` }, body: {} })).status, 200);
      assert.equal(await closed, 4401);
      assert.equal((await call(server.port, '/api/health', { headers: { Authorization: `Bearer ${b.secret}` } })).status, 401);
    } finally { await server.close(); }
  });

  test('the daemon proves it holds a session before the shell sends the secret again', async () => {
    const server = await start().listen();
    try {
      const { id, secret } = await signIn(server);
      const challenge = token();
      const answer = await call(server.port, '/api/session/verify', { method: 'POST', headers: { Origin: server.origin }, body: { id, challenge } });
      assert.equal(answer.status, 200);
      const hash = createHash('sha256').update(secret).digest();
      assert.equal(answer.json.proof, createHmac('sha256', hash).update(['session', String(server.port), id, challenge].join('|')).digest('base64url'));
      assert.equal((await call(server.port, '/api/session/verify', { method: 'POST', headers: { Origin: server.origin }, body: { id: 'unknown', challenge } })).status, 401);
      assert.equal((await call(server.port, '/api/session/verify', { method: 'POST', headers: { Origin: 'null' }, body: { id, challenge } })).status, 403);
      assert.ok(!answer.text.includes(secret));
    } finally { await server.close(); }
  });
});

describe('CSP and headers', () => {
  let server;
  before(async () => { server = await start().listen(); });
  after(() => server.close());

  test('the shell page has script-src self, no inline script, and no frames', async () => {
    const page = await call(server.port, '/');
    const csp = page.headers['content-security-policy'];
    assert.equal(csp, shellCsp());
    assert.match(csp, /script-src 'self';/);
    assert.match(csp, /default-src 'none'/);
    assert.doesNotMatch(csp, /frame-src/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /unsafe-eval/);
    // Scripts stay 'self'. Styles also allow inline ones: xterm.js writes <style> elements of its own (see shellCsp).
    assert.doesNotMatch(/script-src [^;]*/.exec(csp)[0], /unsafe/);
    assert.match(csp, /style-src 'self' 'unsafe-inline';/);
    assert.doesNotMatch(page.text, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline script in the page');
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.equal(page.headers['access-control-allow-origin'], undefined);
  });

  test('the shell CSP lets the page reach a pty host that starts later or on another port, and nothing outside of this computer', () => {
    assert.match(shellCsp(), /connect-src 'self' ws:\/\/127\.0\.0\.1:\*;/);
  });

  test('a body over the limit of its route is refused', async () => {
    const response = await call(server.port, '/api/session', { method: 'POST', headers: { Origin: server.origin }, body: JSON.stringify({ code: 'x'.repeat(5000) }) });
    assert.equal(response.status, 413);
  });
});

describe('a session that cannot be saved, and expiry', () => {
  test('when sessions.json cannot be written, a valid secret still works over HTTP and /ws, and the failure is logged', { timeout: 30_000 }, async () => {
    let now = 1_000_000;
    const server = await start({ now: () => now }).listen();
    try {
      const { secret } = await signIn(server);
      rmSync(server.folder, { recursive: true, force: true }); // the save of lastUsed now fails with ENOENT
      now += 61_000;
      assert.equal((await call(server.port, '/api/health', { headers: { Authorization: `Bearer ${secret}` } })).status, 200);
      now += 61_000;
      const socket = await upgrade(server, { origin: server.origin, protocols: ['xdev-agents.v1', `xdev-agents.auth.${secret}`] });
      assert.ok(socket.open, 'the upgrade succeeds and the daemon lives');
      socket.socket.close();
      assert.ok(server.lines.some(line => /sessions\.json/.test(line)), server.lines.join('\n'));
      assert.ok(!server.lines.join('\n').includes(secret));
    } finally { await server.close(); }
  });

  test('a session that passes 12 idle hours, or 7 days, is closed on /ws without any request', { timeout: 30_000 }, async () => {
    let now = 1_000_000;
    const server = await start({ now: () => now, sweepMs: 50 }).listen();
    try {
      const idle = await signIn(server);
      const socket = await upgrade(server, { origin: server.origin, protocols: ['xdev-agents.v1', `xdev-agents.auth.${idle.secret}`] });
      const closed = new Promise(resolve => socket.socket.on('close', code => resolve(code)));
      now += 12 * 3600_000 + 1;
      assert.equal(await closed, 4401);

      const old = await signIn(server);
      const second = await upgrade(server, { origin: server.origin, protocols: ['xdev-agents.v1', `xdev-agents.auth.${old.secret}`] });
      const secondClosed = new Promise(resolve => second.socket.on('close', code => resolve(code)));
      // Used every 11 hours, so never 12 hours idle, until it is 7 days old (each use saves sessions.json, a private write).
      const created = now;
      while (now - created < 7 * 24 * 3600_000) {
        now = Math.min(now + 11 * 3600_000, created + 7 * 24 * 3600_000);
        if (now - created < 7 * 24 * 3600_000) assert.equal((await call(server.port, '/api/health', { headers: { Authorization: `Bearer ${old.secret}` } })).status, 200);
      }
      assert.equal(await secondClosed, 4401);
    } finally { await server.close(); }
  });

  test('a sessions.json that cannot be read is logged, not silently taken as no sessions', () => {
    const folder = mkdtempSync(join(tmpdir(), 'xdev-daemon-sessions-'));
    try {
      writeFileSync(join(folder, 'sessions.json'), '{ not json');
      const lines = [];
      const sessions = new Sessions(join(folder, 'sessions.json'), { log: line => lines.push(line) });
      assert.equal(sessions.count, 0);
      assert.ok(lines.some(line => /sessions\.json/.test(line)), lines.join('\n'));
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});

describe('crash logging', () => {
  test('an uncaught exception or an unhandled rejection is logged, and the process goes on', () => {
    const { EventEmitter } = require('node:events');
    const { logCrashes } = require('../dist/daemon/crash-log.js');
    const target = new EventEmitter();
    const lines = [];
    logCrashes(target, line => lines.push(line));
    target.emit('uncaughtException', new Error('boom'));
    target.emit('unhandledRejection', new Error('nope'));
    target.emit('unhandledRejection', 'plain');
    assert.equal(lines.length, 3);
    assert.match(lines[0], /uncaught exception.*boom/);
    assert.match(lines[1], /unhandled rejection.*nope/);
    assert.match(lines[2], /plain/);
  });
});

describe('the secret stays out of logs and errors', () => {
  test('redact masks a terminal ticket too', () => {
    const { redact } = require('../dist/daemon/auth.js');
    assert.equal(redact('protocols xdev-agents.v1, xdev-agents.ticket.abc_DEF-1.sig-2'), 'protocols xdev-agents.v1, xdev-agents.ticket.[redacted]');
  });

  test('failed requests and upgrades with a secret do not log it or send it back', async () => {
    const server = await start().listen();
    try {
      const { secret } = await signIn(server);
      const responses = [];
      responses.push(await call(server.port, '/api/health', { host: 'evil.example', headers: { Authorization: `Bearer ${secret}` } }));
      responses.push(await call(server.port, '/api/nothing', { method: 'POST', headers: { Origin: 'null', Authorization: `Bearer ${secret}` }, body: { secret } }));
      responses.push(await call(server.port, '/api/session', { method: 'POST', headers: { Origin: server.origin }, body: { code: secret } }));
      for (const result of [
        await upgrade(server, { origin: 'https://evil.example', protocols: ['xdev-agents.v1', `xdev-agents.auth.${secret}`] }),
        await upgrade(server, { origin: server.origin, protocols: ['xdev-agents.v1', `xdev-agents.auth.${secret}x`] }),
        await upgrade(server, { origin: server.origin, protocols: ['xdev-agents.v1', `xdev-agents.auth.${secret}`], host: 'evil.example' }),
      ]) responses.push({ text: result.body ?? '', headers: result.headers ?? {} });
      for (const response of responses) {
        assert.ok(!response.text.includes(secret), response.text);
        assert.ok(!JSON.stringify(response.headers).includes(secret));
      }
      assert.ok(server.lines.length > 0);
      assert.ok(!server.lines.join('\n').includes(secret), server.lines.join('\n'));
    } finally { await server.close(); }
  });
});
