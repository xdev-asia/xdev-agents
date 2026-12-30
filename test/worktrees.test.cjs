// The worktrees of the agents (src/daemon/worktrees.ts) with the real git: a branch and a folder for each agent, and a removal that
// keeps everything when there is something to lose or something unclear.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe, before, after } = require('node:test');
const { AgentsError } = require('../dist/daemon/agent-types.js');
const { GitWorktrees, branchFor } = require('../dist/daemon/worktrees.js');

const windows = process.platform === 'win32';
let root, data, main, base, count = 0;
const saved = { ...process.env };

const git = (folder, ...args) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const id = () => `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`;
const refused = (status, message) => error => error instanceof AgentsError && error.status === status && message.test(error.message);

/** A repository with one commit: `readme.txt`, `packages/web/index.js`, and `ignored/` and `*.log` ignored. */
function repository(name) {
  const folder = join(root, name);
  mkdirSync(join(folder, 'packages', 'web'), { recursive: true });
  git(folder, 'init', '-q');
  writeFileSync(join(folder, 'readme.txt'), 'one\n');
  writeFileSync(join(folder, 'packages', 'web', 'index.js'), '1;\n');
  writeFileSync(join(folder, '.gitignore'), 'ignored/\n*.log\n');
  git(folder, 'add', '.');
  git(folder, 'commit', '-q', '-m', 'first');
  return folder;
}

