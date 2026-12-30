// The files that a new worktree gets by `.worktreeinclude` (src/daemon/worktree-include.ts), with the real git.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test, describe, before, after } = require('node:test');
const { git: runner } = require('../dist/daemon/git.js');
const { copyIncluded, reaches } = require('../dist/daemon/worktree-include.js');
const { GitWorktrees } = require('../dist/daemon/worktrees.js');

const windows = process.platform === 'win32';
const saved = { ...process.env };
let root, data, count = 0;
const git = (folder, ...args) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (folder, files) => { for (const [name, text] of Object.entries(files)) { const path = join(folder, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); } };

/** A repository with `readme.txt` and the lines of its `.gitignore` committed, and then the other files. */
function repository(ignore, include, files = {}) {
  const folder = join(root, `repo-${++count}`);
  put(folder, { 'readme.txt': 'one\n', 'packages/web/index.js': '1;\n', '.gitignore': ignore.map(line => `${line}\n`).join('') });
  git(folder, 'init', '-q');
  git(folder, 'add', '.');
  git(folder, 'commit', '-qm', 'first');
  put(folder, { ...(include ? { '.worktreeinclude': include.map(line => `${line}\n`).join('') } : {}), ...files });
  return folder;
}
const worktrees = () => new GitWorktrees({ dataFolder: data });
const make = project => worktrees().create({ agent: `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`, name: 'Backend', project });
/** The files of a worktree that are not in the commit. */
const more = ({ worktree }) => git(worktree.path, 'ls-files', '--others', '-z').split('\0').filter(Boolean).sort();

