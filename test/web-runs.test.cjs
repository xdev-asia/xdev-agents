const assert = require('node:assert/strict');
const { test, describe } = require('node:test');
const agents = require('../dist/web/agents-view.js');
const changes = require('../dist/web/changes-view.js');
const { matters } = require('../dist/web/notifications.js');
const runs = require('../dist/web/runs-view.js');

// The words of the commands of a project (set-up and checks) and of the models, without a page. The page itself: test/web-runs-page.test.cjs.

const now = 1_000_000;
const command = (text, state, more = {}) => ({ text, state, ...more });
const run = (state, commands, more = {}) => ({ kind: 'setup', state, at: now - 40_000, commands, ...more });
const agent = (state, more = {}) => ({ id: 'a', name: 'web', provider: 'claude', accountName: 'Work', project: '/p', folder: '/w', worktree: { path: '/w', branch: 'xdev/agent/web' }, status: { state, since: now - 90_000 }, ...more });
const failed = run('failed', [command('npm ci', 'failed', { at: now - 30_000, ms: 10_000, code: 1 }), command('npm run db', 'skipped')], { due: true });

describe('a command', () => {
  test('says how it ended, and how long it took or runs', () => {
    const shown = item => { const { word, time } = runs.commandState(item, now); return time ? `${word} · ${time}` : word; };
    assert.deepEqual([
      command('a', 'waiting'), command('a', 'running', { at: now - 5_000 }), command('a', 'passed', { ms: 61_000, code: 0 }), command('a', 'failed', { ms: 200, code: 127 }),
      command('a', 'failed', { ms: 1_800_000, why: 'late' }), command('a', 'failed', { ms: 9_000, why: 'signal' }), command('a', 'failed', { ms: 0, why: 'start' }), command('a', 'stopped', { ms: 3_000 }), command('a', 'skipped')
    ].map(shown), ['Waits', 'Running · 5 s', 'Passed · 1 min', 'Failed, code 127 · 0 s', 'Took too long · 30 min', 'Ended by a signal · 9 s', 'Did not start', 'Stopped · 3 s', 'Not run']);
  });

  test('that failed is named in a sentence, on one line and cut', () => {
    assert.equal(runs.failure(failed), '“npm ci” ended with code 1');
    const why = more => runs.failure(run('failed', [command('x', 'failed', more)]));
    assert.deepEqual([why({ why: 'late' }), why({ why: 'signal' }), why({ why: 'start' })], ['“x” was ended because it took too long', '“x” was ended by a signal', '“x” could not be started']);
    assert.ok(runs.failure(run('failed', [command('y'.repeat(900), 'failed', { code: 1 })])).length < 120);
    assert.equal(runs.failure(run('failed', [], { why: 'It could not be written.' })), 'It could not be written.');
  });
});

describe('the commands that are typed', () => {
  test('are the lines that have something', () => assert.deepEqual(runs.commandLines('npm ci\r\n\n  cd web && npm ci \n'), ['npm ci', 'cd web && npm ci']));
  test('are refused with the reason when there are too many or one is too long', () => {
    assert.equal(runs.linesProblem(Array(20).fill('a'.repeat(1_000))), undefined);
    assert.match(runs.linesProblem(Array(21).fill('a')), /At most 20 commands/);
    assert.match(runs.linesProblem(['ok', 'a'.repeat(1_001)]), /Line 2 has more than 1,000 characters/);
  });
});

