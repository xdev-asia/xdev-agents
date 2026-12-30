// Whether an account is signed in (src/daemon/sign-ins.ts): the question to the CLI with a program in place of Claude Code, how long an
// answer is good for, and what the list of the accounts says. The home folder is a temporary one.
const assert = require('node:assert/strict');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const { DaemonAccounts } = require('../dist/daemon/accounts.js');
const { DaemonSettings } = require('../dist/daemon/settings.js');
const { askClaude, SignIns } = require('../dist/daemon/sign-ins.js');
const { terminalProfileId } = require('../dist/terminal-profiles.js');
const removeFolder = require('./remove-folder.cjs');

const windows = process.platform === 'win32';
const saved = Object.fromEntries(['HOME', 'USERPROFILE', 'ANTHROPIC_API_KEY'].map(name => [name, process.env[name]]));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (done, what) => { for (const end = Date.now() + 5_000; !done(); await sleep(5)) assert.ok(Date.now() < end, `no ${what}`); };
let root, home, data;

before(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-sign-ins-')));
  home = join(root, 'home');
  mkdirSync(home);
  Object.assign(process.env, { HOME: home, USERPROFILE: home, ANTHROPIC_API_KEY: 'of the person' });
});
after(() => {
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  removeFolder(root);
});
let count = 0;
beforeEach(() => { data = join(root, `data-${++count}`); mkdirSync(data); });

