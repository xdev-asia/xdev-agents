const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { afterEach, beforeEach, test } = require('node:test');
const { installRuntime, readRuntime, removeOtherRuntimes } = require('./load.cjs')('runtime');

const program = process.platform === 'win32' ? 'node.exe' : 'node';
let root, data;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'xdev-runtime-')); data = join(root, 'data'); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A runtime of the app that stands in for the real one. */
function source(id, text = 'program') {
  const folder = join(root, `app-${id}`);
  for (const part of ['bin', join('dist', 'daemon')]) mkdirSync(join(folder, part), { recursive: true });
  writeFileSync(join(folder, 'bin', program), text, { mode: 0o755 });
  for (const file of ['main.js', 'cli.js']) writeFileSync(join(folder, 'dist', 'daemon', file), file);
  writeFileSync(join(folder, 'runtime.json'), JSON.stringify({ id, version: id.split('-')[0], node: '24', target: 'x' }));
  return folder;
}

test('the runtime is copied into the data folder once, for its owner, and is run there', async () => {
  const runtime = await installRuntime(source('0.1.0-aaaaaaaaaaaa'), data);
  assert.equal(runtime.version, '0.1.0');
  assert.equal(runtime.folder, join(data, 'runtime', '0.1.0-aaaaaaaaaaaa'));
  assert.equal(runtime.node, join(runtime.folder, 'bin', program));
  assert.equal(readFileSync(runtime.main, 'utf8'), 'main.js');
  assert.equal(readFileSync(runtime.cli, 'utf8'), 'cli.js');
  if (process.platform !== 'win32') {
    assert.equal(statSync(data).mode & 0o777, 0o700);
    assert.equal(statSync(runtime.node).mode & 0o100, 0o100, 'it can be run');
  }
  const made = statSync(runtime.main).mtimeMs;
  assert.deepEqual(await installRuntime(source('0.1.0-aaaaaaaaaaaa'), data), runtime);
  assert.equal(statSync(runtime.main).mtimeMs, made, 'not copied again');
  assert.deepEqual(readdirSync(join(data, 'runtime')), ['0.1.0-aaaaaaaaaaaa'], 'nothing half-made is left');
});

test('a copy that was cut short is made again', async () => {
  const from = source('0.1.0-aaaaaaaaaaaa'), runtime = await installRuntime(from, data);
  writeFileSync(runtime.node, '');
  await installRuntime(from, data);
  assert.equal(readFileSync(runtime.node, 'utf8'), 'program');
});

test('two that copy at once end with one good copy', async () => {
  const from = source('0.1.0-aaaaaaaaaaaa');
  const [a, b] = await Promise.all([installRuntime(from, data), installRuntime(from, data)]);
  assert.deepEqual(a, b);
  assert.equal(readFileSync(a.node, 'utf8'), 'program');
  assert.deepEqual(readdirSync(join(data, 'runtime')), ['0.1.0-aaaaaaaaaaaa']);
});

test('the one that is there first stays: its daemon may run from it while another app is still copying', async () => {
  for (const id of ['0.1.0-aaaaaaaaaaaa', '0.1.1-aaaaaaaaaaaa', '0.1.2-aaaaaaaaaaaa', '0.1.3-aaaaaaaaaaaa', '0.1.4-aaaaaaaaaaaa']) {
    const from = source(id), file = ({ main }) => statSync(main, { bigint: true }).ino, all = [1, 2, 3].map(() => installRuntime(from, data));
    const first = file(await Promise.any(all));
    assert.deepEqual((await Promise.all(all)).map(file), [first, first, first], id);
  }
});

test('the others go only when they are told to', async () => {
  const old = await installRuntime(source('0.1.0-aaaaaaaaaaaa'), data), now = await installRuntime(source('0.2.0-bbbbbbbbbbbb'), data);
  assert.ok(existsSync(old.folder), 'the terminal host of an older version may run from it');
  const part = join(data, 'runtime', '0.3.0-cccccccccccc.x.part'), left = join(data, 'runtime', '0.3.0-cccccccccccc.y.part');
  for (const folder of [part, left]) mkdirSync(folder);
  utimesSync(left, 1, 1);
  await removeOtherRuntimes(data, now.id);
  assert.ok(existsSync(part), 'another app may be writing it');
  rmSync(part, { recursive: true });
  assert.deepEqual(readdirSync(join(data, 'runtime')), ['0.2.0-bbbbbbbbbbbb']);
});

test('an id that is no folder name is refused', () => {
  const folder = source('0.1.0-aaaaaaaaaaaa');
  writeFileSync(join(folder, 'runtime.json'), JSON.stringify({ id: '../../x', version: '1' }));
  assert.throws(() => readRuntime(folder), /runtime/);
  assert.throws(() => readRuntime(join(root, 'none')), /npm run app/);
});