describe('an agent whose worktree is not ready', () => {
  const states = more => { const one = agent('stopped', more); return [agents.shownState(one), agents.stateLine(one, now), agents.agentDetail(one, [])]; };

  test('gets ready among those that work, with the command that runs', () => {
    assert.deepEqual(states({ setup: run('running', [command('npm ci', 'passed', { ms: 1 }), command('npm run db', 'running', { at: now - 3_000 })], { due: true }) }), ['working', { word: 'Getting ready', time: '40 s' }, 'npm run db']);
    assert.deepEqual(states({ setup: run('waiting', [command('npm ci', 'waiting')], { due: true }) }), ['working', { word: 'Getting ready', time: '40 s' }, 'Waits for the commands of other agents']);
  });

  test('needs the person when a command failed, since then, until it is started in another way', () => {
    assert.deepEqual(states({ setup: failed }), ['needs', { word: 'Needs you', time: '20 s' }, '“npm ci” ended with code 1']);
    assert.deepEqual(states({ setup: { ...failed, due: undefined } })[0], 'stopped');
    assert.equal(agents.shownState(agent('idle', { setup: failed })), 'idle', 'it was started anyway');
    assert.equal(agents.pageTitle([agent('stopped', { setup: failed })]), '(1) xDev Agents');
  });

  test('is stopped when somebody stopped it, and says so', () => {
    const setup = run('stopped', [command('npm ci', 'stopped', { ms: 5 })], { due: true });
    assert.deepEqual(states({ setup }), ['stopped', { word: 'Stopped', time: '1 min' }, 'The set-up was stopped']);
    assert.equal(states({ setup: { ...setup, why: 'This project is not trusted any more.' } })[2], 'The set-up was stopped: This project is not trusted any more.');
    assert.equal(states({ setup, status: { state: 'stopped', since: 1, detail: 'It did not start: no.' } })[2], 'It did not start: no.');
  });

  test('is grouped with the ones that wait longest first, by the time the command failed', () => {
    const waits = agent('needs', { id: 'b', name: 'b', status: { state: 'needs', since: now - 25_000 } });
    assert.deepEqual(agents.groupAgents([agent('stopped', { setup: failed }), waits])[0].agents.map(item => item.name), ['b', 'web']);
  });

  test('is worth one notification for each set-up that failed', () => {
    const [matter, ...more] = matters([agent('stopped', { setup: failed })], []);
    assert.deepEqual([matter.title, matter.body, more.length], ['web needs you', '“npm ci” ended with code 1', 0]);
    assert.notEqual(matters([agent('stopped', { setup: { ...failed, at: now } })], [])[0].key, matter.key);
    assert.deepEqual(matters([agent('stopped', { setup: { ...failed, state: 'running' } })], []), []);
  });

  test('says when a message goes out', () => {
    assert.match(agents.sendHint(agent('stopped', { setup: run('running', [], { due: true }) })), /^web gets ready\./);
    assert.match(agents.sendHint(agent('stopped', { setup: failed })), /set-up of web failed/);
  });
});

describe('while the checks run', () => {
  test('messages wait for their end, and Send now is not offered', () => {
    const one = agent('idle', { hold: 'checks', checks: run('running', [command('npm test', 'running', { at: now })]) });
    assert.deepEqual([agents.holdNotice(one, 1).title, agents.holdNotice(one, 1).release, agents.holdNotice(one, 0).title], ['Messages wait', false, 'A message would wait']);
    assert.match(agents.holdNotice(one, 1).text, /checks of web run/);
    assert.match(agents.waitingHint(one), /when the checks of web are over/);
    assert.equal(agents.agentDetail(one, []), 'Its checks run: npm test');
  });
});

describe('the question before a merge', () => {
  const look = (checks, more = {}) => ({ into: 'main', tip: 't', files: [], total: {}, checks: { commands: ['npm run types', 'npm test'], ...checks }, ...more });
  const passed = run('passed', [command('npm run types', 'passed'), command('npm test', 'passed')]);

  test('says what is known of the checks', () => {
    assert.equal(changes.checkQuestion(look({ commands: [] })), undefined);
    assert.deepEqual(changes.checkQuestion(look({ run: passed, passed: true })), { text: '2 checks passed for this commit.' });
    assert.deepEqual(changes.checkQuestion(look({ commands: ['npm test'], run: passed, passed: true })), { text: '1 check passed for this commit.' });
    assert.deepEqual(changes.checkQuestion(look({ run: passed, passed: true }, { behind: 3 })), { text: 'The checks passed without 3 newer commits of main.' });
    const not = { text: 'The checks did not run for this commit.', anyway: true };
    assert.deepEqual(changes.checkQuestion(look({})), not);
    assert.deepEqual(changes.checkQuestion(look({ run: run('running', []) })), not);
    assert.deepEqual(changes.checkQuestion(look({ run: run('stopped', []) })), not);
    assert.deepEqual(changes.checkQuestion(look({ run: passed, old: 'This is the result of an older commit.' })), not);
    assert.deepEqual(changes.checkQuestion(look({ run: failed, old: 'This is the result of an older commit.' })), not);
    assert.deepEqual(changes.checkQuestion(look({ run: run('failed', [command('npm test', 'failed', { code: 1 })]) })), { text: '“npm test” failed.', anyway: true });
    assert.deepEqual(changes.checkQuestion(look({ commands: [], problem: 'x' })), { text: 'The checks of the project could not be read.', anyway: true });
  });

  test('knows a run that is newer than the list', () => {
    const newer = { ...run('running', []), at: now };
    assert.equal(changes.latestRun(look({ run: passed }), { checks: newer }), newer);
    assert.equal(changes.latestRun(look({ run: passed }), { checks: { ...passed } }), passed);
    assert.equal(changes.latestRun(look({ run: { ...passed, at: now + 1 } }), { checks: newer }).at, now + 1);
    assert.equal(changes.latestRun(look({}), {}), undefined);
    const [first, second] = [run('running', [command('a', 'running'), command('b', 'waiting')]), run('running', [command('a', 'passed'), command('b', 'running')])];
    assert.equal(changes.latestRun(look({ run: first }), { checks: second }), second, 'the same run, one command later');
    assert.equal(changes.latestRun(look({ run: passed }), { checks: first }), passed, 'the list was read after its end');
    const known = look({ run: passed, passed: true });
    assert.equal(changes.withLatestRun(known, { checks: { ...passed } }), known);
    assert.deepEqual(changes.checkQuestion(changes.withLatestRun(known, { checks: newer })), { text: 'The checks did not run for this commit.', anyway: true }, 'the ones before it do not count any more');
  });
});

