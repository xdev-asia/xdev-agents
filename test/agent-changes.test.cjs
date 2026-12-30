// What an agent changed and the merge of it (src/daemon/agent-changes.ts) with the real git: looking leaves no trace, and a merge is made
// as a whole or not at all.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, lstatSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test, describe, before, after } = require('node:test');
const { WorktreeChanges } = require('../dist/daemon/agent-changes.js');
const { AgentsError, limits } = require('../dist/daemon/agent-types.js');
const { CommandRuns } = require('../dist/daemon/command-runs.js');
const { DaemonProjects } = require('../dist/daemon/projects.js');
const { GitWorktrees } = require('../dist/daemon/worktrees.js');

const windows = process.platform === 'win32';
const saved = { ...process.env };
let root, count = 0;

const git = (folder, ...args) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const refused = (status, message) => error => error instanceof AgentsError && error.status === status && message.test(error.message);
const lines = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => `line ${from + index}\n`).join('');

/** A project with one commit and the agent `web` in a worktree of it; `work` is its folder and `state` what it is doing. */
async function shop(options = {}) {
  const place = join(root, `shop-${++count}`), data = join(place, 'data'), project = join(place, 'project');
  mkdirSync(join(project, 'packages', 'web'), { recursive: true });
  git(project, 'init', '-q');
  for (const [name, text] of Object.entries({ 'a.txt': lines(1, 20), 'long.txt': lines(1, 40), 'gone.txt': 'gone\n', '.gitignore': '.env*\nignored/\n', 'packages/web/index.js': '1;\n' })) writeFileSync(join(project, name), text);
  git(project, 'add', '.');
  git(project, 'commit', '-qm', 'first');
  const id = `agent-${count}`, inner = options.inner ? join(project, 'packages', 'web') : project;
  const { worktree, folder } = await new GitWorktrees({ dataFolder: data }).create({ agent: id, name: 'web', project: inner });
  const agent = { id, name: 'web', project: inner, folder, worktree }, shown = { state: 'idle', since: 0 };
  const projects = new DaemonProjects({ dataFolder: data }), runs = new CommandRuns({ dataFolder: data, log() {}, graceMs: 300 });
  const sender = { paused: false, busy: false, pauses: 0, pause() { if (sender.busy) return false; sender.pauses++; return sender.paused = true; }, resume() { sender.paused = false; } };
  const changes = new WorktreeChanges({
    dataFolder: data, agents: { find: known => (known === id ? agent : undefined), status: () => shown }, projects, runs, sender, refresh: () => options.refresh?.(), log() {}, ...options.changes
  });
  const over = async () => { while (runs.active(id)) await new Promise(done => setTimeout(done, 5)); };
  return {
    projects, runs, sender, over,
    /** Sets these checks in the project, which is trusted then. */
    async checks(...commands) {
      await projects.add({ path: inner });
      await projects.trust({ path: inner, trusted: true });
      await projects.setCommands({ path: inner, setup: [], checks: commands });
    },
    /** Runs them, and gives what the page sees then. `during` comes while the last one waits for it. */
    async check(during) {
      await changes.check({ agent: id });
      await during?.();
      await over();
      return (await changes.changes({ agent: id })).changes;
    },
    place, data, project, work: worktree.path, agent, shown, changes,
    look: async () => (await changes.changes({ agent: id })).changes,
    text: async path => (await changes.file({ agent: id, path })).file,
    merge: async (tip, more = {}) => changes.merge({ agent: id, tip: tip ?? git(worktree.path, 'rev-parse', 'HEAD'), ...more }),
    write: (name, text, where = worktree.path) => { mkdirSync(dirname(join(where, name)), { recursive: true }); writeFileSync(join(where, name), text); },
    commit: (message = 'more', where = worktree.path) => { git(where, 'add', '-A'); git(where, 'commit', '-qm', message); return git(where, 'rev-parse', 'HEAD'); },
    /** Everything of the project that a merge could have touched. */
    traces: () => [git(project, 'rev-parse', 'HEAD'), git(project, 'status', '--porcelain', '--branch', '--ignored'), git(project, 'for-each-ref'), git(project, 'stash', 'list'), readFileSync(join(project, 'a.txt'), 'utf8')]
  };
}

before(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-changes-')));
  // Settings that a person may have, and that change what git writes or how it merges.
  writeFileSync(join(root, 'gitconfig'), `[user]
\tname = T
\temail = t@example.invalid
[init]
\tdefaultBranch = main
[core]
\tautocrlf = false
[color]
\tui = always
[diff]
\trenames = copies
\tsubmodule = log
\tnoprefix = true
\texternal = no-such-program
[status]
\tshowUntrackedFiles = no
[merge]
\tff = only
[rerere]
\tenabled = true
\tautoupdate = true
`);
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
});