before(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-include-')));
  data = join(root, 'data');
  writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = T\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n');
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
});
after(() => {
  for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('.worktreeinclude', () => {
  test('copies what it names and git ignores, to the same places and with the same mode, and nothing else', async () => {
    const repo = repository(['.env*', 'local.json', '*.log'], ['# for the agents', '', '.env*', 'config/local.json  ', '!sub/.env', 'note.txt', 'readme.txt'], {
      '.env': 'A=1', '.env.local': 'B=2', 'packages/web/.env': 'C=3', 'config/local.json': '{}', 'other/local.json': '{}', 'sub/.env': 'no', 'note.txt': 'not ignored', 'x.log': 'not named', 'gió/.env': 'D=4'
    });
    chmodSync(join(repo, '.env'), 0o600);
    const made = await make(repo);
    assert.deepEqual(more(made), ['.env', '.env.local', 'config/local.json', 'gió/.env', 'packages/web/.env']);
    assert.equal(readFileSync(join(made.worktree.path, '.env'), 'utf8'), 'A=1');
    if (!windows) assert.equal(statSync(join(made.worktree.path, '.env')).mode & 0o777, 0o600);
    assert.equal('note' in made, false);
    assert.equal(git(made.worktree.path, 'status', '--porcelain'), '');
  });

  test('without the file nothing is copied, and the project may be a folder in the repository', async () => {
    const none = await make(repository(['.env'], undefined, { '.env': 'A' }));
    assert.deepEqual([more(none), 'note' in none], [[], false]);
    const repo = repository(['.env'], ['.env'], { '.env': 'A', 'packages/web/.env': 'B' }), made = await make(join(repo, 'packages', 'web'));
    assert.deepEqual(more(made), ['.env', 'packages/web/.env']);
    assert.equal(made.folder, join(made.worktree.path, 'packages', 'web'));
  });

  test('reaches into a folder that is ignored as a whole only when a line leads there', async () => {
    const files = { '.env': 'A', 'node_modules/x/.env': 'B', 'vendor/a/config.json': 'C', 'vendor/a/.env': 'D', 'lib/.claude/skills/one.md': 'E', '.env.d/more.json': 'F' };
    const copied = async (...include) => more(await make(repository(['.env*', 'node_modules/', 'vendor', '.claude'], include, files)));
    assert.deepEqual(await copied('.env*'), ['.env', '.env.d/more.json']);
    assert.deepEqual(await copied('.env*', '**/config.json'), ['.env', '.env.d/more.json']);
    assert.deepEqual(await copied('.env', 'vendor/**/config.json'), ['.env', 'vendor/a/config.json']);
    assert.deepEqual(await copied('**/.claude/skills/*.md'), ['lib/.claude/skills/one.md']);
    assert.deepEqual(await copied('vendor/**/config.json', 'vendor/**/.env', '!vendor/a/.env'), ['vendor/a/config.json']);
    assert.deepEqual(await copied('node_modules/'), ['node_modules/x/.env']);
  });

  test('follows no link: not the file itself, not one it names, and not a folder on the way', { skip: windows && 'links need a right on Windows' }, async () => {
    const outside = join(root, 'outside');
    put(outside, { 'secret': 'S', 'list': '.env\n' });
    const repo = repository(['.env', 'cache', 'conf/.env'], ['.env', 'cache'], { '.env': 'A', 'conf/.env': 'B' });
    symlinkSync(join(outside, 'secret'), join(repo, 'packages', '.env'));
    symlinkSync(outside, join(repo, 'cache'));
    // In the commit `conf` is a link; the project has a folder in its place.
    const link = repository(['.env'], ['.env'], {});
    symlinkSync(outside, join(link, 'conf'));
    git(link, 'add', 'conf');
    git(link, 'commit', '-qm', 'link');
    rmSync(join(link, 'conf'));
    put(link, { 'conf/.env': 'B', '.env': 'A' });
    assert.deepEqual(more(await make(repo)), ['.env', 'conf/.env']);
    const made = await make(link);
    assert.deepEqual(more(made), ['.env']);
    assert.ok(lstatSync(join(made.worktree.path, 'conf')).isSymbolicLink());
    assert.deepEqual(readdirSync(outside).sort(), ['list', 'secret']);

    const linked = repository(['.env'], undefined, { '.env': 'A' });
    symlinkSync(join(outside, 'list'), join(linked, '.worktreeinclude'));
    const none = await make(linked);
    assert.deepEqual(more(none), []);
    assert.match(none.note, /not a plain file, so nothing/);
  });

  test('leaves a file that the last commit does not ignore, and says so', async () => {
    const repo = repository(['.env'], ['.env', 'key.pem'], { '.env': 'A', 'key.pem': 'K' });
    writeFileSync(join(repo, '.gitignore'), '.env\nkey.pem\n');
    const made = await make(repo);
    assert.deepEqual(more(made), ['.env']);
    assert.match(made.note, /^1 of the 2 files .* does not ignore them/);
  });

  test('copies nothing above the limits', async () => {
    const repo = repository(['*.env'], ['*.env'], { 'a.env': '12345', 'b.env': '12345' }), run = runner({ dataFolder: data });
    const into = async limits => { const { worktree } = (await make(repository(['*.env'], undefined))); return [await copyIncluded(run, repo, worktree.path, limits), more({ worktree })]; };
    const mb = 1024 * 1024;
    assert.deepEqual(await into({ files: 1, bytes: mb }), ['Nothing that .worktreeinclude names was copied: it is more than 1 files or 1 MB.', []]);
    assert.deepEqual((await into({ files: 2, bytes: 9 }))[1], []);
    assert.deepEqual(await into({ files: 2, bytes: 10 }), [undefined, ['a.env', 'b.env']]);
  });

  test('a copy that fails leaves the worktree, with a note, and nothing that is there is overwritten', { skip: (windows || process.getuid?.() === 0) && 'needs file modes' }, async () => {
    const repo = repository(['.env*'], ['.env*'], { '.env': 'A', '.env.local': 'B' });
    chmodSync(join(repo, '.env'), 0);
    const made = await make(repo);
    assert.deepEqual(more(made), ['.env.local']);
    assert.equal(made.note, '1 of the 2 files that .worktreeinclude names could not be copied.');
    writeFileSync(join(made.worktree.path, '.env.local'), 'mine');
    assert.match(await copyIncluded(runner({ dataFolder: data }), repo, made.worktree.path), /^1 of the 2/);
    assert.equal(readFileSync(join(made.worktree.path, '.env.local'), 'utf8'), 'mine');
  });

  test('git that fails gives a note and the worktree', async () => {
    const repo = repository(['.env'], ['.env'], { '.env': 'A' }), path = join(root, 'plain');
    mkdirSync(path, { recursive: true });
    await assert.rejects(copyIncluded(runner({ dataFolder: data }), repo, path));
    const program = join(root, 'git-without-check');
    if (windows) return;
    writeFileSync(program, '#!/bin/sh\ncase " $* " in *" check-ignore "*) echo "fatal: broken" >&2; exit 128;; esac\nexec git "$@"\n');
    chmodSync(program, 0o755);
    const made = await new GitWorktrees({ dataFolder: data, git: () => program }).create({ agent: '00000000-0000-4000-8000-999999999999', name: 'x', project: repo });
    assert.deepEqual(more(made), []);
    assert.equal(made.note, 'The files that .worktreeinclude names could not be copied: git could not compare them: fatal: broken');
  });

  test('an unused worktree with copied files is still removed', async () => {
    const made = await make(repository(['.env'], ['.env'], { '.env': 'A', 'packages/web/.env': 'B' }));
    assert.equal(more(made).length, 2);
    assert.deepEqual(await worktrees().remove(made.worktree), { kept: false });
    assert.equal(existsSync(made.worktree.path), false);
  });

  test('which lines lead into a folder that is ignored as a whole', () => {
    const yes = [['node_modules', 'node_modules'], ['node_modules/', 'packages/web/node_modules'], ['**/node_modules/x', 'a/node_modules'], ['vendor/**/config.json', 'vendor'], ['/vendor/a', 'vendor'],
      ['a/**/x', 'a/b/vendor'], ['.env*', '.env.d'], ['*', 'vendor'], ['a', 'a/b'], ['a/b', 'a/b/c'], ['a[bc]?', 'abd'], ['x\\ y', 'x y']];
    const no = [['.env*', 'node_modules'], ['**/config.json', 'vendor'], ['**/x/vendor', 'vendor'], ['config/x', 'vendor'], ['a/c/**', 'a/b'], ['a.c', 'abc'], ['a[!b]c', 'abc'], ['[', 'vendor']];
    for (const [line, folder] of yes) assert.equal(reaches(line, folder), true, `${line} in ${folder}`);
    for (const [line, folder] of no) assert.equal(reaches(line, folder), false, `${line} in ${folder}`);
  });
});