describe('what the agent is asked', () => {
  test('to fix: the command, how it ended and the end of what it wrote, within the length of a message', () => {
    const words = changes.fixWords(command('npm test', 'failed', { code: 1 }), 'begin\n1 failed\n');
    assert.match(words, /`npm test`.*code 1/);
    assert.ok(words.endsWith('begin\n1 failed\n```'), words);
    const long = changes.fixWords(command('npm test', 'failed', { code: 1 }), `${'x'.repeat(50)}\n`.repeat(400) + 'the end');
    assert.ok(long.length <= 8_000 && long.length > 7_000, String(long.length));
    assert.ok(long.endsWith('the end\n```'));
    assert.match(long, /\n```\n(?:x{50}\n)/, 'it begins with a whole line');
    assert.ok(changes.fixWords(command('x'.repeat(1_000), 'failed', { why: 'late' }), 'y'.repeat(20_000)).length <= 8_000);
    assert.doesNotMatch(changes.fixWords(command('npm test', 'failed', { code: 1 }), ''), /```/);
  });

  test('to bring in what the project has', () => assert.match(changes.bringInWords('main'), /Merge main into your branch.*commit/s));
});

describe('the model', () => {
  test('is the one of the last turn while it runs, and the one of the next start when it is stopped', () => {
    const both = { model: 'opus', modelUsed: 'claude-haiku-5-5' };
    assert.deepEqual([runs.shownModel(agent('idle', both)), runs.shownModel(agent('stopped', both)), runs.shownModel(agent('idle', { model: 'opus' })), runs.shownModel(agent('stopped', { modelUsed: 'x' })), runs.shownModel(agent('idle'))],
      ['claude-haiku-5-5', 'Opus', 'Opus', 'x', undefined]);
  });

  test('is chosen by a name of the list, or typed', () => {
    assert.deepEqual(runs.modelChoice(undefined), { pick: '', typed: '' });
    assert.deepEqual(runs.modelChoice('sonnet'), { pick: 'sonnet', typed: '' });
    assert.deepEqual(runs.modelChoice('claude-opus-5-6[1m]'), { pick: 'other', typed: 'claude-opus-5-6[1m]' });
    assert.deepEqual([runs.chosenModel({ pick: '', typed: 'x' }), runs.chosenModel({ pick: 'opus', typed: 'x' }), runs.chosenModel({ pick: 'other', typed: ' x ' })], [undefined, 'opus', 'x']);
    for (const typed of ['', ' ', '--model', 'a b', 'x'.repeat(101), 'a"b']) assert.ok(runs.modelProblem({ pick: 'other', typed }), typed);
    for (const typed of ['default', 'claude-opus-5-6[1m]', 'us.anthropic.claude:0/x']) assert.equal(runs.modelProblem({ pick: 'other', typed }), undefined, typed);
    assert.equal(runs.modelProblem({ pick: 'opus', typed: '--' }), undefined);
  });
});
