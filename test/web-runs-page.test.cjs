const assert = require('node:assert/strict');
const { test, describe, after } = require('node:test');
const { loadPage, until: wait } = require('../e2e/web-harness.cjs');
const { sample, sampleChanges, startStandIn } = require('./agents-stand-in.cjs');

// The commands of a project and the models on the built page in jsdom, against the stand-in: Projects, the set-up of an agent, the checks before
// a merge, and Model. The words alone are in test/web-runs.test.cjs; with a real daemon and a browser it runs in e2e/run-checks-web.cjs.

const shop = '/home/me/code/shop', minute = 60_000;
/** Shorter than the time of a test, so that what did not come is named. */
const until = (check, what, ms = 8_000) => wait(check, what, ms);

describe('the commands of a project on the page', () => {
  let daemon, page;
  const started = [];
  const doc = () => page.window.document;
  const words = element => element.textContent.replace(/\s+/g, ' ').trim();
  const named = name => [...doc().querySelectorAll('button')].find(button => button.getAttribute('aria-label') === name);
  const call = path => daemon.calls.filter(item => item.path === path).map(item => item.body);
  const row = name => doc().querySelector(`[data-focus-key="agent:agent-${name}"]`);
  const dialog = pattern => until(() => page.dialog() && pattern.test(words(page.dialog())) && page.dialog(), `the dialog ${pattern}`);
  const closed = () => until(() => !page.dialog(), 'the dialog closed');
  const field = (label, root = page.dialog()) => {
    const text = [...root.querySelectorAll('label')].find(item => words(item).startsWith(label));
    return text && (text.control ?? doc().getElementById(text.htmlFor) ?? text.querySelector('input, select, textarea'));
  };
  const choose = (select, value) => { select.value = value; select.dispatchEvent(new page.window.Event('change', { bubbles: true })); };
  const items = async owner => {
    page.click(named(`More for ${owner}`));
    return until(() => { const all = [...doc().querySelectorAll('[role^="menuitem"]')]; return all.length && all; }, 'the menu');
  };
  const menu = async (owner, item) => page.click((await items(owner)).find(entry => words(entry) === item));
  const pane = () => doc().querySelector('#agent-pane-panel-changes');
  const checks = () => pane().querySelector('[aria-label="Checks"].app-checks');
  const stopped = { terminal: undefined, status: { state: 'stopped', since: Date.now() - minute } };
  const idle = { status: { state: 'idle', since: Date.now() - minute } };

  async function open(change = () => {}) {
    const data = { ...sample(), changes: sampleChanges() };
    change(data);
    daemon = await startStandIn(data);
    page = loadPage(daemon.url, daemon.port, { realSockets: true });
    started.push({ daemon, page });
    await until(() => page.button('New agent') && !page.button('New agent').disabled && named('Open docs') && daemon.connected() === 1, 'the page with its agents and events');
  }
  const set = (data, agent, patch) => Object.assign(data.agents.find(item => item.name === agent), patch);
  /** The changes of docs, which is idle with everything committed. */
  async function look(change = () => {}) {
    await open(data => {
      set(data, 'docs', { ...idle, hold: undefined });
      data.projects.find(project => project.name === 'handbook').commands = { setup: [], checks: ['npm run types', 'npm test'] };
      change(data);
    });
    page.click(named('Open docs'));
    page.click(await until(() => doc().querySelector('#agent-pane-tab-changes'), 'the tab'));
    await until(() => checks(), 'the checks');
  }
  after(async () => { for (const { daemon: server, page: shown } of started) { assert.deepEqual(shown.errors, []); shown.close(); await server.stop(); } });

  test('Projects: Commands… in a trusted project, one on each line, and how many there are', async () => {
    await open();
    page.click(page.button('Projects') ?? [...doc().querySelectorAll('a, button')].find(item => words(item) === 'Projects'));
    await until(() => named('Commands of shop'), 'the projects');
    assert.equal(named('Commands of tools').disabled, true, 'it is not trusted');
    page.click(named('Commands of shop'));
    const form = await dialog(/Checks run code that the agents wrote\./);
    assert.match(words(form), /One command on each line\. They run one after the other, on this computer, without asking\./);
    page.type(field('Set-up'), 'npm ci\n\n  npm run db  \n');
    page.type(field('Checks'), Array(21).fill('a').join('\n'));
    await until(() => /At most 20 commands/.test(words(form)) && page.button('Save', form).disabled, 'the reason');
    page.type(field('Checks'), 'npm test');
    await until(() => !page.button('Save', form).disabled, 'Save');
    daemon.refuse('/api/projects/commands', 409, 'The file cannot be read.');
    page.click(page.button('Save', form));
    await until(() => /The commands were not saved\. The file cannot be read\./.test(words(form)), 'the refusal');
    page.click(page.button('Save', form));
    await closed();
    assert.deepEqual(call('/api/projects/commands').at(-1), { path: shop, setup: ['npm ci', 'npm run db'], checks: ['npm test'] });
    await until(() => /2 set-up commands · 1 check/.test(page.text()), 'the numbers');
    page.click(named('Commands of shop'));
    await dialog(/Set-up/);
    assert.deepEqual([field('Set-up').value, field('Checks').value], ['npm ci\nnpm run db', 'npm test']);
  });

  test('Projects: commands that cannot be read are said, and cannot be saved over', async () => {
    await open(data => { data.projects[0].commandsProblem = 'commands.json cannot be read.'; });
    page.click([...doc().querySelectorAll('a, button')].find(item => words(item) === 'Projects'));
    await until(() => /Its commands could not be read/.test(page.text()), 'the word in the list');
    page.click(named('Commands of shop'));
    const form = await dialog(/commands\.json cannot be read\./);
    assert.deepEqual([page.button('Save', form).disabled, field('Set-up').disabled], [true, true]);
  });

  test('the set-up of an agent: it gets ready, a command fails, and the person tries again or starts it anyway', async () => {
    await open(data => { set(data, 'web', stopped); data.projects[0].commands = { setup: ['npm ci', 'npm run db'], checks: [] }; });
    page.click(await until(() => named('Start web'), 'Start'));
    await until(() => /Getting ready.*npm ci/.test(words(row('web'))), 'the first command');
    assert.equal(words(row('web').closest('section').querySelector('h2')), 'Working 2');
    assert.deepEqual((await items('web')).map(words).slice(0, 3), ['Stop', 'Output of the set-up…', 'New task…']);
    page.click([...doc().querySelectorAll('[role^="menuitem"]')].find(item => words(item) === 'Output of the set-up…'));
    const shown = await dialog(/Set-up of web/);
    await until(() => /Output of npm ci/.test(words(shown)), 'the output');
    // It goes on while it runs.
    daemon.outputs.get('agent-web setup')[0].text += 'more\u202elines\n';
    await until(() => /more\[U\+202E\]lines/.test(words(shown)), 'what came since', 5_000);
    page.click(page.button('Close', shown));
    await closed();

    daemon.endRun('agent-web', 'setup', 'failed', { output: '<b>no</b> network\n' });
    await until(() => /Needs you.*“npm ci” ended with code 1/.test(words(row('web'))), 'the failure');
    assert.equal(words(named('Try again: web')), 'Try again');
    page.click(named('Open web'));
    const banner = await until(() => page.button('Start anyway')?.closest('.banner'), 'the banner');
    assert.match(words(banner), /“npm ci” ended with code 1.*npm ciFailed, code 1.*npm run dbNot run/);
    page.click(page.button('Show output', banner));
    const output = await dialog(/<b>no<\/b> network/);
    assert.equal(output.querySelector('pre b'), null, 'text of a program stays text');
    page.click(page.button('Close', output));
    await closed();
    page.click(page.button('Try again'));
    await until(() => /web gets ready/.test(page.text()) && page.button('Stop'), 'it runs again');
    daemon.endRun('agent-web', 'setup', 'failed');
    page.click(await until(() => page.button('Start anyway'), 'Start anyway'));
    await until(() => doc().querySelector('.xterm-rows'), 'the terminal');
    assert.deepEqual(call('/api/agents/start'), [{ agent: 'agent-web' }, { agent: 'agent-web' }, { agent: 'agent-web', anyway: true }]);
    assert.equal(page.button('Start anyway'), undefined);
  });

  test('the set-up of an agent: Stop, Start, and once more from the menu after a question', async () => {
    await open(data => { set(data, 'web', stopped); data.projects[0].commands = { setup: ['npm ci'], checks: [] }; });
    page.click(await until(() => named('Start web'), 'Start'));
    await until(() => /Getting ready/.test(words(row('web'))), 'it runs');
    await menu('web', 'Stop');
    await until(() => /Stopped.*The set-up was stopped/.test(words(row('web'))), 'it stopped');
    page.click(named('Start web'));
    await until(() => /Getting ready/.test(words(row('web'))), 'it runs again');
    daemon.endRun('agent-web', 'setup', 'passed');
    await until(() => named('Start web'), 'it is stopped');
    await menu('web', 'Run set-up again…');
    const question = await dialog(/Run the set-up of web again\?.*npm ci/);
    assert.deepEqual(call('/api/agents/setup'), []);
    page.click(page.button('Run set-up', question));
    await closed();
    assert.deepEqual(call('/api/agents/setup'), [{ agent: 'agent-web' }]);
  });

  test('an agent without a worktree, or in a project without commands, has no set-up to run', async () => {
    await open(data => { set(data, 'web', stopped); data.projects[2].trusted = true; data.projects[2].commands = { setup: ['x'], checks: [] }; });
    await until(() => named('Start release'), 'the list');
    for (const name of ['web', 'release']) {
      assert.ok(!(await items(name)).map(words).some(item => /set-up/.test(item)), name);
      doc().activeElement.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await until(() => !doc().querySelector('[role="menu"]'), 'the menu closed');
    }
  });

  test('checks: none are set, which is said, and they can be set from there', async () => {
    await look(data => { data.projects[1].commands = undefined; });
    assert.match(words(checks()), /None are set for this project/);
    assert.equal(page.button('Run checks', checks()), undefined);
    page.click(page.button('Merge into main', pane()));
    const question = await dialog(/Merge into main\?/);
    assert.doesNotMatch(words(question), /check/);
    page.click(page.button('Cancel', question));
    await closed();
    page.click(page.button('Set checks…', checks()));
    await dialog(/Commands of handbook.*Set-up.*Checks/);
    page.type(field('Checks'), 'npm test');
    page.click(page.button('Save', page.dialog()));
    await until(() => page.button('Run checks', checks()), 'Run checks');
  });

  test('checks: they run, pass, and the merge says so', async () => {
    await look();
    assert.match(words(checks()), /^Checks for 2222222/);
    page.click(page.button('Run checks', checks()));
    await until(() => page.button('Stop checks', checks()) && /npm run typesRunning.*npm testWaits/.test(words(checks())), 'they run');
    page.click(page.button('Merge into main', pane()));
    page.click(page.button('Cancel', await dialog(/The checks did not run for this commit\..*Merge anyway/)));
    await closed();
    daemon.endRun('agent-docs', 'checks', 'passed');
    await until(() => /npm run typesPassed6 s.*npm testPassed6 s.*All of them passed for this commit\./.test(words(checks())), 'the result');
    page.click(page.button('Merge into main', pane()));
    const question = await dialog(/2 checks passed for this commit\./);
    page.click(page.button('Merge', question));
    await closed();
    assert.deepEqual(call('/api/agents/merge'), [{ agent: 'agent-docs', tip: '2'.repeat(40), into: 'main', behind: 0 }]);
  });

  test('checks: ones that are over before the page heard of their begin have their result too', async () => {
    await look();
    daemon.changeAgent('agent-docs', { checks: { kind: 'checks', state: 'passed', at: Date.now(), tip: '2'.repeat(40), commands: ['npm run types', 'npm test'].map(text => ({ text, state: 'passed', code: 0, at: Date.now(), ms: 2 })) } });
    await until(() => /All of them passed for this commit\./.test(words(checks())), 'the result');
  });

  test('checks: the output stays as it is when the run ends, with the keyboard in it', async () => {
    await look();
    page.click(page.button('Run checks', checks()));
    page.click(await until(() => page.button('Stop checks', checks()) && page.button('Show output', checks()), 'they run'));
    const box = await until(() => page.dialog()?.querySelector('.app-output'), 'the output');
    box.focus();
    // As by ssh: an answer from this computer can be faster than the page is drawn.
    const { fetch } = page.window;
    page.window.fetch = async (...request) => { await new Promise(done => setTimeout(done, 100)); return fetch(...request); };
    let gone = false;
    new page.window.MutationObserver(() => { gone ||= !box.isConnected; }).observe(doc().body, { childList: true, subtree: true });
    daemon.endRun('agent-docs', 'checks', 'passed');
    await until(() => /npm testPassed/.test(words(page.dialog())), 'the end');
    assert.deepEqual([gone, page.dialog().querySelector('.app-output') === box, doc().activeElement === box], [false, true, true]);
  });

  test('checks: ones that run can be stopped after the list was emptied', async () => {
    await look();
    page.click(page.button('Run checks', checks()));
    await until(() => page.button('Stop checks', checks()), 'they run');
    page.click(page.button('Set checks…', checks()));
    await dialog(/Commands of handbook.*Set-up.*Checks/);
    page.type(field('Checks'), '');
    page.click(page.button('Save', page.dialog()));
    await closed();
    await until(() => call('/api/agents/changes').length > 2, 'the list after it');
    page.click(await until(() => page.button('Stop checks', checks()), 'Stop checks'));
    await until(() => /None are set for this project/.test(words(checks())), 'the end');
  });

  test('checks: a set-up that is saved beside them is in the menu at once', async () => {
    await look(data => { set(data, 'docs', stopped); });
    page.click(page.button('Set checks…', checks()));
    await dialog(/Commands of handbook.*Set-up.*Checks/);
    page.type(field('Set-up'), 'npm ci');
    page.click(page.button('Save', page.dialog()));
    await closed();
    page.click(named('More for docs'));
    await until(() => [...doc().querySelectorAll('[role^="menuitem"]')].map(words).includes('Run set-up again…'), 'the set-up in the menu');
  });

  test('checks: one fails; the agent is asked to repair it with the end of the output, and a merge asks once more', async () => {
    await look();
    page.click(page.button('Run checks', checks()));
    await until(() => page.button('Stop checks', checks()), 'they run');
    daemon.endRun('agent-docs', 'checks', 'failed', { code: 2, output: 'src/a.ts: <b>wrong</b> type\n' });
    await until(() => page.button('Ask to fix', checks()), 'the failure');
    assert.match(words(checks()), /npm run typesFailed, code 26 s.*npm testNot run/);
    page.click(page.button('Merge into main', pane()));
    const question = await dialog(/“npm run types” failed\./);
    page.click(page.button('Merge anyway', question));
    await closed();
    assert.equal(call('/api/agents/merge').at(-1).anyway, true);
  });

  test('checks: Ask to fix sends the output and is offered once', async () => {
    await look();
    page.click(page.button('Run checks', checks()));
    await until(() => page.button('Stop checks', checks()), 'they run');
    daemon.endRun('agent-docs', 'checks', 'failed', { output: 'src/a.ts: wrong type\n' });
    page.click(await until(() => page.button('Ask to fix', checks()), 'Ask to fix'));
    await until(() => /docs was asked to repair it/.test(words(checks())), 'the word');
    const { text } = [...call('/api/tasks/reply'), ...call('/api/tasks/add')][0];
    assert.match(text, /`npm run types` failed for your last commit: it ended with code 1\.[\s\S]*```\nsrc\/a\.ts: wrong type\n```$/);
    assert.equal(page.button('Ask to fix', checks()), undefined);
    assert.equal(daemon.typed.size, 0, 'no key reached a terminal');
  });

  test('checks: an older result does not count, a branch that is behind can be brought up to date, and what stands in the way is said', async () => {
    await look(data => {
      Object.assign(data.changes['agent-docs'], { behind: 3, noRun: 'docs has work that is not committed.' });
      set(data, 'docs', { checks: { kind: 'checks', state: 'failed', at: 1, tip: '9'.repeat(40), commands: [{ text: 'npm test', state: 'failed', code: 1, at: 1, ms: 1 }] } });
    });
    assert.match(words(checks()), /This is the result of an older commit\. It does not count\./);
    assert.match(words(checks()), /They cannot run now\. docs has work that is not committed\./);
    assert.match(words(checks()), /main has 3 commits that docs does not have, so the checks do not see them\./);
    assert.equal(page.button('Run checks again', checks()).disabled, true);
    assert.equal(page.button('Ask to fix', checks()), undefined, 'the agent may have repaired it since');
    page.click(page.button('Ask to bring in main', checks()));
    await until(() => /docs was asked to bring in main/.test(words(checks())), 'the word');
    assert.match([...call('/api/tasks/reply'), ...call('/api/tasks/add')][0].text, /^Merge main into your branch/);
  });

  test('checks: a refusal and a stop', async () => {
    await look();
    daemon.refuse('/api/agents/checks', 409, 'A message is on its way to docs.');
    page.click(page.button('Run checks', checks()));
    await until(() => /The checks did not begin\..*A message is on its way to docs\./.test(page.text()), 'the refusal');
    page.click(await until(() => !page.button('Run checks', checks()).disabled && page.button('Run checks', checks()), 'the button'));
    page.click(await until(() => page.button('Stop checks', checks()), 'they run'));
    await until(() => /They were stopped\./.test(words(checks())), 'they stopped');
    assert.deepEqual(call('/api/agents/checks/stop'), [{ agent: 'agent-docs' }]);
  });

  test('Model: in New agent, for Claude Code only, and a wrong name is refused before anything is made', async () => {
    await open();
    page.click(page.button('New agent'));
    const form = await dialog(/New agent/);
    page.type(field('Name'), 'fast');
    assert.equal(field('Model').value, '');
    choose(field('Account'), 'codex:33333333-3333-4333-8333-333333333333');
    await until(() => !field('Model'), 'no field for Codex');
    choose(field('Account'), 'claude:11111111-1111-4111-8111-111111111111');
    await until(() => field('Model'), 'the field again');
    choose(field('Model'), 'other');
    page.type(await until(() => field('Name of the model'), 'the field of the name'), '--bad name');
    page.click(page.button('Create and start', form));
    await until(() => /A name begins with a letter or a digit/.test(words(form)), 'the reason');
    assert.deepEqual(call('/api/agents/add'), []);
    choose(field('Model'), 'haiku');
    page.click(page.button('Create and start', form));
    await closed();
    assert.equal(call('/api/agents/add')[0].model, 'haiku');
  });

  test('Model…: what it uses, from when a change counts, and what the way back does not do', async () => {
    await open(data => { set(data, 'web', { model: 'opus', modelUsed: 'claude-sonnet-5-6' }); });
    page.click(await until(() => named('Open web'), 'the list'));
    await until(() => /claude-sonnet-5-6/.test(words(doc().querySelector('.app-facts'))), 'the model of the last turn');
    await menu('web', 'Model…');
    const form = await dialog(/Model of web/);
    assert.match(words(form), /Its last turn used claude-sonnet-5-6.*web runs now, so a change counts from its next start on/);
    assert.deepEqual([field('Model').value, page.button('Save', form).disabled], ['opus', true]);
    choose(field('Model'), '');
    await until(() => /A conversation that has begun keeps its last model/.test(words(form)), 'the word on the way back');
    page.click(page.button('Save', form));
    await closed();
    assert.deepEqual(call('/api/agents/change'), [{ agent: 'agent-web', model: null }]);
    await until(() => named('More for tests') ?? named('More for web'), 'the page');
  });
});