after(() => {
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('the changes', () => {
  test('are none at the beginning, and there is nothing to merge', async () => {
    const { look, work } = await shop();
    assert.deepEqual(await look(), {
      branch: 'xdev/agent/web', into: 'main', tip: git(work, 'rev-parse', 'HEAD'), files: [], total: { files: 0, added: 0, removed: 0 },
      noMerge: { why: 'nothing', text: 'web has no commit that main does not have.' }, checks: { commands: [] }
    });
  });

  test('hold what is committed and what is not: changed, new, deleted, renamed and binary files, and none that git ignores', async () => {
    const { look, text, work, write, commit } = await shop();
    write('a.txt', lines(1, 20).replace('line 10\n', 'line ten\nline ten and a half\n'));
    write('new.txt', 'one\ntwo\n');
    commit();
    unlinkSync(join(work, 'gone.txt'));
    renameSync(join(work, 'long.txt'), join(work, 'longer.txt'));
    appendFileSync(join(work, 'longer.txt'), 'line 41\n');
    write('picture.bin', 'x\0y');
    write('not staged.txt', 'three\n');
    write('.env', 'SECRET=1\n');
    write('ignored/file.txt', 'no\n');
    const found = await look();
    assert.deepEqual(found.files, [
      { path: 'a.txt', kind: 'changed', added: 2, removed: 1 },
      { path: 'gone.txt', kind: 'deleted', added: 0, removed: 1 },
      { path: 'longer.txt', kind: 'renamed', from: 'long.txt', added: 1, removed: 0 },
      { path: 'new.txt', kind: 'added', added: 2, removed: 0 },
      { path: 'not staged.txt', kind: 'added', added: 1, removed: 0 },
      { path: 'picture.bin', kind: 'added', binary: true }
    ]);
    assert.deepEqual(found.total, { files: 6, added: 6, removed: 2 });
    assert.equal(found.uncommitted, true);
    assert.deepEqual(found.noMerge, { why: 'commit', text: 'web has work that is not committed.' });
    assert.deepEqual(await text('a.txt'), { path: 'a.txt', text: '@@ -7,7 +7,8 @@ line 6\n line 7\n line 8\n line 9\n-line 10\n+line ten\n+line ten and a half\n line 11\n line 12\n line 13' });
    assert.deepEqual(await text('longer.txt'), { path: 'longer.txt', text: '@@ -38,3 +38,4 @@ line 37\n line 38\n line 39\n line 40\n+line 41' });
    assert.deepEqual(await text('not staged.txt'), { path: 'not staged.txt', text: '@@ -0,0 +1 @@\n+three' });
    assert.deepEqual(await text('gone.txt'), { path: 'gone.txt', text: '@@ -1 +0,0 @@\n-gone' });
    assert.deepEqual(await text('picture.bin'), { path: 'picture.bin', text: '', binary: true });
  });

  test('looking leaves the worktree, its index and the data folder as they were, also when several look at once', async () => {
    const { look, text, work, write, data } = await shop();
    write('a.txt', 'other\n');
    git(work, 'add', 'a.txt');
    write('new.txt', 'new\n');
    write('gone.txt', 'here\n');
    const index = join(git(work, 'rev-parse', '--absolute-git-dir'), 'index');
    const seen = () => [readFileSync(index).toString('base64'), statSync(index).mtimeMs, git(work, '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'), readdirSync(join(data, 'worktrees'))];
    const first = seen();
    const answers = await Promise.all([look(), text('new.txt'), look(), text('a.txt'), look()]);
    assert.deepEqual(seen(), first);
    assert.deepEqual(answers[0], answers[2]);
    assert.deepEqual(answers[0], answers[4]);
    assert.deepEqual([answers[0].files.length, answers[1].text], [3, '@@ -0,0 +1 @@\n+new']);
  });

  test('a file that was changed in the moment the index was written is seen, as git itself sees it', async () => {
    const { look, work, project, write } = await shop();
    git(project, 'config', 'core.trustctime', 'false');
    const file = join(work, 'a.txt'), index = join(git(work, 'rev-parse', '--absolute-git-dir'), 'index'), moment = new Date(1_700_000_000_000);
    utimesSync(file, moment, moment);
    git(work, 'update-index', '--refresh');
    // As long as before and as old as the index says: only the age of the index tells that it has to be read.
    write('a.txt', lines(1, 20).replace('line 7', 'LINE 7'));
    for (const path of [file, index]) utimesSync(path, moment, moment);
    const { files, uncommitted } = await look();
    assert.deepEqual([files, uncommitted], [[{ path: 'a.txt', kind: 'changed', added: 1, removed: 1 }], true]);
  });

  test('a file with any name is found and shown, and only a file of the list', async () => {
    const { look, text, write, commit } = await shop();
    const strange = ['Giỏ hàng.txt', '<img src=x onerror=alert(1)>.txt', ':(top)a.txt', '-- --output=x', ...(windows ? [] : ['two\nlines\tand "quotes".txt', '*'])].filter(name => !windows || !/[<>:*]/.test(name));
    for (const name of strange) write(name, `${name.length}\n`);
    write('other.txt', 'other\n');
    commit();
    assert.deepEqual((await look()).files.map(file => file.path).sort(), [...strange, 'other.txt'].sort());
    for (const name of strange) assert.deepEqual(await text(name), { path: name, text: `@@ -0,0 +1 @@\n+${name.length}` });
    for (const path of ['a.txt', '../project/a.txt', '/etc/passwd', '--output=/tmp/x', '.', '', undefined, 5, { path: 'other.txt' }]) await assert.rejects(text(path), refused(404, /not among the changes/));
  });

  test('a renamed file with a strange name keeps its lines', { skip: windows && 'Windows has no such names' }, async () => {
    const { look, work } = await shop();
    renameSync(join(work, 'long.txt'), join(work, '\tnew\nname'));
    assert.deepEqual((await look()).files, [{ path: '\tnew\nname', kind: 'renamed', from: 'long.txt', added: 0, removed: 0 }]);
  });

  test('a text that is too long is cut at the end of a line, and a list that is too long after its first files', async () => {
    const { look, text, write } = await shop();
    write('a big one.txt', `${'0123456789'.repeat(9)}\n`.repeat(30_000));
    for (let number = 0; number < limits.changedFiles; number++) write(`many/${number}.txt`, '1\n');
    const { files, total } = await look();
    assert.deepEqual([files.length, total], [limits.changedFiles, { files: limits.changedFiles + 1, added: 30_000 + limits.changedFiles, removed: 0 }]);
    const { text: shown, cut } = await text('a big one.txt');
    assert.equal(cut, true);
    assert.ok(shown.length > limits.changesText * 0.9 && shown.length <= limits.changesText);
    assert.match(shown, /^@@ -0,0 \+1,30000 @@\n(\+(0123456789){9}\n)+\+(0123456789){9}$/);
  });

  test('count from where the branches parted, not from what came to the project since', async () => {
    const { look, project, write, commit } = await shop();
    write('new.txt', 'new\n');
    commit();
    write('mine.txt', 'mine\n', project);
    commit('mine', project);
    const { files, noMerge } = await look();
    assert.deepEqual([files.map(file => file.path), noMerge], [['new.txt'], undefined]);
  });

  test('another repository in the worktree is named, with a commit in it or without one', async () => {
    const { look, text, work, write, commit } = await shop();
    for (const name of ['empty', 'full']) { mkdirSync(join(work, 'clones', name), { recursive: true }); git(join(work, 'clones', name), 'init', '-q'); write(`clones/${name}/file.txt`, '1\n'); }
    commit('inside', join(work, 'clones', 'full'));
    write('new.txt', 'new\n');
    const { files } = await look();
    assert.deepEqual(files, [{ path: 'new.txt', kind: 'added', added: 1, removed: 0 }, { path: 'clones/empty/', kind: 'added' }, { path: 'clones/full/', kind: 'added' }]);
    assert.equal((await text('clones/full/')).text, '');
  });

  test('a submodule shows its commits, and work in it that is not committed', async () => {
    const { look, text, project, work, write, commit, merge, place } = await shop();
    const library = join(place, 'library');
    mkdirSync(library);
    git(library, 'init', '-q');
    write('file.txt', '1\n', library);
    commit('library', library);
    git(work, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library, 'library');
    commit('with a library');
    let found = await look();
    assert.deepEqual([found.files.map(file => file.path), found.noMerge], [['.gitmodules', 'library'], undefined]);
    assert.match((await text('library')).text, /^@@ -0,0 \+1 @@\n\+Subproject commit [0-9a-f]{40}$/);
    write('library/built.txt', 'not looked at\n');
    assert.equal((await look()).uncommitted, undefined);
    write('library/file.txt', '2\n');
    found = await look();
    assert.deepEqual([found.uncommitted, found.noMerge.why], [true, 'commit']);
    git(join(work, 'library'), 'checkout', '-q', '.');
    assert.ok('merged' in await merge());
    assert.equal(git(project, 'status', '--porcelain'), '');
  });

  test('are only there for an agent with a worktree that is still there', async () => {
    const { agent, changes, work, look, text, merge } = await shop();
    for (const id of ['other', undefined, 7]) await assert.rejects(changes.changes({ agent: id }), refused(404, /No such agent/));
    const tip = git(work, 'rev-parse', 'HEAD');
    rmSync(join(work, '.git'));
    // The data folder of this test is in no repository, but that of a person may be.
    git(root, 'init', '-q');
    try { git(root, 'commit', '-q', '--allow-empty', '-m', 'outer'); await assert.rejects(look(), refused(409, /worktree of web is not there any more/)); } finally { rmSync(join(root, '.git'), { recursive: true, force: true }); }
    rmSync(work, { recursive: true, force: true });
    for (const ask of [look, () => text('a.txt'), () => merge(tip)]) await assert.rejects(ask(), refused(409, /worktree of web is not there any more/));
    delete agent.worktree;
    for (const ask of [look, () => text('a.txt'), () => merge(tip)]) await assert.rejects(ask(), refused(409, /works in the folder of the project/));
  });

  test('a git that is not there or does not answer is said so', { skip: windows && 'the stand-in is a shell script' }, async () => {
    const slow = join(root, 'slow-git');
    writeFileSync(slow, '#!/bin/sh\nexec sleep 20\n');
    chmodSync(slow, 0o755);
    await assert.rejects((await shop({ changes: { git: () => slow, lookMs: 200 } })).look(), refused(504, /changes of web: git did not answer in time/));
    await assert.rejects((await shop({ changes: { git: () => join(root, 'no-git') } })).look(), refused(409, /git was not found/));
  });
});

describe('the merge', () => {
  test('makes one merge commit in the project, in the words of git, and leaves the branch and the worktree', async () => {
    const { look, merge, project, work, write, commit } = await shop();
    write('new.txt', 'new\n');
    const tip = commit(), mine = git(project, 'rev-parse', 'HEAD');
    assert.equal((await look()).noMerge, undefined);
    const { merged } = await merge((await look()).tip, { into: 'main' });
    assert.deepEqual(merged, { commit: git(project, 'rev-parse', 'HEAD'), into: 'main' });
    assert.equal(git(project, 'show', '-s', '--format=%P|%s|%an', 'HEAD'), `${mine} ${tip}|Merge branch 'xdev/agent/web'|T`);
    assert.equal(readFileSync(join(project, 'new.txt'), 'utf8'), 'new\n');
    assert.equal(git(project, 'status', '--porcelain'), '');
    assert.deepEqual([git(work, 'rev-parse', 'xdev/agent/web'), git(work, 'symbolic-ref', 'HEAD')], [tip, 'refs/heads/xdev/agent/web']);
    const { files, noMerge } = await look();
    assert.deepEqual([files, noMerge.why], [[], 'nothing']);
    await assert.rejects(merge(), refused(409, /no commit that main does not have/));
    // The next work of the agent is only that.
    write('second.txt', '2\n');
    assert.deepEqual((await look()).files.map(file => file.path), ['second.txt']);
  });

  test('goes into the branch of the project\'s own folder, for a project that is a folder in the repository or a worktree', async () => {
    const { merge, project, write, commit } = await shop({ inner: true });
    write('packages/web/index.js', '2;\n');
    commit();
    git(project, 'switch', '-qc', 'release');
    assert.equal((await merge()).merged.into, 'release');
    assert.equal(git(project, 'log', '-1', '--format=%s'), 'Merge branch \'xdev/agent/web\' into release');
    assert.equal(readFileSync(join(project, 'packages', 'web', 'index.js'), 'utf8'), '2;\n');

    const other = await shop();
    git(other.project, 'worktree', 'add', '-q', '-b', 'side', join(other.place, 'side'));
    other.agent.project = join(other.place, 'side');
    other.write('new.txt', 'new\n');
    other.commit();
    const main = git(other.project, 'rev-parse', 'main');
    assert.equal((await other.merge()).merged.into, 'side');
    assert.deepEqual([git(other.project, 'rev-parse', 'main'), existsSync(join(other.place, 'side', 'new.txt')), existsSync(join(other.project, 'new.txt'))], [main, true, false]);
  });

  test('a conflict is taken back and its files are named; the agent can solve it on its branch', async () => {
    const { merge, look, project, work, write, commit, traces } = await shop();
    write('a.txt', 'of the agent\n');
    write('new.txt', 'new\n');
    commit();
    write('a.txt', 'of the person\n', project);
    commit('mine', project);
    write('notes.txt', 'of the person, in no commit\n', project);
    // Git makes it at a commit, for the setting of this test.
    const first = traces(), solved = join(project, '.git', 'rr-cache');
    assert.deepEqual(readdirSync(solved), []);
    // Twice: git must not remember anything of the first time.
    for (let time = 0; time < 2; time++) assert.deepEqual(await merge(), { conflict: { files: ['a.txt'], branch: 'xdev/agent/web', into: 'main' } });
    assert.deepEqual(traces(), first);
    assert.deepEqual([existsSync(join(project, 'new.txt')), existsSync(join(project, '.git', 'MERGE_HEAD')), readdirSync(solved)], [false, false, []]);
    assert.throws(() => git(work, '-c', 'merge.ff=true', 'merge', '-q', 'main'));
    assert.equal((await look()).noMerge.why, 'commit');
    write('a.txt', 'of both\n');
    commit('solved');
    assert.ok('merged' in await merge());
    assert.equal(readFileSync(join(project, 'a.txt'), 'utf8'), 'of both\n');
  });

  test('is refused, with the reason that the changes show, while something is in its way', async () => {
    const { merge, look, project, work, write, commit, shown, traces } = await shop();
    write('new.txt', 'new\n');
    commit();
    const refusal = async (why, message, first = traces()) => {
      const { noMerge } = await look();
      assert.deepEqual([noMerge?.why, message.test(noMerge?.text)], [why, true], noMerge?.text);
      await assert.rejects(merge(), error => error instanceof AgentsError && error.status === 409 && error.message === noMerge.text);
      assert.deepEqual(traces(), first);
    };

    for (const [state, message] of [['working', /is working/], ['needs', /waits for an answer/], ['limit', /its limit/], ['unknown', /not known/]]) { shown.state = state; await refusal('works', message); }
    // What the agent does comes first, then its own work, then the project.
    write('a.txt', 'more\n');
    write('a.txt', 'mine\n', project);
    await refusal('works', /not known/);
    shown.state = 'stopped';
    await refusal('commit', /not committed/);
    git(work, 'checkout', '-q', '.');
    git(work, 'checkout', '-q', '--detach');
    await refusal('commit', /on no branch/);
    git(work, 'checkout', '-q', 'xdev/agent/web');

    await refusal('project', /changes that are not committed/);
    git(project, 'add', 'a.txt');
    await refusal('project', /changes that are not committed/);
    git(project, 'reset', '-q', '--hard');
    git(project, 'checkout', '-q', '--detach');
    await refusal('project', /on no branch/);
    git(project, 'checkout', '-q', 'main');
    git(project, 'checkout', '-qb', 'other');
    write('a.txt', 'x\n', project);
    commit('x', project);
    git(project, 'checkout', '-q', 'main');
    write('a.txt', 'y\n', project);
    commit('y', project);
    assert.throws(() => git(project, '-c', 'merge.ff=true', 'merge', '-q', 'other'));
    await refusal('project', /A merge is not finished/);
    git(project, 'merge', '--abort');
    assert.throws(() => git(project, 'cherry-pick', 'other'));
    await refusal('project', /A cherry-pick is not finished/);
    git(project, 'cherry-pick', '--abort');
    assert.equal((await look()).noMerge, undefined);
  });

  test('takes only what was looked at, and goes only where the person was told', async () => {
    const { merge, look, project, write, commit, traces } = await shop();
    write('new.txt', 'new\n');
    commit();
    const { tip } = await look();
    write('later.txt', 'later\n');
    commit();
    const first = traces();
    await assert.rejects(merge(tip), refused(409, /another commit since/));
    await assert.rejects(merge(undefined, { into: 'release' }), refused(409, /on the branch main now/));
    for (const wrong of [5, '', 'HEAD', 'xdev/agent/web', '--abort', tip.slice(1)]) await assert.rejects(merge(wrong), refused(400, /tip/));
    assert.deepEqual(traces(), first);
    assert.ok('merged' in await merge());
    assert.ok(existsSync(join(project, 'later.txt')));
  });

  test('a file of the person that is in no commit is never replaced, also not one that git ignores', async () => {
    const { merge, look, project, work, write, commit, traces } = await shop();
    write('.env', 'OF=agent\n');
    write('notes/today.txt', 'of the agent\n');
    git(work, 'add', '-f', '.env');
    commit();
    write('.env', 'OF=person\n', project);
    for (const [file, message] of [['.env', /in no commit: \.env\. Move it away/], ['notes', /in no commit: notes\/today\.txt/]]) {
      if (file === 'notes') { rmSync(join(project, '.env')); write('notes', 'a file where the agent has a folder\n', project); }
      const first = traces();
      assert.match((await look()).noMerge.text, message);
      await assert.rejects(merge(), refused(409, message));
      assert.deepEqual(traces(), first);
      if (file === '.env') assert.equal(readFileSync(join(project, '.env'), 'utf8'), 'OF=person\n');
    }
    rmSync(join(project, 'notes'));
    assert.ok('merged' in await merge());
  });

  test('a link of the person that git ignores, where the agent has a folder, is never replaced either', { skip: windows && 'a link needs a right there' }, async () => {
    const { merge, look, project, write, commit } = await shop();
    write('cache/list.txt', 'of the agent\n');
    commit();
    mkdirSync(join(project, '..', 'elsewhere'));
    symlinkSync(join(project, '..', 'elsewhere'), join(project, 'cache'));
    appendFileSync(join(project, '.git', 'info', 'exclude'), 'cache\n');
    assert.match((await look()).noMerge?.text ?? 'it can be merged', /in no commit: cache\/list\.txt/);
    await assert.rejects(merge(), refused(409, /in no commit: cache\/list\.txt/));
    assert.ok(lstatSync(join(project, 'cache')).isSymbolicLink());
  });

  test('a file in place of a folder, and a folder in place of a file, are merged', async () => {
    const { merge, project, work, write, commit } = await shop();
    rmSync(join(work, 'packages'), { recursive: true });
    write('packages', 'now a file\n');
    unlinkSync(join(work, 'gone.txt'));
    write('gone.txt/inside.txt', 'now a folder\n');
    commit();
    assert.ok('merged' in await merge());
    assert.deepEqual([readFileSync(join(project, 'packages'), 'utf8'), readFileSync(join(project, 'gone.txt', 'inside.txt'), 'utf8')], ['now a file\n', 'now a folder\n']);
  });

  test('a merge that fails for another reason leaves the project as it was, and the reason is told', { skip: windows && 'the stand-ins are shell scripts' }, async () => {
    const { merge, project, write, commit, traces } = await shop({ changes: { filesMs: 1_500 } });
    write('new.txt', 'new\n');
    commit();
    const first = traces(), key = join(root, 'key'), settings = join(project, '.git', 'config'), before = readFileSync(settings, 'utf8');
    // One that asks for a password nobody types, and one that says no.
    for (const [script, status, message] of [['exec sleep 20', 504, /The merge was not made: git did not answer in time/], ['echo no >&2; exit 1', 409, /The merge was not made: .*(sign|gpg)/]]) {
      writeFileSync(key, `#!/bin/sh\n${script}\n`);
      chmodSync(key, 0o755);
      git(project, 'config', 'commit.gpgSign', 'true');
      git(project, 'config', 'gpg.program', key);
      await assert.rejects(merge(), refused(status, message));
      writeFileSync(settings, before);
      assert.deepEqual(traces(), first);
      assert.equal(existsSync(join(project, '.git', 'MERGE_HEAD')), false);
    }
    process.env.GIT_CONFIG_GLOBAL = join(root, 'nobody');
    writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tuseConfigOnly = true\n');
    try { await assert.rejects(merge(), refused(409, /The merge was not made: .*(email|name)/)); } finally { process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig'); }
    assert.deepEqual(traces(), first);
    writeFileSync(join(project, '.git', 'index.lock'), '');
    await assert.rejects(merge(), refused(409, /The merge was not made: .*index\.lock/));
    rmSync(join(project, '.git', 'index.lock'));
    assert.deepEqual(traces(), first);
    assert.ok('merged' in await merge());
  });

  test('says so when the folder could not be brought back', { skip: windows && 'the stand-in is a shell script' }, async () => {
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), broken = join(root, 'broken-git');
    writeFileSync(broken, `#!/bin/sh\nfor word; do [ "$word" = --abort ] && exit 1; done\nexec "${real}" "$@"\n`);
    chmodSync(broken, 0o755);
    const { merge, look, project, write, commit } = await shop({ changes: { git: () => broken } });
    write('a.txt', 'of the agent\n');
    commit();
    write('a.txt', 'of the person\n', project);
    commit('mine', project);
    await assert.rejects(merge(), error => refused(500, /not as it was before/)(error) && error.message.includes(project));
    assert.equal((await look()).noMerge.text, 'A merge is not finished in the folder of the project. Finish it or take it back first.');
  });

  test('no hook runs, no setting of the branch changes the merge, and two at once are one', { skip: windows && 'the hook is a shell script' }, async () => {
    const { merge, project, write, commit } = await shop();
    write('new.txt', 'new\n');
    commit();
    git(project, 'config', 'branch.main.mergeOptions', '--squash --no-commit');
    for (const hook of ['pre-merge-commit', 'commit-msg', 'post-merge', 'prepare-commit-msg']) { const file = join(project, '.git', 'hooks', hook); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, `#!/bin/sh\necho ran >> "${join(root, 'hooks')}"\nexit 1\n`); chmodSync(file, 0o755); }
    const both = await Promise.allSettled([merge(), merge()]);
    assert.deepEqual(both.map(({ status }) => status), ['fulfilled', 'rejected']);
    assert.ok(refused(409, /no commit that main does not have/)(both[1].reason));
    assert.equal(git(project, 'rev-list', '--count', '--merges', 'HEAD'), '1');
    assert.equal(existsSync(join(root, 'hooks')), false);
  });

  test('a link in the project that leads elsewhere is not written through', { skip: windows && 'links need a right there' }, async () => {
    const { merge, look, project, write, commit, place } = await shop();
    write('notes/today.txt', 'of the agent\n');
    commit();
    mkdirSync(join(place, 'elsewhere'));
    symlinkSync(join(place, 'elsewhere'), join(project, 'notes'));
    const answer = await merge().catch(error => error);
    assert.ok(answer instanceof AgentsError || 'merged' in answer);
    assert.deepEqual(readdirSync(join(place, 'elsewhere')), []);
    assert.ok(await look());
  });
});

describe('the checks before a merge', { skip: windows }, () => {
  /** A project whose check is the file `ok` in the worktree, with one commit of the agent. */
  async function checked(...commands) {
    const w = await shop();
    await w.checks(...(commands.length ? commands : ['echo first', 'test ! -e bad.txt']));
    w.write('b.txt', 'b\n');
    w.commit();
    return w;
  }
  /** Waits for `<place>/go`, so that a test can do something meanwhile. */
  // Not for ever: a test that fails leaves it behind.
  const slow = 'echo running; n=0; while [ ! -e "$XDEV_AGENTS_PROJECT/../go" ] && [ $n -lt 400 ]; do n=$((n+1)); sleep 0.02; done';
  const running = async w => { for (const end = Date.now() + 5_000; Date.now() < end; await new Promise(done => setTimeout(done, 10))) if (w.runs.output(w.agent.id, 'checks')[0]?.text) return; throw new Error('they do not run'); };
  const go = w => writeFileSync(join(w.place, 'go'), '');

  test('run in the worktree for its last commit, and what they say is there with the changes', async () => {
    const w = await checked('echo first', 'pwd; git rev-parse HEAD'), { checks: before, tip } = await w.look();
    assert.deepEqual(before, { commands: ['echo first', 'pwd; git rev-parse HEAD'] });
    const { checks } = await w.check();
    assert.deepEqual([checks.passed, checks.old, checks.noRun, checks.run.state, checks.run.tip], [true, undefined, undefined, 'passed', tip]);
    assert.equal(w.runs.output(w.agent.id, 'checks')[1].text, `${w.agent.folder}\n${tip}\n`);
    assert.deepEqual([w.sender.pauses > 0, w.sender.paused], [true, false]);
    assert.equal((await w.merge(tip)).merged.into, 'main');
  });

  test('count for one commit and for the commands that are set now', async () => {
    const w = await checked();
    assert.equal((await w.check()).checks.passed, true);
    w.write('c.txt', 'c\n');
    w.commit();
    const { checks } = await w.look();
    assert.deepEqual([checks.passed, checks.run.state], [undefined, 'passed']);
    assert.match(checks.old, /older commit/);
    assert.equal((await w.check()).checks.old, undefined);
    await w.checks('echo another');
    assert.deepEqual([(await w.look()).checks.passed, /other commands/.test((await w.look()).checks.old)], [undefined, true]);
    await w.checks();
    assert.deepEqual((await w.look()).checks.commands, []);
  });

  test('that passed are no yes to a merge when the project got other commits than the ones that the person was told of', async () => {
    const w = await checked(), { tip } = await w.check();
    w.write('p.txt', 'p\n', w.project);
    w.commit('of another agent', w.project);
    const before = w.traces();
    await assert.rejects(w.merge(tip), refused(409, /main has 1 commit that web does not have.*Look at the changes again/));
    await assert.rejects(w.merge(tip, { behind: 2 }), refused(409, /main has 1 commit/));
    for (const behind of [-1, 1.5, '1']) await assert.rejects(w.merge(tip, { behind }), refused(400, /behind/));
    assert.deepEqual(w.traces(), before);
    assert.ok((await w.merge(tip, { behind: 1 })).merged);
  });

  test('that run are there with the changes also when the commands were taken away meanwhile', async () => {
    const w = await checked(slow);
    await w.changes.check({ agent: w.agent.id });
    await running(w);
    await w.checks();
    const { checks } = await w.look();
    assert.deepEqual([checks.commands, checks.run?.state], [[], 'running']);
    await w.changes.stopChecks({ agent: w.agent.id });
    assert.equal((await w.look()).checks.run, undefined);
  });

  test('that failed name the command; a merge then needs the word of the person', async () => {
    const w = await checked();
    w.write('bad.txt', '');
    const tip = w.commit(), { checks } = await w.check();
    assert.deepEqual([checks.passed, checks.run.state, checks.run.commands.map(({ state, code }) => [state, code])], [undefined, 'failed', [['passed', 0], ['failed', 1]]]);
    await assert.rejects(w.merge(tip), refused(409, /checks did not pass for this commit/));
    await assert.rejects(w.merge(tip, { anyway: 'yes' }), refused(400, /anyway/));
    assert.ok((await w.merge(tip, { anyway: true })).merged);
  });

  test('that did not run, or whose commands cannot be read, are no yes to a merge', async () => {
    const w = await checked(), before = w.traces();
    await assert.rejects(w.merge(), refused(409, /checks did not pass/));
    writeFileSync(join(w.data, 'commands.json'), '{');
    const { checks } = await w.look();
    assert.deepEqual([checks.commands, /cannot be read/.test(checks.problem)], [[], true]);
    await assert.rejects(w.merge(), refused(409, /checks did not pass/));
    await assert.rejects(w.changes.check({ agent: w.agent.id }), error => error.status === 409 && /cannot be read/.test(error.message));
    assert.deepEqual(w.traces(), before);
    assert.ok((await w.merge(undefined, { anyway: true })).merged);
  });

  test('do not begin while the agent works, with work that is not committed, without trust or commands, or while a message is on its way', async () => {
    const w = await checked(), check = () => w.changes.check({ agent: w.agent.id });
    for (const state of ['working', 'needs', 'limit', 'unknown']) {
      w.shown.state = state;
      await assert.rejects(check(), refused(409, /web/), state);
      assert.match((await w.look()).checks.noRun, /web/, state);
    }
    w.shown.state = 'stopped';
    w.sender.busy = true;
    await assert.rejects(check(), refused(409, /message .* on its way/));
    w.sender.busy = false;
    w.write('new.txt', 'x');
    await assert.rejects(check(), refused(409, /not committed/));
    assert.match((await w.look()).checks.noRun, /not committed/);
    w.commit();
    await w.projects.trust({ path: w.project, trusted: false });
    await assert.rejects(check(), refused(403, /Trust this project/));
    assert.match((await w.look()).checks.noRun, /Trust this project/);
    await w.checks();
    await assert.rejects(check(), refused(409, /No checks are set/));
    assert.equal(w.runs.last(w.agent.id, 'checks'), undefined, 'nothing ran');
  });

  test('look again when their turn comes: the agent may work by then', async () => {
    const w = await checked(slow), other = '99999999-9999-4999-8999-999999999999';
    const first = w.runs.run({ agent: other, kind: 'checks', folder: w.project, project: w.project, commands: [slow], alone: w.project });
    await w.changes.check({ agent: w.agent.id });
    assert.deepEqual([w.runs.last(w.agent.id, 'checks').state, w.sender.paused], ['waiting', false], 'messages go on until then');
    w.shown.state = 'working';
    go(w);
    await first;
    await w.over();
    w.shown.state = 'idle';
    const { checks } = await w.look();
    assert.deepEqual([checks.run.state, checks.passed, w.sender.paused], ['stopped', undefined, false]);
    assert.match(checks.run.why, /web is working/);
  });

  test('hold the messages for the agent while they run, also when they are stopped', async () => {
    const w = await checked(slow);
    await w.changes.check({ agent: w.agent.id });
    await running(w);
    assert.equal(w.sender.paused, true);
    await assert.rejects(w.changes.check({ agent: w.agent.id }), refused(409, /run already/));
    assert.equal((await w.look()).checks.run.state, 'running');
    await w.changes.stopChecks({ agent: w.agent.id });
    assert.deepEqual([w.sender.paused, (await w.look()).checks.run.state], [false, 'stopped']);
  });

  test('do not count when the agent worked meanwhile, also when only the last look tells it', async () => {
    let found;
    const w = await shop({ refresh: () => found?.() });
    await w.checks(slow);
    w.write('b.txt', 'b\n');
    w.commit();
    const id = w.agent.id;
    const told = await w.check(async () => { await running(w); w.changes.event(id, 'UserPromptSubmit'); w.changes.event(id, 'Stop'); go(w); });
    assert.deepEqual([told.checks.run.state, told.checks.passed], ['passed', undefined]);
    assert.match(told.checks.old, /web was started or worked while they ran/);
    assert.equal((await w.check()).checks.passed, true, 'the next ones count');
    assert.match((await w.check(() => { found = () => w.changes.event(id, 'PostToolUse'); })).checks.old, /worked while they ran/);
    found = undefined;
    rmSync(join(w.place, 'go'));
    const started = await w.check(async () => { await running(w); w.shown.state = 'unknown'; w.changes.event(id); w.shown.state = 'idle'; go(w); });
    assert.match(started.checks.old, /started or worked/);
    rmSync(join(w.place, 'go'));
    assert.equal((await w.check(async () => { await running(w); w.changes.event(id, 'Notification'); w.changes.event(id); go(w); })).checks.passed, true, 'an agent that waits did nothing');
  });

  test('do not count when they, or somebody, changed a file that git knows or made a commit', async () => {
    const w = await checked('echo x >> a.txt'), { checks } = await w.check();
    assert.deepEqual([checks.run.state, checks.passed], ['passed', undefined]);
    assert.match(checks.old, /files that are in git were changed/i);
    git(w.work, 'checkout', '-q', '--', 'a.txt');
    await w.checks('mkdir -p ignored; echo x > ignored/report');
    assert.equal((await w.check()).checks.passed, true, 'what git ignores may change');
    await w.checks(slow);
    const committed = await w.check(async () => { await running(w); w.write('d.txt', 'd'); w.commit(); go(w); });
    assert.equal(committed.checks.passed, undefined);
  });

  test('say how many commits of the project the branch does not have; with all of them the merge is what was checked', async () => {
    const w = await checked();
    assert.equal((await w.look()).behind, undefined);
    for (const name of ['p1.txt', 'p2.txt']) { w.write(name, 'p\n', w.project); w.commit(name, w.project); }
    const { behind, checks } = await w.check();
    assert.deepEqual([behind, checks.passed], [2, true]);
    git(w.work, 'merge', '-q', '--no-edit', '--no-ff', 'main');
    const after = await w.check();
    assert.deepEqual([after.behind, after.checks.passed], [undefined, true]);
    const { merged } = await w.merge(after.tip);
    assert.equal(git(w.project, 'rev-parse', `${merged.commit}^{tree}`), git(w.work, 'rev-parse', `${after.checks.run.tip}^{tree}`));
  });

  test('run in the folder of a project that is not the whole repository', async () => {
    const w = await shop({ inner: true });
    await w.checks('test -e index.js && test "$(cd "$XDEV_AGENTS_PROJECT" && pwd)" != "$(pwd)"');
    w.write('b.txt', 'b\n');
    w.commit();
    assert.equal((await w.check()).checks.passed, true);
  });
});