/** A program in place of the CLI that runs `body` with what it was started with. It is a shell that waits for the real one, as many are. */
function program(body) {
  const script = join(data, 'cli.cjs'), file = join(data, windows ? 'claude.cmd' : 'claude');
  writeFileSync(script, `const { appendFileSync, existsSync, writeFileSync } = require('node:fs'), { join } = require('node:path'), home = process.env.CLAUDE_CONFIG_DIR, args = process.argv.slice(2);\n${body}`);
  writeFileSync(file, windows ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\n"${process.execPath}" "${script}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

describe('the question to the CLI', () => {
  /** An account with this program as its CLI, and what the program said. */
  async function asked(body, { ms, change = () => {} } = {}) {
    const settings = new DaemonSettings({ dataFolder: data });
    if (body !== undefined) settings.set('claudeExecutable', program(body)); else settings.set('claudeExecutable', join(data, 'none'));
    const accounts = new DaemonAccounts({ dataFolder: data, mediaFolder: data, settings });
    const profile = await accounts.profiles.add('claude', 'Work'), stop = new AbortController();
    await change(profile, stop);
    return askClaude(settings, path => accounts.look(path), ms)(profile, stop.signal);
  }

  test('is asked with the variables of a terminal of the account, outside of any project', async () => {
    const answer = await asked(`writeFileSync(${JSON.stringify(join(root, 'started.json'))}, JSON.stringify({ args, home, key: process.env.ANTHROPIC_API_KEY ?? null, cwd: process.cwd() })); console.log(JSON.stringify({ loggedIn: true, email: 'x' }, null, 2));`);
    assert.equal(answer, true);
    const started = JSON.parse(readFileSync(join(root, 'started.json'), 'utf8'));
    assert.deepEqual([started.args, started.key], [['auth', 'status'], null]);
    assert.equal(join(started.cwd, 'home'), started.home);
  });

  test('"no" comes with the code 1', async () => { assert.equal(await asked('console.log(\'{"loggedIn": false}\'); process.exitCode = 1;'), false); });

  test('anything else is not known', { timeout: 30_000 }, async () => {
    for (const body of ['console.log("Not logged in"); process.exitCode = 1;', 'console.log(\'{"loggedIn": "yes"}\');', 'console.log("null");', 'process.exitCode = 2;', 'console.log("x".repeat(200_000));', undefined]) {
      data = join(root, `data-${++count}`); mkdirSync(data);
      assert.equal(await asked(body), undefined, String(body));
    }
  });

  test('is ended after its time, and when nobody waits for it any more', { timeout: 30_000 }, async () => {
    // What the shell started may outlive it, and holds its output then: the answer does not wait for that.
    const begun = Date.now(), stays = 'setTimeout(() => {}, 8_000);';
    assert.equal(await asked(stays, { ms: 300 }), undefined);
    data = join(root, `data-${++count}`); mkdirSync(data);
    assert.equal(await asked(stays, { change: (_profile, stop) => { setTimeout(() => stop.abort(), 200); } }), undefined);
    assert.ok(Date.now() - begun < 4_000);
  });

  test('is ended with the program that the shell started', { skip: windows && 'taskkill ends the tree there: end-program.test.cjs', timeout: 30_000 }, async () => {
    const file = join(root, 'real'), alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const begun = () => existsSync(file) && Number(readFileSync(file, 'utf8'));
    await asked(`writeFileSync(${JSON.stringify(file)}, String(process.pid)); setTimeout(() => {}, 8_000);`, { change: (_profile, stop) => { void until(begun, 'program').then(() => stop.abort()); } });
    await until(() => !alive(begun()), 'end of the program');
  });

  test('does not run for a folder that is gone: the CLI would make it again', async () => {
    assert.equal(await asked(`writeFileSync(${JSON.stringify(join(root, 'ran'))}, '');`, { change: profile => rmSync(profile.configDir, { recursive: true }) }), undefined);
    assert.equal(existsSync(join(root, 'ran')), false);
  });
});

describe('SignIns', () => {
  const profile = (number, provider = 'claude') => ({ provider, name: 'x', folder: join(root, `${number}`.repeat(8) + '-0000-4000-8000-000000000000'), configDir: root });
  const one = profile(1), first = terminalProfileId(one);
  let answers, asks, clock, changes, signIns, most, busy;
  function make(options = {}) {
    answers = new Map(); asks = []; clock = { now: 1_000_000 }; changes = []; most = busy = 0;
    signIns = new SignIns({
      find: async account => { const found = [1, 2, 3, 4].map(number => profile(number)).find(item => terminalProfileId(item) === account); if (!found) throw new Error('none'); return found; },
      now: () => clock.now, againMs: 20, waitMs: 40, ...options,
      ask: async (of, signal) => {
        asks.push(terminalProfileId(of));
        most = Math.max(most, ++busy);
        try {
          const answer = answers.get(terminalProfileId(of));
          return typeof answer === 'function' ? await answer(signal) : answer;
        } finally { busy--; }
      }
    });
    signIns.onChange = account => changes.push([account, signIns.signedOut(account)]);
  }
  beforeEach(() => make());
  afterEach(() => signIns.dispose());

  test('remembers "yes" for 15 seconds and anything else for 3, and asks once for several who want to know', async () => {
    answers.set(first, true);
    assert.deepEqual(await Promise.all([signIns.of(one), signIns.of(one)]), [true, true]);
    clock.now += 14_000;
    assert.equal(await signIns.of(one), true);
    assert.equal(asks.length, 1);
    clock.now += 2_000;
    answers.set(first, false);
    assert.equal(await signIns.of(one), false);
    clock.now += 2_000;
    await signIns.of(one);
    assert.equal(asks.length, 2);
    clock.now += 2_000;
    answers.set(first, undefined);
    assert.equal(await signIns.of(one), undefined);
    assert.equal(asks.length, 3);
  });

  test('says nothing of Codex and Gemini', async () => {
    assert.equal(await signIns.of(profile(1, 'codex')), undefined);
    signIns.look(terminalProfileId(profile(1, 'gemini')));
    await sleep(10);
    assert.deepEqual(asks, []);
  });

  test('does not wait long: a late answer is there at the next look, two are asked at once, and one that fails is not known', async () => {
    let give;
    for (const number of [1, 2, 3]) answers.set(terminalProfileId(profile(number)), () => new Promise(done => { give ??= done; if (number > 1) done(true); }));
    answers.set(terminalProfileId(profile(4)), () => { throw new Error('no'); });
    assert.deepEqual(await Promise.all([1, 2, 3, 4].map(number => signIns.of(profile(number)))), [undefined, true, true, undefined]);
    assert.equal(most, 2);
    give(true);
    await sleep(5);
    assert.equal(await signIns.of(one), true);
    assert.equal(asks.length, 4);
  });

  test('forgets what is known and what is being asked when a sign-in may change it', async () => {
    let give;
    answers.set(first, () => new Promise(done => { give = done; }));
    const early = signIns.of(one);
    await until(() => give, 'question');
    signIns.forget(first);
    answers.set(first, true);
    assert.equal(await signIns.of(one), true);
    give(false);
    await early;
    await sleep(5);
    assert.equal(await signIns.of(one), true, 'the earlier answer came too late to count');
    signIns.forget(first);
    await signIns.of(one);
    assert.equal(asks.length, 3);
  });

  test('asks again while a running agent is signed out, until it is signed in, and tells each change once', async () => {
    let runs = true;
    signIns.running = account => account === first && runs;
    answers.set(first, false);
    signIns.look(first);
    await until(() => asks.length >= 3, 'more questions');
    assert.deepEqual(changes, [[first, true]]);
    answers.set(first, undefined);
    await until(() => changes.length === 2, 'the end of what is known');
    const so = asks.length;
    await until(() => asks.length > so + 1, 'questions that go on');
    answers.set(first, true);
    await until(() => asks.length && signIns.signedOut(first) === false && busy === 0, 'the sign-in');
    await sleep(60);
    const last = asks.length;
    await sleep(60);
    assert.equal(asks.length, last, 'signed in: nothing more is asked');
    assert.deepEqual(changes, [[first, true], [first, false]]);

    answers.set(first, false);
    signIns.look(first);
    await until(() => signIns.signedOut(first), 'the sign-out');
    runs = false;
    await sleep(60);
    const stopped = asks.length;
    await sleep(60);
    assert.equal(asks.length, stopped, 'no agent runs: nothing more is asked');
  });

  test('ends the question before the account goes, and asks nothing while it does', async () => {
    const order = [];
    answers.set(first, signal => new Promise(done => signal.addEventListener('abort', () => setTimeout(() => { order.push('ended'); done(undefined); }, 10))));
    const asked = signIns.of(one);
    await until(() => asks.length === 1, 'question');
    await signIns.whileGoes(first, async () => { order.push('removed'); assert.equal(await signIns.of(one), undefined); });
    await asked;
    assert.deepEqual([order, asks.length], [['ended', 'removed'], 1]);
    await assert.rejects(signIns.whileGoes(first, async () => { throw new Error('busy'); }), /busy/);
    answers.set(first, true);
    assert.equal(await signIns.of(one), true, 'it is still there');
  });
});

describe('the list of the accounts', () => {
  const state = 'console.log(JSON.stringify({ loggedIn: !existsSync(join(home, "signed-out")) }));';
  /** The accounts with a program in place of the CLI, and terminals that only say what was opened. */
  function accounts(body) {
    const settings = new DaemonSettings({ dataFolder: data }), opened = [];
    settings.set('claudeExecutable', program(`appendFileSync(${JSON.stringify(join(data, 'runs'))}, (home ?? 'standard') + '\\n'); writeFileSync(join(home ?? process.env.HOME, '.claude.json'), '{}'); ${body}`));
    const signIns = new SignIns({ ask: askClaude(settings, path => made.look(path)), find: account => made.find(account) });
    const terminals = { reserveSlot: async () => undefined, closeWhere: async () => 0, open: async options => { opened.push(options); return { id: `t${opened.length}`, name: options.name }; } };
    const made = new DaemonAccounts({ dataFolder: data, mediaFolder: data, settings, terminals, signIns });
    return { made, signIns, runs: () => (existsSync(join(data, 'runs')) ? readFileSync(join(data, 'runs'), 'utf8').trim().split('\n').length : 0) };
  }

  test('says who is signed in, asks again after a sign-in terminal opened and after it closed, and leaves a new account as it was', { timeout: 30_000 }, async () => {
    const { made, signIns, runs } = accounts(state);
    const work = await made.add({ provider: 'claude', name: 'Work' }), home2 = await made.add({ provider: 'claude', name: 'Home' });
    await made.add({ provider: 'codex', name: 'Cx' });
    assert.equal('signedIn' in work, false);
    const file = join((await made.find(work.id)).configDir, 'signed-out');
    writeFileSync(file, '');
    const said = async () => Object.fromEntries((await made.list()).accounts.map(account => [account.name, account.signedIn]));
    assert.deepEqual(await said(), { Cx: undefined, Home: true, Work: false });
    assert.equal(runs(), 2);
    await said();
    assert.equal(runs(), 2);
    const { terminal } = await made.open({ account: work.id, action: 'signIn' });
    assert.equal((await said()).Work, false);
    assert.equal(runs(), 3);
    rmSync(file);
    made.terminalEvent({ type: 'terminal.closed', terminal: 'another', exit: { reason: 'user' } });
    assert.equal((await said()).Work, false);
    made.terminalEvent({ type: 'terminal.closed', terminal: terminal.id, exit: { reason: 'user' } });
    assert.equal((await said()).Work, true);
    assert.equal(runs(), 4);
    assert.deepEqual((await made.list()).accounts.find(account => account.id === home2.id).quota, { windows: [] });
    const { folder } = await made.find(work.id);
    await made.remove({ account: work.id });
    assert.equal(existsSync(folder), false);
    await signIns.dispose();
  });

  test('is there although a CLI does not answer, and offers ~/.claude while no account uses it, without running a program for it', { timeout: 30_000 }, async () => {
    const { made, signIns, runs } = accounts('setInterval(() => {}, 1000);');
    assert.equal('ownSignIn' in await made.list(), false);
    writeFileSync(join(home, '.claude'), '');
    assert.equal('ownSignIn' in await made.list(), false);
    rmSync(join(home, '.claude'));
    mkdirSync(join(home, '.claude'));
    assert.deepEqual(await made.list(), { accounts: [], ownSignIn: true });
    assert.equal(runs(), 0);
    await made.link({ provider: 'claude', name: 'Mine', path: '~/.claude' });
    const begun = Date.now(), { accounts: [mine], ...rest } = await made.list();
    assert.ok(Date.now() - begun < 3_000);
    assert.deepEqual([mine.name, 'signedIn' in mine, rest], ['Mine', false, {}]);
    // The program is ended, not waited for.
    const stopping = Date.now();
    await signIns.dispose();
    assert.ok(Date.now() - stopping < 2_000);
  });
});
