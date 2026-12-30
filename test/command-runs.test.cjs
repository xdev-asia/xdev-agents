// The commands of the projects (src/daemon/command-runs.ts) as real programs: their order and their end, what they get and what is kept of
// them, and that nothing of them stays behind.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe, before, after, afterEach } = require('node:test');
const { AgentsError } = require('../dist/daemon/agent-types.js');
const { CommandRuns, commandEnvironment, plainOutput } = require('../dist/daemon/command-runs.js');
const removeFolder = require('./remove-folder.cjs');

const windows = process.platform === 'win32';
const one = '11111111-1111-4111-8111-111111111111', two = '22222222-2222-4222-8222-222222222222';
const idOf = n => `${one.slice(0, -2)}${String(n).padStart(2, '0')}`;
let root, count = 0, open = [];

const refused = (status, message) => error => error instanceof AgentsError && error.status === status && message.test(error.message);
const wait = ms => new Promise(done => setTimeout(done, ms));
async function until(what, name) {
  for (const end = Date.now() + 8_000; Date.now() < end; await wait(10)) { const found = what(); if (found) return found; }
  throw new Error(`${name} did not come`);
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Runs in folders of their own; `node` gives the command for a script. */
function place(options = {}) {
  const base = join(root, `place-${++count}`), data = options.data ?? join(base, 'data'), folder = join(base, 'work'), log = [], changes = [];
  mkdirSync(folder, { recursive: true });
  const make = more => {
    const runs = new CommandRuns({ dataFolder: data, log: line => log.push(line), graceMs: 400, ...options, ...more });
    runs.onChange = (agent, kind) => changes.push([agent, kind, runs.last(agent, kind)?.state]);
    open.push(runs);
    return runs;
  };
  let scripts = 0;
  const node = text => {
    const file = join(base, `script-${++scripts}.cjs`);
    writeFileSync(file, text);
    return `"${process.execPath}" "${file}"`;
  };
  const runs = make();
  const start = (commands, more) => runs.run({ agent: one, kind: 'checks', folder, project: base, commands, ...more });
  return { base, data, folder, log, changes, make, node, runs, start, files: () => (existsSync(join(data, 'state', 'agent-runs')) ? readdirSync(join(data, 'state', 'agent-runs')).sort() : []) };
}

/** Writes its process id into `file` and stays, with a sign of life beside it; `more` runs first. */
const stays = (file, more = '') => `${more}require('fs').writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => require('fs').appendFileSync(${JSON.stringify(`${file}.beat`)}, '.'), 50);`;
const pidIn = file => until(() => existsSync(file) && Number(readFileSync(file, 'utf8')), `a program that writes ${file}`);

before(() => { root = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-runs-'))); });
afterEach(async () => { await Promise.all(open.map(runs => runs.dispose())); open = []; });
after(() => removeFolder(root));

describe('a run', () => {
  test('runs its commands one after the other in the folder, and keeps what they wrote', async () => {
    const { start, runs, node, folder } = place();
    const first = node('console.log(process.cwd()); require("fs").writeFileSync("made", "1");'), second = node('console.log(require("fs").readFileSync("made", "utf8")); console.error("to the other one");');
    const run = await start([first, second], { tip: 'c1' });
    assert.deepEqual([run.kind, run.state, run.tip, run.commands.map(({ text, state, code }) => [text, state, code])], ['checks', 'passed', 'c1', [[first, 'passed', 0], [second, 'passed', 0]]]);
    assert.ok(run.commands.every(({ at, ms }) => at > 0 && ms >= 0));
    const parts = runs.output(one, 'checks');
    assert.deepEqual(parts[0], { command: first, text: `${folder}\n` });
    assert.deepEqual([parts[1].command, parts[1].text.split('\n').sort()], [second, ['', '1', 'to the other one']]);
    assert.deepEqual(runs.last(one, 'checks'), run);
    assert.deepEqual([runs.last(one, 'setup'), runs.output(one, 'setup'), runs.active(one)], [undefined, [], undefined]);
  });

  test('ends with the first command that fails', async () => {
    const { start, node, changes } = place();
    const run = await start([node('process.exitCode = 3; console.log("no");'), 'echo never']);
    assert.deepEqual([run.state, run.commands.map(({ state, code }) => [state, code])], ['failed', [['failed', 3], ['skipped', undefined]]]);
    assert.deepEqual([changes[0], changes.at(-1)], [[one, 'checks', 'waiting'], [one, 'checks', 'failed']]);
    assert.ok(changes.some(([, , state]) => state === 'running'));
  });

  test('takes a line as the shell does', { skip: windows }, async () => {
    const { start, runs, folder } = place();
    mkdirSync(join(folder, 'web'));
    assert.equal((await start(['cd web && pwd', 'echo "$XDEV_AGENTS_PROJECT" | tr a-z A-Z; false || true'])).state, 'passed');
    assert.equal(runs.output(one, 'checks')[0].text, `${join(folder, 'web')}\n`);
    assert.equal((await start(['no-such-program-here'])).commands[0].code, 127);
    assert.match(runs.output(one, 'checks')[0].text, /no-such-program-here/);
  });

  test('has no input to wait for, knows that nobody watches, and has no key of an account', async () => {
    const { start, runs, node, base } = place(), saved = { ...process.env };
    Object.assign(process.env, { ANTHROPIC_API_KEY: 'secret-1', OPENAI_API_KEY: 'secret-2', GEMINI_API_KEY: 'secret-3', CLAUDE_CONFIG_DIR: '/x', GIT_DIR: '/y', XDEV_AGENTS_EVENT_FILE: '/z', OF_THE_PERSON: 'kept' });
    delete process.env.CI;
    try {
      const names = ['CI', 'XDEV_AGENTS_PROJECT', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'CLAUDE_CONFIG_DIR', 'GIT_DIR', 'XDEV_AGENTS_EVENT_FILE', 'OF_THE_PERSON'];
      const read = node(`let text = ''; process.stdin.on('data', data => text += data).on('end', () => console.log(JSON.stringify([text, ...${JSON.stringify(names)}.map(name => process.env[name] ?? null)])));`);
      assert.equal((await start([read])).state, 'passed');
      assert.deepEqual(JSON.parse(runs.output(one, 'checks')[0].text), ['', '1', base, null, null, null, null, null, null, 'kept']);
      assert.equal(commandEnvironment('/p', { CI: 'false' }).CI, 'false', 'a value that is there stays');
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  });

  test('that cannot begin its commands fails, and says so in the output', async () => {
    const { start, runs, folder } = place();
    const run = await start(['echo 1'], { folder: join(folder, 'gone') });
    assert.deepEqual([run.state, run.commands[0].state, run.commands[0].why], ['failed', 'failed', 'start']);
    assert.match(runs.output(one, 'checks')[0].text, /ENOENT/);
  });

  test('that was refused when its turn came runs nothing, and says why', async () => {
    const { start, folder } = place();
    const run = await start(['echo 1 > made'], { begin: async () => { throw new AgentsError(403, 'Trust this project first.'); } });
    assert.deepEqual([run.state, run.why, run.commands[0].state], ['stopped', 'Trust this project first.', 'skipped']);
    assert.equal(existsSync(join(folder, 'made')), false);
  });

  test('takes what is known when its turn comes, and what is found out at its end before it is told', async () => {
    const { start, changes } = place(), seen = [];
    const run = await start(['echo 1'], {
      begin: () => ({ tip: 'c2' }),
      end: async result => { seen.push(result.state, changes.at(-1)[2]); return 'A file was changed.'; }
    });
    assert.deepEqual([run.state, run.tip, run.spoiled, seen], ['passed', 'c2', 'A file was changed.', ['passed', 'running']]);
    assert.match((await start(['echo 1'], { end: async () => { throw new Error('git is gone'); } })).spoiled, /git is gone/, 'what could not be looked at does not count');
    assert.equal((await start(['echo 1'], { end: async () => undefined })).spoiled, undefined);
  });
});

describe('the end of a run', () => {
  /** A command whose program starts another one; both stay. */
  const family = ({ node, base }, deaf = '') => {
    const own = join(base, 'own'), child = join(base, 'child');
    return { own, child, command: node(`${deaf}require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(deaf + stays(child))}], { stdio: 'inherit' }); ${stays(own)}`) };
  };

  const idIn = file => Number(readFileSync(file, 'utf8'));
  /** Those of the programs that wrote these files that still run. Windows gives the number of one that ended to another at once, so there their signs of life count. */
  const running = async files => {
    const begun = files.filter(existsSync), beats = file => statSync(`${file}.beat`, { throwIfNoEntry: false })?.size ?? 0;
    if (!windows) return begun.filter(file => alive(idIn(file)));
    const before = begun.map(beats);
    await new Promise(done => setTimeout(done, 1_000));
    return begun.filter((file, index) => beats(file) > before[index]);
  };

  test('with Stop comes at once, for each program that a command started', async () => {
    const w = place(), { own, child, command } = family(w), going = w.start([command, 'echo never']);
    await pidIn(own);
    await pidIn(child);
    assert.equal(w.runs.active(one), 'checks');
    await w.runs.stop(one);
    assert.deepEqual(await running([own, child]), []);
    const run = await going;
    assert.deepEqual([run.state, run.commands.map(({ state }) => state), run.why], ['stopped', ['stopped', 'skipped'], undefined]);
    assert.equal(w.runs.active(one), undefined);
    await w.runs.stop(one);
  });

  test('comes also for programs that do not listen to the signal', { skip: windows }, async () => {
    const w = place(), { own, child, command } = family(w, 'process.on("SIGTERM", () => {}); '), going = w.start([command]);
    const pids = [await pidIn(own), await pidIn(child)];
    await w.runs.stop(one);
    assert.deepEqual([pids.map(alive), (await going).state], [[false, false], 'stopped']);
  });

  test('comes when a command takes too long: it failed then', async () => {
    const w = place({ commandMs: 700 }), { own, child, command } = family(w), run = await w.start([command, 'echo never']);
    assert.deepEqual([run.state, run.commands.map(({ state, why }) => [state, why])], ['failed', [['failed', 'late'], ['skipped', undefined]]]);
    assert.deepEqual(await running([own, child]), []);
  });

  // Windows ends programs one by one, from a list that is old by then: a command that is just starting others is the hard case.
  test('finds the programs that begin in that moment too', { skip: !windows && 'a group is ended at once here', timeout: 90_000 }, async t => {
    const tried = [];
    for (const moments of [[60, 100, 150, 200, 250, 300], [120, 180, 240, 350, 400, 450], [90, 220, 280, 500, 600, 800]]) {
      tried.push(...await Promise.all(moments.map(async commandMs => {
        const w = place({ commandMs }), { own, child, command } = family(w);
        await w.start([command]);
        return { commandMs, w, files: [own, child] };
      })));
    }
    // One that was missed may not have written anything yet.
    await new Promise(done => setTimeout(done, 1_000));
    const left = await running(tried.flatMap(({ files }) => files));
    const others = tried.flatMap(({ files }) => files).filter(file => existsSync(file) && !left.includes(file) && alive(idIn(file))).map(idIn);
    const names = others.length ? spawnSync('powershell.exe', ['-NoProfile', '-Command', `Get-Process -Id ${others.join(',')} | ForEach-Object { "$($_.Id) $($_.ProcessName) $($_.StartTime.ToString('HH:mm:ss.fff'))" }`], { encoding: 'utf8' }).stdout.trim() : '';
    t.diagnostic(`${tried.length} commands, ${tried.flatMap(({ files }) => files).filter(existsSync).length} programs; late: ${tried.flatMap(({ commandMs, w }) => w.log.map(line => `${commandMs} ms: ${line}`)).join('; ') || 'none'}; numbers that another has now: ${names.replace(/\s*\n\s*/g, ', ') || 'none'}`);
    assert.deepEqual(left, []);
  });

  test('a program that a command left behind does not hold the run, serves the next commands, and goes with the run', { skip: windows }, async () => {
    const w = place(), file = join(w.base, 'server'), server = w.node(stays(file));
    const looks = w.node(`const { existsSync, readFileSync } = require('fs'); const until = Date.now() + 5000;
      (function look() { if (existsSync(${JSON.stringify(file)})) { process.kill(Number(readFileSync(${JSON.stringify(file)}, 'utf8')), 0); return; } if (Date.now() < until) setTimeout(look, 20); else process.exitCode = 1; })();`);
    const run = await w.start([`${server} &`, looks]);
    assert.equal(run.state, 'passed');
    assert.equal(alive(Number(readFileSync(file, 'utf8'))), false);
  });

  test('of a command that a signal ended is a failure', { skip: windows }, async () => {
    const w = place(), run = await w.start([w.node('process.kill(process.pid, "SIGKILL"); setInterval(() => {}, 1000);')]);
    assert.equal(run.state, 'failed');
    assert.ok(run.commands[0].why === 'signal' || run.commands[0].code === 137, JSON.stringify(run.commands[0]));
  });

  test('comes with the end of the daemon, and nothing begins after it', async () => {
    const w = place({ atOnce: 1 }), { own, child, command } = family(w), going = w.start([command]), waiting = w.start(['echo never'], { agent: two });
    await pidIn(own);
    await pidIn(child);
    await w.runs.dispose();
    assert.deepEqual(await running([own, child]), []);
    assert.deepEqual([(await going).state, (await waiting).state, (await waiting).commands[0].state], ['stopped', 'stopped', 'skipped']);
    await assert.rejects(w.start(['echo 1']), refused(503, /stopping/));
    const next = w.make();
    assert.deepEqual([next.last(one, 'checks').state, next.last(two, 'checks').state], ['stopped', 'stopped']);
  });

  test('of one that waits needs no turn', async () => {
    const w = place({ atOnce: 1 }), file = join(w.base, 'own'), going = w.start([w.node(stays(file))]), waiting = w.start(['echo never'], { agent: two });
    await pidIn(file);
    assert.equal(w.runs.last(two, 'checks').state, 'waiting');
    await w.runs.stop(two);
    assert.equal((await waiting).state, 'stopped');
    await w.runs.stop(one);
    await going;
  });
});

describe('the order of the runs', () => {
  test('at most four at once, the others in the order they came; one run for an agent', async () => {
    const w = place(), gates = Array.from({ length: 10 }, (_, n) => join(w.base, `gate-${n}`));
    const waits = n => w.node(`const { existsSync } = require('fs'); (function look() { if (!existsSync(${JSON.stringify(gates[n])})) setTimeout(look, 10); })();`);
    const states = () => gates.map((_, n) => w.runs.last(idOf(n), 'setup')?.state);
    const all = gates.map((_, n) => w.start([waits(n)], { agent: idOf(n), kind: 'setup' }));
    await until(() => states().filter(state => state === 'running').length === 4, 'four that run');
    await wait(50);
    assert.deepEqual(states(), [...Array(4).fill('running'), ...Array(6).fill('waiting')]);
    await assert.rejects(w.start(['echo 1'], { agent: idOf(0) }), refused(409, /runs already|run already/));
    await assert.rejects(w.start(['echo 1'], { agent: idOf(9) }), refused(409, /already/));
    writeFileSync(gates[2], '');
    await all[2];
    await until(() => states()[4] === 'running', 'the next one');
    assert.deepEqual(states().slice(5), Array(5).fill('waiting'));
    for (const gate of gates) writeFileSync(gate, '');
    assert.deepEqual((await Promise.all(all)).map(({ state }) => state), Array(10).fill('passed'));
  });

  test('those that share something run one after the other, and do not hold the others', async () => {
    const w = place(), gate = join(w.base, 'gate'), waits = w.node(`const { existsSync } = require('fs'); (function look() { if (!existsSync(${JSON.stringify(gate)})) setTimeout(look, 10); })();`);
    const first = w.start([waits], { agent: idOf(1), alone: '/shop' }), second = w.start(['echo 2'], { agent: idOf(2), alone: '/shop' });
    assert.equal((await w.start(['echo 3'], { agent: idOf(3), alone: '/other' })).state, 'passed');
    assert.deepEqual([w.runs.last(idOf(1), 'checks').state, w.runs.last(idOf(2), 'checks').state], ['running', 'waiting']);
    writeFileSync(gate, '');
    await first;
    assert.equal((await second).state, 'passed');
  });
});

describe('what is kept', () => {
  test('is in private files, is read by the next daemon, and goes with the agent', async () => {
    const w = place();
    await w.start(['echo hello'], { kind: 'setup' });
    await w.start(['echo there'], { tip: 'c1' });
    const [folder, files] = [join(w.data, 'state', 'agent-runs'), w.files()];
    assert.equal(files.length, 3);
    if (!windows) assert.deepEqual([statSync(folder).mode & 0o777, ...files.map(name => statSync(join(folder, name)).mode & 0o777)], [0o700, 0o600, 0o600, 0o600]);
    const next = w.make();
    assert.deepEqual([next.last(one, 'setup'), next.last(one, 'checks'), next.output(one, 'checks')], [w.runs.last(one, 'setup'), w.runs.last(one, 'checks'), w.runs.output(one, 'checks')]);
    await next.forget(one);
    assert.deepEqual([w.files(), next.last(one, 'setup'), next.output(one, 'setup')], [[], undefined, []]);
  });

  test('a run that was open when the daemon was gone is a stopped one', async () => {
    const w = place(), file = join(w.base, 'own'), going = w.start([w.node(stays(file)), 'echo never']);
    await pidIn(file);
    const { state, commands } = w.make().last(one, 'checks');
    assert.deepEqual([state, commands.map(command => command.state)], ['stopped', ['stopped', 'skipped']]);
    await w.runs.stop(one);
    await going;
  });

  test('a file that cannot be read is as none, and is written anew', async () => {
    const w = place();
    await w.start(['echo 1']);
    for (const name of w.files()) for (const text of ['{ no json', 'null', '{"version":1,"checks":{"state":5},"parts":[{"text":1}]}']) {
      writeFileSync(join(w.data, 'state', 'agent-runs', name), text);
      const next = w.make();
      next.last(one, 'checks');
      next.output(one, 'checks');
      assert.equal(next.last(one, 'setup'), undefined);
    }
    assert.equal((await w.make().run({ agent: one, kind: 'checks', folder: w.folder, project: w.base, commands: ['echo 1'] })).state, 'passed');
  });

  test('is the end of a long output', async () => {
    const w = place({ outputLength: 10_000 });
    await w.start([w.node('for (let n = 0; n < 200; n++) console.log("first " + n);'), w.node('for (let n = 0; n < 20000; n++) console.log("line " + n);')]);
    const parts = w.runs.output(one, 'checks');
    assert.ok(parts.reduce((sum, { text }) => sum + text.length, 0) <= 10_000);
    assert.deepEqual([parts[0].text, parts[0].cut, parts[1].cut], ['', true, true]);
    assert.ok(parts[1].text.endsWith('line 19998\nline 19999\n'));
    assert.match(parts[1].text, /^line \d+\n/, 'it begins with a whole line');
    assert.deepEqual(w.make().output(one, 'checks'), parts);
  });

  test('a command that writes without end leaves the daemon time for the rest', { skip: windows }, async () => {
    const w = place({ outputLength: 10_000 }), going = w.start(['yes']);
    await until(() => w.runs.output(one, 'checks')[0]?.text, 'the output');
    // Its share of a processor, and not how late a timer is: that also tells how busy the computer is with other things.
    const before = process.cpuUsage(), from = performance.now();
    await wait(600);
    const { user, system } = process.cpuUsage(before), share = (user + system) / 1_000 / (performance.now() - from);
    assert.ok(share < 0.6, `busy for ${Math.round(share * 100)} % of the time`);
    await w.runs.stop(one);
    assert.equal((await going).state, 'stopped');
  });

  test('while a command runs, what it wrote so far can be read, also half a line', async () => {
    const w = place(), going = w.start([w.node('process.stdout.write("whole\\nhal"); setInterval(() => {}, 1000);')]);
    await until(() => w.runs.output(one, 'checks')[0]?.text === 'whole\nhal', 'the output');
    await w.runs.stop(one);
    await going;
  });

  test('is plain text: no colours, no cursor, and of a line that was written over again only its last state', async () => {
    assert.equal(plainOutput('\u001b[31mred\u001b[0m \u001b]8;;http://x\u0007link\u001b]8;;\u0007\u001b[2K\u0008\n'), 'red link\n');
    assert.equal(plainOutput('10%\r50%\r100%\ndone\r\nnext\r\n'), '100%\ndone\nnext\n');
    assert.equal(plainOutput('a\tb\u0000\u009b1m<b>x</b>\n'), 'a\tb<b>x</b>\n');
    for (const strange of ['\r', '\u001b', '\u001b[', '\u001b]a;', ';a']) {
      const begun = performance.now();
      plainOutput(`\u001b]${strange.repeat(200_000 / strange.length)}x`);
      assert.ok(performance.now() - begun < 500, `${JSON.stringify(strange)} takes ${performance.now() - begun} ms`);
    }
    const w = place();
    await w.start([w.node(`const out = text => process.stdout.write(text); out('\\u001b[3'); setTimeout(() => out('2mgreen\\u001b[0m '), 60); const word = Buffer.from('tiếng Việt'); setTimeout(() => out(word.subarray(0, 4)), 120); setTimeout(() => { out(word.subarray(4)); out('\\r\\n1%\\r2%\\r'); }, 180); setTimeout(() => out('\\nend'), 240);`)]);
    assert.equal(w.runs.output(one, 'checks')[0].text, 'green tiếng Việt\n2%\nend');
  });
});