before(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-worktrees-')));
  data = join(root, 'data');
  writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = T\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n');
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
  main = repository('main');
  base = git(main, 'rev-parse', 'HEAD');
});
after(() => {
  for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const worktrees = extra => new GitWorktrees({ dataFolder: data, ...extra });
const branches = folder => git(folder, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');

describe('the branch of an agent', () => {
  test('is a readable name that git takes, whatever the agent is called', () => {
    for (const [name, branch] of [
      ['backend', 'backend'], ['Web 2', 'web-2'], ['Đồng bộ giỏ hàng', 'dong-bo-gio-hang'], ['Đồng bộ'.normalize('NFD'), 'dong-bo'],
      ['--force', 'force'], ['../../etc/passwd', 'etc-passwd'], ['a..b.lock', 'a-b-lock'], ['x~^:?*[\\ @{u}', 'x-u'], ['snake_case', 'snake_case'],
      ['決済 担当', '決済-担当'], ['🚀', 'agent'], ['...', 'agent'], ['CON', 'agent-con'], ['a'.repeat(80), 'a'.repeat(50)], [`${'b'.repeat(49)} cc`, 'b'.repeat(49)],
    ]) {
      assert.equal(branchFor(name), `xdev/agent/${branch}`, name);
      git(main, 'check-ref-format', `refs/heads/${branchFor(name)}`);
    }
    assert.ok(Buffer.byteLength(branchFor('𠮷'.repeat(80))) < 240, 'short enough for the name of a file');
  });
});

describe('create', () => {
  test('makes a worktree on a branch of its own from HEAD, with the folder that matches the project', async () => {
    const agent = id();
    const made = await worktrees().create({ agent, name: 'Giỏ hàng', project: join(main, 'packages', 'web') });
    const path = join(data, 'worktrees', agent);
    assert.deepEqual(made, { worktree: { repo: main, path, branch: 'xdev/agent/gio-hang', base }, folder: join(path, 'packages', 'web') });
    assert.equal(readFileSync(join(made.folder, 'index.js'), 'utf8'), '1;\n');
    assert.equal(git(path, 'symbolic-ref', 'HEAD'), 'refs/heads/xdev/agent/gio-hang');
    assert.equal(git(path, 'rev-parse', 'HEAD'), base);
    assert.equal(git(main, 'status', '--porcelain'), '', 'the project is as it was');
    const top = await worktrees().create({ agent: id(), name: 'top', project: main });
    assert.equal(top.folder, top.worktree.path);
  });

  test('agents of one name get different branches, also when they are made at the same time or differ by case only', async () => {
    const made = await Promise.all([1, 2, 3].map(() => worktrees().create({ agent: id(), name: 'Twin', project: main })));
    assert.deepEqual(made.map(m => m.worktree.branch).sort(), ['xdev/agent/twin', 'xdev/agent/twin-2', 'xdev/agent/twin-3']);
    git(main, 'branch', 'xdev/agent/Upper');
    git(main, 'branch', 'xdev/agent/nested/deeper');
    assert.equal((await worktrees().create({ agent: id(), name: 'upper', project: main })).worktree.branch, 'xdev/agent/upper-2');
    assert.equal((await worktrees().create({ agent: id(), name: 'nested', project: main })).worktree.branch, 'xdev/agent/nested-2');
  });

  test('a project that is in no repository has no worktree, with or without git on the computer', async () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    assert.equal(await worktrees().create({ agent: id(), name: 'a', project: plain }), undefined);
    assert.equal(await worktrees({ git: () => { throw new Error('none'); } }).create({ agent: id(), name: 'a', project: plain }), undefined);
  });

  test('says what is wrong: no git, no commit, no files, a folder that is not committed, a bad id, a folder that is there', async () => {
    const add = (project, extra, agent = id()) => worktrees(extra).create({ agent, name: 'a', project });
    await assert.rejects(add(join(main, 'packages'), { git: () => { throw new Error('none'); } }), refused(409, /git was not found/));
    await assert.rejects(add(main, { git: () => join(root, 'no-such-git') }), refused(409, /git was not found/));
    const empty = join(root, 'empty');
    mkdirSync(empty);
    git(empty, 'init', '-q');
    await assert.rejects(add(empty), refused(409, /no commit yet/));
    const bare = join(root, 'bare.git');
    git(root, 'init', '-q', '--bare', bare);
    await assert.rejects(add(bare), refused(409, /no files/));
    await assert.rejects(add(join(main, '.git')), refused(409, /no files/));
    mkdirSync(join(main, 'ignored', 'new'), { recursive: true });
    await assert.rejects(add(join(main, 'ignored', 'new')), refused(409, /not in the last commit/));
    for (const agent of ['', '..', '../x', 'a/b', '-x', 7]) await assert.rejects(add(main, {}, agent), refused(400, /id/), String(agent));
    const agent = id();
    mkdirSync(join(data, 'worktrees', agent), { recursive: true });
    const before = branches(main);
    await assert.rejects(add(main, {}, agent), refused(409, /exists already/));
    assert.deepEqual(branches(main), before, 'no branch stays behind');
  });

  test('a git that is too old or does not answer is said so', { skip: windows && 'the stand-ins are shell scripts' }, async () => {
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const stand = (name, body) => { const file = join(root, name); writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); return () => file; };
    const old = stand('old-git', `case "$*" in *--version*) echo 'git version 2.7.4';; *) exec '${real}' "$@";; esac`);
    await assert.rejects(worktrees({ git: old }).create({ agent: id(), name: 'a', project: main }), refused(409, /2\.17 or newer.*2\.7\.4/));
    const slow = stand('slow-git', 'exec sleep 30');
    await assert.rejects(worktrees({ git: slow, lookMs: 80 }).create({ agent: id(), name: 'a', project: main }), refused(504, /did not answer/));
    const { worktree } = await worktrees().create({ agent: id(), name: 'slow', project: main });
    assert.deepEqual(await worktrees({ git: slow, lookMs: 80, filesMs: 80 }).remove(worktree), { kept: true });
  });

  test('a project that is a worktree itself: the branch begins at its HEAD, and the repository is the main one', async () => {
    const linked = join(root, 'linked');
    git(main, 'worktree', 'add', '-q', '-b', 'feature', linked);
    git(linked, 'commit', '-q', '--allow-empty', '-m', 'second');
    const { worktree } = await worktrees().create({ agent: id(), name: 'on feature', project: linked });
    assert.equal(worktree.repo, main);
    assert.equal(worktree.base, git(linked, 'rev-parse', 'HEAD'));
    git(main, 'worktree', 'remove', linked);
    assert.deepEqual(await worktrees().remove(worktree), { kept: false }, 'also when that worktree is gone');
  });

  test('no hook of the repository runs, and the variables of a git that started the daemon do not lead elsewhere', { skip: windows && 'the hook is a shell script' }, async t => {
    const repo = repository('hooks');
    const hook = (folder, name) => { mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, name), `#!/bin/sh\ntouch '${join(root, 'hook-ran')}'\nexit 1\n`); chmodSync(join(folder, name), 0o755); };
    for (const name of ['post-checkout', 'reference-transaction', 'post-index-change']) { hook(join(repo, '.git', 'hooks'), name); hook(join(repo, '.husky'), name); }
    process.env.GIT_DIR = join(main, '.git');
    t.after(() => { delete process.env.GIT_DIR; });
    for (const configured of [false, true]) {
      delete process.env.GIT_DIR;
      if (configured) git(repo, 'config', 'core.hooksPath', '.husky');
      process.env.GIT_DIR = join(main, '.git');
      const { worktree } = await worktrees().create({ agent: id(), name: 'hooked', project: repo });
      assert.equal(worktree.repo, repo);
      assert.deepEqual(await worktrees().remove(worktree), { kept: false });
    }
    assert.equal(existsSync(join(root, 'hook-ran')), false);
  });

  test('when the files cannot be written, nothing stays behind', async () => {
    const repo = repository('filter');
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=broken\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'attributes');
    git(repo, 'config', 'filter.broken.smudge', 'exit 3');
    git(repo, 'config', 'filter.broken.required', 'true');
    const agent = id();
    await assert.rejects(worktrees().create({ agent, name: 'x', project: repo }), refused(409, /could not make the worktree: .*(filter|readme)/));
    assert.equal(existsSync(join(data, 'worktrees', agent)), false);
    assert.deepEqual(branches(repo), ['main']);
    assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);
  });
});

