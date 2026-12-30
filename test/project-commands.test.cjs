// The commands of the projects as the person sets them (src/daemon/project-commands.ts and projects.ts): only in a trusted project, kept in
// the data folder and not in the project, and gone with it.
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, sep } = require('node:path');
const { test, describe, beforeEach, afterEach } = require('node:test');
const { DaemonProjects, ProjectsError } = require('../dist/daemon/projects.js');

const refused = (status, message) => error => error instanceof ProjectsError && error.status === status && message.test(error.message);

describe('the commands of a project', () => {
  let root, data, shop, api, projects, file;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'xdev-project-commands-'));
    [data, shop, api] = ['data', 'shop', 'api'].map(name => { const path = join(root, name); mkdirSync(path); return path; });
    file = join(data, 'commands.json');
    projects = new DaemonProjects({ dataFolder: data });
    for (const path of [shop, api]) { await projects.add({ path }); await projects.trust({ path, trusted: true }); }
  });
  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const shown = async path => (await projects.list()).projects.find(project => project.path === path);

  test('are kept for each project in a private file of the app, and shown with the project', async () => {
    assert.deepEqual([projects.commandsOf(shop), 'commands' in await shown(shop)], [{ setup: [], checks: [] }, false]);
    const { project } = await projects.setCommands({ path: `${shop}${sep}`, setup: ['  npm ci ', '\tcp "$XDEV_AGENTS_PROJECT/x" .'], checks: ['npm run types', 'npm test'] });
    const expected = { setup: ['npm ci', 'cp "$XDEV_AGENTS_PROJECT/x" .'], checks: ['npm run types', 'npm test'] };
    assert.deepEqual([project.path, project.commands], [shop, expected]);
    assert.deepEqual([(await shown(shop)).commands, 'commands' in await shown(api)], [expected, false]);
    assert.deepEqual(new DaemonProjects({ dataFolder: data }).commandsOf(shop), expected);
    assert.deepEqual(readdirSync(shop), [], 'nothing is written into the project');
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    await projects.setCommands({ path: api, setup: [], checks: ['go test ./...'] });
    await projects.setCommands({ path: shop, setup: [], checks: [] });
    assert.deepEqual([projects.commandsOf(shop), projects.commandsOf(api).checks], [{ setup: [], checks: [] }, ['go test ./...']]);
    assert.equal(readFileSync(file, 'utf8').includes(JSON.stringify(shop).slice(1, -1)), false);
  });

  test('are refused in a project that is not trusted or not known, and when they are no lists of commands', async () => {
    const good = { path: shop, setup: ['a'], checks: [] };
    for (const [more, message] of [
      [{ setup: 'npm ci' }, /setup must be a list/], [{ checks: undefined }, /checks must be a list/], [{ setup: ['a', 5] }, /each command/i], [{ setup: ['  '] }, /each command/i],
      [{ checks: ['a\nb'] }, /each command/i], [{ checks: ['a\0b'] }, /each command/i], [{ checks: ['a'.repeat(1_001)] }, /1,000/], [{ setup: Array(21).fill('a') }, /20 commands/]
    ]) await assert.rejects(projects.setCommands({ ...good, ...more }), refused(400, message), JSON.stringify(more).slice(0, 60));
    await projects.setCommands({ ...good, setup: Array(20).fill('a'.repeat(1_000)) });
    await assert.rejects(projects.setCommands({ ...good, path: join(root, 'other') }), refused(404, /No such project/));
    await projects.trust({ path: shop, trusted: false });
    await assert.rejects(projects.setCommands(good), refused(403, /Trust this project/));
    assert.equal(projects.commandsOf(shop).setup.length, 20, 'what was set stays, and does not run without trust');
  });

  test('go with the project', async () => {
    await projects.setCommands({ path: shop, setup: ['a'], checks: [] });
    projects.remove({ path: shop });
    await projects.add({ path: shop });
    assert.deepEqual(projects.commandsOf(shop), { setup: [], checks: [] });
    rmSync(file);
    projects.remove({ path: shop });
    assert.equal(existsSync(file), false, 'nothing is written for a project that had none');
  });

  test('of a file that cannot be read are not taken for none, and the file stays as it is', async () => {
    await projects.setCommands({ path: shop, setup: ['a'], checks: [] });
    const good = readFileSync(file, 'utf8'), [entry] = JSON.parse(good).projects;
    for (const text of ['{ no json', '[]', '{"version":2,"projects":[]}', JSON.stringify({ version: 1, projects: [{ ...entry, checks: 'x' }] })]) {
      writeFileSync(file, text);
      assert.throws(() => projects.commandsOf(shop), refused(409, /commands\.json cannot be read/));
      const { commands, commandsProblem } = await shown(shop);
      assert.deepEqual([commands, /cannot be read/.test(commandsProblem)], [undefined, true]);
      await assert.rejects(projects.setCommands({ path: shop, setup: [], checks: [] }), refused(409, /cannot be read/));
      projects.remove({ path: shop });
      assert.equal(readFileSync(file, 'utf8'), text, 'nor lost when a project is removed');
      await projects.add({ path: shop });
      await projects.trust({ path: shop, trusted: true });
    }
    rmSync(file);
    assert.deepEqual([projects.commandsOf(shop), existsSync(file)], [{ setup: [], checks: [] }, false]);
  });
});
