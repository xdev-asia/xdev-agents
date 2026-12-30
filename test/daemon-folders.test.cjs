// The folders of this computer, from which the page chooses one (src/daemon/folders.ts).
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, parse } = require('node:path');
const { test, describe, before, after } = require('node:test');
const { folderLimit, listFolders } = require('../dist/daemon/folders.js');
const { ProjectsError } = require('../dist/daemon/projects.js');
const removeFolder = require('./remove-folder.cjs');

const windows = process.platform === 'win32';
const refused = (status, message) => error => error instanceof ProjectsError && error.status === status && message.test(error.message);

describe('the folders of this computer', () => {
  let home;
  before(() => {
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-folders-')));
    for (const name of ['shop/.git', 'part 10', 'part 9', 'Docs', '.hidden', 'Giỏ hàng', 'tree']) mkdirSync(join(home, name), { recursive: true });
    writeFileSync(join(home, 'file.txt'), '');
    writeFileSync(join(home, 'tree', '.git'), 'gitdir: elsewhere');
    symlinkSync(join(home, 'Docs'), join(home, 'link'), 'junction');
    symlinkSync(join(home, 'gone'), join(home, 'broken'), 'junction');
  });
  after(() => removeFolder(home));

  test('begins at home, sorted as a person sorts, without files, hidden folders and links that lead nowhere', async () => {
    const list = await listFolders({}, { home });
    assert.equal(list.path, home);
    assert.equal(list.parent, dirname(home));
    assert.deepEqual(list.folders.map(folder => folder.name), ['Docs', 'Giỏ hàng', 'link', 'part 9', 'part 10', 'shop', 'tree']);
    assert.deepEqual(list.folders.filter(folder => folder.git).map(folder => folder.name), ['shop', 'tree']);
    assert.equal(list.folders[0].path, join(home, 'Docs'));
    assert.equal(list.more, undefined);
  });

  test('shows the hidden ones when it is asked to: the sign-in of a CLI is in one', async () => {
    const names = async hidden => (await listFolders({ hidden }, { home })).folders.map(folder => folder.name);
    assert.deepEqual(await names(true), ['.hidden', 'Docs', 'Giỏ hàng', 'link', 'part 9', 'part 10', 'shop', 'tree']);
    for (const other of [false, 'yes', 1]) assert.equal((await names(other)).includes('.hidden'), false);
  });

  test('gives a path without its dots, and nothing above the top', async () => {
    assert.equal((await listFolders({ path: join(home, 'shop') + '/../Docs/' })).path, join(home, 'Docs'));
    const top = await listFolders({ path: parse(home).root });
    assert.equal(top.parent, windows ? '' : undefined);
  });

  test('says what is wrong with a path', async () => {
    for (const path of ['shop', 5, 'x'.repeat(5000), ...(windows ? [] : [''])]) await assert.rejects(listFolders({ path }, { home }), refused(400, /absolute path/));
    await assert.rejects(listFolders({ path: join(home, 'none') }), refused(404, /no such folder/));
    await assert.rejects(listFolders({ path: join(home, 'file.txt') }), refused(404, /no such folder/));
  });

  test('does not wait for what never answers', async () => {
    const list = await listFolders({}, { home, ms: 50, stat: () => new Promise(() => {}) });
    assert.deepEqual(list.folders.map(folder => folder.name), ['Docs', 'Giỏ hàng', 'part 9', 'part 10', 'shop', 'tree']);
    assert.ok(list.folders.every(folder => !folder.git));
  });

  test('shows a part of very many', async () => {
    const many = join(home, 'Docs', 'many');
    for (let number = 0; number < folderLimit + 3; number++) mkdirSync(join(many, `f${number}`), { recursive: true });
    const list = await listFolders({ path: many });
    assert.equal(list.folders.length, folderLimit);
    assert.equal(list.more, 3);
  });

  test('gives the drives of a Windows computer', { skip: windows }, async () => {
    const there = new Set(['C:\\', 'D:\\']);
    const list = await listFolders({ path: '' }, { platform: 'win32', stat: async path => ({ isDirectory: () => there.has(path) }) });
    assert.deepEqual(list, { path: '', folders: [{ name: 'C:\\', path: 'C:\\' }, { name: 'D:\\', path: 'D:\\' }] });
  });
});