describe('remove', () => {
  const make = async (project = main) => (await worktrees().create({ agent: id(), name: 'gone', project })).worktree;

  test('takes a worktree without work away: the folder, the branch with its settings, and what git knows of it; ignored files do not count', async () => {
    const worktree = await make();
    mkdirSync(join(worktree.path, 'ignored'));
    writeFileSync(join(worktree.path, 'ignored', 'big.bin'), 'x');
    git(main, 'config', `branch.${worktree.branch}.remote`, 'origin');
    assert.deepEqual(await worktrees().remove(worktree), { kept: false });
    assert.equal(existsSync(worktree.path), false);
    assert.equal(branches(main).includes(worktree.branch), false);
    assert.doesNotMatch(git(main, 'worktree', 'list'), new RegExp(worktree.path.split(/[\\/]/).at(-1)));
    assert.doesNotMatch(readFileSync(join(main, '.git', 'config'), 'utf8'), /xdev\/agent/);
    assert.equal(git(main, 'rev-parse', 'HEAD'), base);
  });

  const work = {
    'a changed file': path => appendFileSync(join(path, 'readme.txt'), 'two\n'),
    'a staged change': path => { appendFileSync(join(path, 'readme.txt'), 'two\n'); git(path, 'add', '.'); },
    'a deleted file': path => rmSync(join(path, 'readme.txt')),
    'a new file': path => writeFileSync(join(path, 'new.txt'), 'x'),
    'a commit': path => git(path, 'commit', '-q', '--allow-empty', '-m', 'work'),
    'another branch checked out': path => git(path, 'switch', '-q', '-c', `other-${count}`),
    'no branch checked out': path => git(path, 'switch', '-q', '--detach'),
    'a lock': path => git(main, 'worktree', 'lock', path),
    'a changed file that git was told not to look at': path => { git(path, 'update-index', '--assume-unchanged', 'readme.txt'); appendFileSync(join(path, 'readme.txt'), 'two\n'); },
    'a changed file that git was told to skip': path => { git(path, 'update-index', '--skip-worktree', 'readme.txt'); appendFileSync(join(path, 'readme.txt'), 'two\n'); },
    'the link to its repository gone': path => rmSync(join(path, '.git')),
    'a repository of its own in place of the link': path => { rmSync(join(path, '.git')); git(path, 'init', '-q'); },
  };
  for (const [what, change] of Object.entries(work)) {
    test(`keeps everything with ${what}`, async () => {
      const worktree = await make();
      change(worktree.path);
      const files = readdirSync(worktree.path), tip = git(main, 'rev-parse', worktree.branch);
      assert.deepEqual(await worktrees().remove(worktree), { kept: true });
      assert.deepEqual(readdirSync(worktree.path), files);
      assert.equal(git(main, 'rev-parse', worktree.branch), tip);
    });
  }

  test('keeps the last trace of a commit: one that the person took off their branch, and one that was made without a branch', async () => {
    const repo = repository('traces'), first = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'second');
    const alone = await make(repo), unused = await make(repo), deleted = await make(repo), second = git(repo, 'rev-parse', 'HEAD');
    for (const { path, branch } of [unused, deleted]) {
      git(path, 'switch', '-q', '--detach');
      git(path, 'commit', '-q', '--allow-empty', '-m', 'without a branch');
      git(path, 'switch', '-q', branch);
    }
    rmSync(deleted.path, { recursive: true, force: true });
    for (const worktree of [unused, deleted]) assert.deepEqual(await worktrees().remove(worktree), { kept: true });
    // With a branch on it the commit is safe.
    git(repo, 'branch', 'found', git(unused.path, 'rev-parse', 'HEAD@{1}'));
    assert.deepEqual(await worktrees().remove(unused), { kept: false });

    git(repo, 'reset', '-q', '--hard', first);
    git(repo, 'branch', '-D', 'found');
    git(repo, 'update-ref', '-d', `refs/heads/${deleted.branch}`);
    assert.deepEqual(await worktrees().remove(alone), { kept: true });
    assert.equal(git(repo, 'for-each-ref', '--format=%(refname:short)', '--contains', second), alone.branch);
    git(repo, 'reset', '-q', '--hard', second);
    assert.deepEqual(await worktrees().remove(alone), { kept: false });
  });

  test('keeps a new file also when the settings of git hide new files', async () => {
    const repo = repository('hidden');
    git(repo, 'config', 'status.showUntrackedFiles', 'no');
    const worktree = await make(repo);
    writeFileSync(join(worktree.path, 'new.txt'), 'x');
    assert.deepEqual(await worktrees().remove(worktree), { kept: true });
    assert.ok(existsSync(join(worktree.path, 'new.txt')));
  });

  test('never touches a path that is not a folder of its own in <data>/worktrees, or a branch that is not an agent\'s', async () => {
    const worktree = await make();
    const outside = join(root, 'outside');
    git(main, 'worktree', 'add', '-q', '-b', 'xdev/agent/outside', outside);
    for (const path of [outside, main, join(data, 'worktrees'), data, join(worktree.path, 'packages'), join(data, 'worktrees', '..', '..', 'outside'), 'relative', '']) {
      assert.deepEqual(await worktrees().remove({ repo: main, path, branch: 'xdev/agent/outside', base }), { kept: true }, path);
    }
    assert.ok(existsSync(join(outside, 'readme.txt')));
    const link = join(data, 'worktrees', id());
    symlinkSync(outside, link, 'junction');
    assert.deepEqual(await worktrees().remove({ repo: main, path: link, branch: 'xdev/agent/outside', base }), { kept: true });
    assert.ok(existsSync(join(outside, 'readme.txt')));
    for (const bad of [{ branch: 'main' }, { branch: '--force' }, { base: 'HEAD' }, { base: '--all' }, { repo: 'relative' }]) {
      assert.deepEqual(await worktrees().remove({ ...worktree, ...bad }), { kept: true }, JSON.stringify(bad));
    }
    assert.ok(branches(main).includes('main') && existsSync(worktree.path));
  });

  test('a folder that a person deleted: the branch goes when it holds nothing, and stays when it holds commits', async () => {
    const empty = await make(), used = await make();
    git(used.path, 'commit', '-q', '--allow-empty', '-m', 'work');
    for (const { path } of [empty, used]) rmSync(path, { recursive: true, force: true });
    assert.deepEqual(await worktrees().remove(empty), { kept: false });
    assert.deepEqual(await worktrees().remove(used), { kept: true });
    assert.deepEqual([empty, used].map(w => branches(main).includes(w.branch)), [false, true]);
    assert.deepEqual(await worktrees().remove(empty), { kept: false }, 'asked again, there is nothing left to keep');
  });

  test('keeps the files when the repository is gone or moved', async () => {
    const repo = repository('moved');
    const worktree = await make(repo);
    renameSync(repo, `${repo}-elsewhere`);
    assert.deepEqual(await worktrees().remove(worktree), { kept: true });
    assert.ok(existsSync(join(worktree.path, 'readme.txt')));
  });
});
