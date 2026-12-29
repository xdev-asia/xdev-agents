const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Controller } = require('./load.cjs')('controller');

/** A daemon and a window that write down what happens to them. */
function stage({ running, version = '0.2.0', older = [] } = {}) {
  const did = [];
  const s = {
    did, alive: running, codes: 0,
    daemon: {
      version,
      find: async () => { if (s.findFails) throw s.findFails; return s.alive; },
      start: async () => { did.push('start'); if (s.startFails) throw s.startFails; return s.alive = { pid: 100 + did.length, port: 8840, version }; },
      stop: async terminals => { did.push(terminals ? 'stop with terminals' : 'stop'); s.alive = undefined; },
      address: async found => `http://127.0.0.1:${found.port}/#code=c${++s.codes}`,
      runs: found => s.alive?.pid === found.pid,
      replaceable: found => older.includes(found.version)
    },
    view: {
      page: page => { did.push(page.title); s.page = page; },
      open: async address => { if (s.openFails) throw s.openFails; did.push(address); s.page = undefined; }
    }
  };
  s.controller = new Controller(s.daemon, s.view);
  return s;
}

const actions = s => s.page?.actions.map(each => each.action) ?? [];

test('a daemon that runs is used, with a code of its own for each sign-in', async () => {
  const s = stage({ running: { pid: 1, port: 9000, version: '0.2.0' } });
  await s.controller.connect();
  assert.deepEqual(s.did.slice(1), ['http://127.0.0.1:9000/#code=c1']);
  assert.equal(s.controller.origin, 'http://127.0.0.1:9000');
  s.did.length = 0;
  await s.controller.connect();
  // The local page comes between: an address that differs only after its # would not load the page again.
  assert.equal(s.did.length, 2);
  assert.equal(s.did[1], 'http://127.0.0.1:9000/#code=c2');
});

test('without a daemon one is started; two calls at once start one', async () => {
  const s = stage();
  await Promise.all([s.controller.connect(), s.controller.connect()]);
  assert.deepEqual(s.did.filter(each => each === 'start'), ['start']);
  assert.equal(s.did.at(-1), 'http://127.0.0.1:8840/#code=c1');
});

test('a start that fails says why, without a code, and can be tried again', async () => {
  const s = stage();
  s.startFails = new Error('The daemon did not start. See /x/daemon.log. code=abc');
  await s.controller.connect();
  assert.match(s.page.detail, /See \/x\/daemon\.log/);
  assert.doesNotMatch(s.page.detail, /abc/);
  assert.deepEqual(actions(s), ['retry']);
  assert.equal(s.controller.origin, undefined);
  s.startFails = undefined;
  await s.controller.act('retry');
  assert.equal(s.did.at(-1), 'http://127.0.0.1:8840/#code=c1');
});

test('a daemon that stopped is shown at the second look, and Start brings it back', async () => {
  const s = stage({ running: { pid: 1, port: 8840, version: '0.2.0' } });
  await s.controller.connect();
  await s.controller.look();
  assert.equal(s.page, undefined);
  s.alive = undefined;
  await s.controller.look();
  assert.equal(s.page, undefined, 'it may be starting again');
  await s.controller.look();
  assert.deepEqual(actions(s), ['start']);
  assert.equal(s.controller.origin, undefined, 'nothing may be opened on the port now');
  assert.ok(!s.did.includes('start'), 'it is not started unasked');
  await s.controller.act('start');
  assert.equal(s.did.at(-1), 'http://127.0.0.1:8840/#code=c2');
});

test('a daemon that comes back is opened; at the same place with the same version the page finds it by itself', async () => {
  const s = stage({ running: { pid: 1, port: 8840, version: '0.2.0' } });
  await s.controller.connect();
  const count = s.did.length;
  s.alive = { pid: 2, port: 8840, version: '0.2.0' };
  await s.controller.look();
  assert.equal(s.did.length, count);
  s.alive = undefined;
  await s.controller.look();
  await s.controller.look();
  assert.deepEqual(actions(s), ['start']);
  s.alive = { pid: 3, port: 8840, version: '0.2.0' };
  await s.controller.look();
  assert.equal(s.did.at(-1), 'http://127.0.0.1:8840/#code=c2');
  for (const other of [{ pid: 4, port: 9001, version: '0.2.0' }, { pid: 5, port: 9001, version: '0.3.0' }]) {
    s.alive = other;
    await s.controller.look();
    assert.match(s.did.at(-1), /^http:\/\/127\.0\.0\.1:9001\/#code=/);
  }
});

test('an older daemon: the person decides, once for each daemon', async () => {
  const s = stage({ running: { pid: 1, port: 8840, version: '0.1.0' }, older: ['0.1.0'] });
  await s.controller.connect();
  assert.deepEqual(actions(s), ['replace', 'keep']);
  assert.equal(s.codes, 0);
  await s.controller.look();
  assert.deepEqual(actions(s), ['replace', 'keep'], 'the question stays');
  await s.controller.act('keep');
  assert.equal(s.did.at(-1), 'http://127.0.0.1:8840/#code=c1');
  await s.controller.connect();
  assert.equal(s.did.at(-1), 'http://127.0.0.1:8840/#code=c2', 'not asked again');
  assert.ok(!s.did.includes('stop'));

  const t = stage({ running: { pid: 1, port: 8840, version: '0.1.0' }, older: ['0.1.0'] });
  await t.controller.connect();
  await t.controller.act('replace');
  assert.deepEqual(t.did.filter(each => /^(stop|start)/.test(each)), ['stop', 'start'], 'terminals are left alone');
  assert.equal(t.did.at(-1), 'http://127.0.0.1:8840/#code=c1');
});

test('an action counts only while the page that offers it is shown', async () => {
  const s = stage({ running: { pid: 1, port: 8840, version: '0.2.0' } });
  await s.controller.connect();
  const count = s.did.length;
  for (const action of ['start', 'retry', 'replace', 'keep']) await s.controller.act(action);
  assert.equal(s.did.length, count);
});

test('Stop says so and stays stopped', async () => {
  const s = stage({ running: { pid: 1, port: 8840, version: '0.2.0' } });
  await s.controller.connect();
  await s.controller.stop(true);
  assert.ok(s.did.includes('stop with terminals'));
  assert.deepEqual(actions(s), ['start']);
  await s.controller.look();
  assert.deepEqual(actions(s), ['start']);
});

test('a page that does not load is a failure, not a sign-in', async () => {
  const s = stage({ running: { pid: 1, port: 8840, version: '0.2.0' } });
  s.openFails = new Error("ERR_FAILED (-2) loading 'http://127.0.0.1:8840/#code=secret'");
  await s.controller.connect();
  assert.deepEqual(actions(s), ['retry']);
  assert.doesNotMatch(s.page.detail, /secret/);
  assert.equal(s.controller.origin, undefined);
});

test('a page whose process ended is opened again only when the person says so', async () => {
  const s = stage({ running: { pid: 1, port: 8840, version: '0.2.0' } });
  await s.controller.connect();
  await s.controller.ended('crashed');
  assert.match(s.page.detail, /crashed/);
  assert.equal(s.codes, 1);
  await s.controller.look();
  assert.deepEqual(actions(s), ['retry']);
  await s.controller.act('retry');
  assert.equal(s.did.at(-1), 'http://127.0.0.1:8840/#code=c2');
});
