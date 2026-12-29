const assert = require('node:assert/strict');
const { test, describe, after } = require('node:test');
const { loadPage, until } = require('../e2e/web-harness.cjs');
const { sample, startStandIn } = require('./agents-stand-in.cjs');

// The Agents page of the built page (dist/web/app.js) in jsdom, against the stand-in of test/agents-stand-in.cjs. jsdom has no layout: how it
// looks and the way with the keyboard are in e2e/run-agents-web.cjs.

describe('the Agents page', () => {
  let daemon, page;
  const started = [];
  /** A stand-in and a page of its own for the test; `change` adapts what the stand-in begins with. */
  async function open(change = () => {}) {
    const data = sample();
    change(data);
    daemon = await startStandIn(data);
    page = loadPage(daemon.url, daemon.port, { realSockets: true });
    started.push({ daemon, page });
    await until(() => page.button('New agent') && !page.button('New agent').disabled && daemon.connected() === 1, 'the page with its events');
  }
  const doc = () => page.window.document;
  const named = (name, root = doc()) => [...root.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === name);
  const words = element => element.textContent.replace(/\s+/g, ' ');
  const row = id => doc().querySelector(`[data-focus-key="agent:agent-${id}"]`);
  const card = id => doc().querySelector(`[data-focus-key="task:task-${id}"]`);
  const column = id => doc().querySelector(`[data-column="${id}"]`);
  const field = (label, root = page.dialog()) => {
    const text = [...root.querySelectorAll('label')].find(item => words(item).trim().startsWith(label));
    return text && (text.control ?? doc().getElementById(text.htmlFor) ?? text.querySelector('input, select, textarea'));
  };
  const choose = (select, value) => { select.value = value; select.dispatchEvent(new page.window.Event('change', { bubbles: true })); };
  const tab = async name => { page.click(doc().querySelector(`#agents-tab-${name}`)); await until(() => doc().querySelector(`#agents-panel-${name}`), `the tab ${name}`); };
  const menu = async (owner, item) => {
    page.click(named(`More for ${owner}`));
    const entry = await until(() => [...doc().querySelectorAll('[role^="menuitem"]')].find(element => words(element).trim() === item), `${item} in the menu`);
    page.click(entry);
  };
  const call = path => daemon.calls.filter(item => item.path === path).map(item => item.body);
  const dialog = async pattern => { await until(() => page.dialog() && pattern.test(words(page.dialog())), `the dialog ${pattern}`); return page.dialog(); };
  const closed = () => until(() => !page.dialog(), 'the dialog closed');

  after(async () => { for (const { daemon: server, page: shown } of started) { assert.deepEqual(shown.errors, []); shown.close(); await server.stop(); } });

  test('comes first, with the agents that need the person on top and in the title of the tab', async () => {
    await open();
    await until(() => row('backend'), 'the list');
    const groups = [...doc().querySelectorAll('section[data-state] h2')].map(words);
    assert.deepEqual(groups, ['Needs you 1', 'Working 2', 'Running 1', 'Idle 1', 'Stopped 1']);
    assert.match(words(row('backend')), /backend.*shop · xdev\/agent\/backend.*Needs you\d min.*Allow "npm install stripe"\?.*Work.*42%/);
    assert.match(words(row('leader')), /Leader.*project folder.*Checkout with a saved card/);
    assert.match(words(row('tests')), /Output \d+ s ago/);
    assert.match(words(row('release')), /tools is not trusted/);
    await until(() => doc().title === '(1) xDev Agents', 'the title with the number');

    daemon.changeAgent('agent-web', { status: { state: 'needs', since: Date.now(), detail: 'Which <b>card</b>?' } });
    await until(() => doc().title === '(2) xDev Agents', 'the title after the event');
    assert.equal(doc().querySelector('main [role="status"]').textContent, '2 agents need you', 'said to a screen reader too');
    assert.match(words(row('web')), /Which <b>card<\/b>\?/, 'the text of an agent is text');
    assert.equal(row('web').querySelector('b'), null);
    daemon.changeAgent('agent-web', { status: { state: 'idle', since: Date.now() } });
    daemon.changeAgent('agent-backend', { status: { state: 'working', since: Date.now() } });
    await until(() => doc().title === 'xDev Agents', 'the title without a number');
  });

  test('without an agent it shows the way to the first one', async () => {
    await open(data => Object.assign(data, { agents: [], tasks: [], projects: [], accounts: [] }));
    await until(() => /No agents yet/.test(page.text()), 'the empty page');
    page.click(page.button('Go to Accounts'));
    await until(() => /No Codex accounts yet/.test(page.text()), 'the Accounts page');
  });

  test('a connection that comes back reads everything again, because events were missed', async () => {
    await open();
    await until(() => row('docs'), 'the list');
    daemon.state.agents = daemon.state.agents.filter(agent => agent.name !== 'docs');
    daemon.drop();
    await until(() => !row('docs'), 'the list read again');
  });

  test('New agent: a trusted project, then it starts', async () => {
    await open();
    page.click(page.button('New agent'));
    await dialog(/A worktree of its own/);
    assert.equal(field('A worktree of its own').checked, true, 'a worktree is the default');
    page.click(page.button('Create and start', page.dialog()));
    await until(() => /Give the agent a name/.test(words(page.dialog())), 'the name is required');
    page.type(field('Name'), 'search');
    page.click(page.button('Create and start', page.dialog()));
    await closed();
    assert.deepEqual(call('/api/agents/add'), [{ name: 'search', account: daemon.state.accounts[0].id, project: '/home/me/code/shop', worktree: true, leader: false, bypass: false }]);
    assert.equal(call('/api/agents/start').length, 1);
    await until(() => named('Open search'), 'the agent in the list');
  });

  test('New agent: bypass only in a trusted project, after a yes that says what it means', async () => {
    await open();
    page.click(page.button('New agent'));
    await dialog(/A worktree of its own/);
    page.type(field('Name'), 'fast');
    choose(field('Project'), '/home/me/code/tools');
    await dialog(/tools is not trusted yet.*starts only when the project is trusted/);
    assert.equal(field('Bypass permissions').disabled, true);
    page.click(page.button('Trust it…', page.dialog()));
    await dialog(/Trust tools\?.*hooks/);
    page.click(page.button('Trust project', page.dialog()));
    await until(() => field('Bypass permissions') && !field('Bypass permissions').disabled, 'bypass offered');
    assert.equal(field('Name').value, 'fast', 'what was filled in is still there');
    page.click(field('Bypass permissions'));
    page.click(page.button('Create and start', page.dialog()));
    await dialog(/Let fast act without asking\?.*without asking you first/);
    assert.equal(call('/api/agents/add').length, 0, 'nothing is made before the yes');
    page.click(page.button('Create bypass agent', page.dialog()));
    await closed();
    assert.equal(call('/api/agents/add')[0].bypass, true);
  });

  test('New agent: a worktree only in a trusted project; the choice comes back with the trust', async () => {
    await open();
    const begin = async name => {
      page.click(page.button('New agent'));
      await dialog(/A worktree of its own/);
      page.type(field('Name'), name);
      choose(field('Project'), '/home/me/code/tools');
    };
    await begin('plain');
    const box = await until(() => field('A worktree of its own')?.disabled && field('A worktree of its own'), 'the choice that is not given');
    assert.equal(box.checked, false);
    assert.match(words(page.dialog()), /tools is not trusted yet.*in the folder of the project.*starts only .*trusted.*A worktree of its own ?Only in a trusted project\./);
    page.click(page.button('Create agent', page.dialog()));
    await closed();
    assert.equal(call('/api/agents/add')[0].worktree, false);
    await until(() => named('Open plain'), 'the agent, which was not refused');
    assert.match(page.text(), /plain was made\./);
    assert.doesNotMatch(page.text(), /not a git repository/);

    await begin('careful');
    page.click(await until(() => page.button('Trust it…', page.dialog()), 'the button'));
    await dialog(/Trust tools\?/);
    page.click(page.button('Trust project', page.dialog()));
    await until(() => field('A worktree of its own') && !field('A worktree of its own').disabled, 'the choice');
    assert.equal(field('A worktree of its own').checked, true, 'a worktree is the default again');
    page.click(page.button('Create and start', page.dialog()));
    await closed();
    assert.equal(call('/api/agents/add')[1].worktree, true);
  });

  test('Start in a project that is not trusted asks for the trust first', async () => {
    await open();
    page.click(await until(() => named('Start release'), 'the button'));
    await dialog(/Trust tools\?/);
    assert.equal(call('/api/agents/start').length, 0);
    page.click(page.button('Trust and start', page.dialog()));
    await until(() => call('/api/agents/start').length === 1, 'the start');
    assert.deepEqual(call('/api/projects/trust'), [{ path: '/home/me/code/tools', trusted: true }]);
    await closed();
  });

  test('Stop asks while the agent works; an idle one stops at once', async () => {
    await open();
    await until(() => row('docs'), 'the list');
    await menu('docs', 'Stop');
    await until(() => call('/api/agents/stop').length === 1, 'the stop');
    await menu('web', 'Stop');
    await dialog(/Stop web\?.*this turn ends unfinished/);
    page.click(page.button('Cancel', page.dialog()));
    await closed();
    assert.equal(call('/api/agents/stop').length, 1);
  });

  test('Rename and Leader', async () => {
    await open();
    await until(() => row('web'), 'the list');
    await menu('web', 'Rename…');
    await dialog(/Rename web/);
    page.type(field('Name'), 'frontend');
    page.click(page.button('Rename', page.dialog()));
    await until(() => named('Open frontend'), 'the new name');
    await menu('frontend', 'Leader');
    await until(() => /Leader/.test(words(row('web'))), 'the mark of a leader');
    assert.deepEqual(call('/api/agents/change'), [{ agent: 'agent-web', name: 'frontend' }, { agent: 'agent-web', leader: true }]);
  });

  test('Remove says what goes, and where a worktree is that was kept', async () => {
    await open();
    await until(() => row('web'), 'the list');
    await menu('release', 'Remove…');
    await dialog(/Remove release\?.*files of the project are not touched/);
    assert.doesNotMatch(words(page.dialog()), /git ignores/, 'only an agent with a worktree loses ignored files');
    page.click(page.button('Cancel', page.dialog()));
    await closed();

    daemon.keep({ path: '/home/me/.xdev-agents/worktrees/web', branch: 'xdev/agent/web' });
    await menu('web', 'Remove…');
    await dialog(/Remove web\?.*Files that git ignores, such as \.env or node_modules, do not count as changes and are deleted with it\./);
    assert.match(words(page.dialog()), /Its 2 open tasks go back to To do/);
    page.click(page.button('Remove agent', page.dialog()));
    await dialog(/The worktree of web is still there.*\/home\/me\/\.xdev-agents\/worktrees\/web.*xdev\/agent\/web/);
    assert.equal(row('web'), null, 'the agent left the list');
    page.click(page.button('Close', page.dialog()));
    await closed();
  });

  test('a request that fails says so on the page', async () => {
    await open();
    await until(() => row('docs'), 'the list');
    daemon.refuse('/api/agents/stop', 500, 'The terminal did not close.');
    await menu('docs', 'Stop');
    await until(() => /docs was not stopped.*The terminal did not close\./.test(page.text()), 'the reason');
    page.click(page.button('Dismiss'));
    await until(() => !/was not stopped/.test(page.text()), 'the message gone');
  });

  test('Open: the terminal, a message on the current task, and the tasks; no key reaches the terminal', async () => {
    await open();
    page.click(await until(() => named('Open backend'), 'the button'));
    await until(() => /Do you want to proceed\?/.test(words(doc().querySelector('.xterm-rows') ?? doc().body)), 'the screen of the terminal');
    assert.equal(words(doc().activeElement), 'backend', 'the focus is on the heading, not in the terminal');
    assert.match(page.text(), /Replies on “Payment endpoint”/);
    assert.match(page.text(), /backend asks something\. Answer it in the terminal/);
    assert.ok(card(2), 'its task');
    page.type(doc().querySelector('.app-message textarea'), 'Use the test key.');
    page.click(page.button('Send'));
    await until(() => call('/api/tasks/reply').length === 1, 'the reply');
    assert.deepEqual(call('/api/tasks/reply'), [{ task: 'task-2', text: 'Use the test key.' }]);
    // The daemon keeps the card in Needs you, because the question is still open: the page shows that, not Doing.
    await until(() => /Waiting/.test(words(card(2))), 'the message on the card');
    assert.match(words(doc().querySelector('.app-agent-tasks')), /^Needs you 1/);
    assert.equal(doc().querySelector('.app-message textarea').value, '', 'the field is empty again');
    assert.equal(daemon.typed.size, 0, 'nothing was typed into a terminal');

    page.click(page.button('All agents'));
    await until(() => doc().activeElement === named('Open backend'), 'the focus back on the button it came from');
  });

  test('a message that was refused stays in the field', async () => {
    await open(data => { data.tasks = []; });
    page.click(await until(() => named('Open web'), 'the button'));
    await until(() => /Makes a new task/.test(page.text()), 'the message field');
    daemon.refuse('/api/tasks/add', 409, 'There are too many tasks.');
    page.type(doc().querySelector('.app-message textarea'), 'Look at the cart\nIt is slow.');
    page.click(page.button('Send'));
    await until(() => /The message was not sent.*There are too many tasks\./.test(page.text()), 'the reason');
    assert.equal(doc().querySelector('.app-message textarea').value, 'Look at the cart\nIt is slow.');
    page.click(page.button('Send'));
    await until(() => call('/api/tasks/add').length === 2, 'the second try');
    assert.deepEqual(call('/api/tasks/add')[1], { project: '/home/me/code/shop', title: 'Look at the cart', text: 'Look at the cart\nIt is slow.', agent: 'agent-web' });
  });

  test('a hold says why messages wait and what Send now does; without a message it does not say that one waits', async () => {
    await open();
    page.click(await until(() => named('Open docs'), 'the button'));
    await until(() => /Messages wait.*input field of docs.*Send now sends .*stands there.*clear .*first/.test(page.text()), 'the reason');
    assert.match(words(card(6)), /Waiting.*held back/);
    page.click(page.button('Send now'));
    await until(() => !/Messages wait/.test(page.text()), 'the hold gone');
    assert.deepEqual(call('/api/agents/send-now'), [{ agent: 'agent-docs' }]);

    daemon.changeTask('task-6', { messages: [] });
    daemon.changeAgent('agent-docs', { hold: 'typed' });
    await until(() => /input field of docs/.test(page.text()), 'the hold');
    assert.doesNotMatch(page.text(), /Messages wait/);
    assert.equal(page.button('Send now'), undefined);
  });

  test('an idle agent whose turn failed or that is blocked is in Needs you, in the title, and shows the text', async () => {
    await open();
    await until(() => row('web'), 'the list');
    const group = name => row(name).closest('section').dataset.state;
    daemon.failTurn('agent-web', 'task-3', 'Please run /login');
    await until(() => group('web') === 'needs', 'the failed one in Needs you');
    assert.match(words(row('web')), /Needs you.*Please run \/login/);
    await until(() => doc().title === '(2) xDev Agents', 'the title');
    assert.equal(doc().querySelector('main [role="status"]').textContent, '2 agents need you');
    daemon.block('agent-docs', 'task-6', 'Who approves a refund?');
    await until(() => group('docs') === 'needs' && doc().title === '(3) xDev Agents', 'the blocked one too');
    assert.match(words(row('docs')), /Needs you.*Who approves a refund\?/);
    page.click(named('Open docs'));
    await until(() => /Replies on “Describe the refund process”/.test(page.text()), 'the message goes to the task that asks');
    // The answer is on its way: the card is in Doing, and nothing is asked any more.
    daemon.changeTask('task-6', { column: 'doing' });
    await until(() => doc().title === '(2) xDev Agents', 'the title after the answer');
  });

  test('what the daemon noted of an agent is in the list and on its page', async () => {
    const lost = 'The earlier conversation was not found, so a new one began.';
    await open(data => { const docs = data.agents.find(agent => agent.name === 'docs'); docs.status.detail = lost; delete docs.hold; data.tasks = []; });
    await until(() => row('docs'), 'the list');
    assert.ok(words(row('docs')).includes(lost));
    page.click(named('Open docs'));
    await until(() => page.text().includes(lost), 'the page of the agent');
    page.click(page.button('All agents'));
    page.click(await until(() => named('Open release'), 'the stopped one'));
    await until(() => /Claude Code ended with code 1\..*tools is not trusted/.test(page.text()), 'why it stopped, and what a start needs');
  });

  test('a reply stays with the task it was begun for, says so when another one comes up, and can change', async () => {
    await open(data => { delete data.agents.find(agent => agent.name === 'docs').hold; });
    page.click(await until(() => named('Open docs'), 'the button'));
    await until(() => /Replies on “Describe the refund process”/.test(page.text()), 'the current task');
    const box = () => doc().querySelector('.app-message textarea');
    page.type(box(), 'Support approves');
    daemon.changeTask('task-7', {});
    await until(() => /This reply is for “Describe the refund process”.*“Glossary”/.test(page.text()), 'the word about the other task');
    page.type(box(), 'Support approves it.');
    page.click(page.button('Send'));
    await until(() => call('/api/tasks/reply').length === 1, 'the reply');
    assert.deepEqual(call('/api/tasks/reply')[0], { task: 'task-6', text: 'Support approves it.' });

    await until(() => box().value === '', 'the empty field');
    page.type(box(), 'Sort them.');
    daemon.changeTask('task-7', {});
    await until(() => page.button('Reply on that one instead'), 'the choice');
    page.click(page.button('Reply on that one instead'));
    await until(() => /Replies on “Glossary”/.test(page.text()) && !/This reply is for/.test(page.text()), 'the other task');
    page.click(page.button('Send'));
    await until(() => call('/api/tasks/reply').length === 2, 'the second reply');
    assert.deepEqual(call('/api/tasks/reply')[1], { task: 'task-7', text: 'Sort them.' });
  });

  test('a reply whose task is gone waits until the person says where it goes', async () => {
    await open(data => { data.tasks = data.tasks.filter(task => task.id !== 'task-7'); });
    page.click(await until(() => named('Open docs'), 'the button'));
    page.type(await until(() => doc().querySelector('.app-message textarea'), 'the field'), 'Finance.');
    daemon.state.tasks = daemon.state.tasks.filter(task => task.id !== 'task-6');
    daemon.emit({ type: 'task.removed', task: 'task-6' });
    await until(() => /cannot take it any more/.test(page.text()), 'the word about it');
    page.click(page.button('Send'));
    await until(() => /The message was not sent.*Choose/.test(page.text()), 'the refusal');
    assert.equal(call('/api/tasks/add').length + call('/api/tasks/reply').length, 0);
    page.click(page.button('Make a new task instead'));
    await until(() => /Makes a new task/.test(page.text()), 'the choice');
    page.click(page.button('Send'));
    await until(() => call('/api/tasks/add').length === 1, 'the new task');
  });

  test('what is typed after Enter stays, for the same task', async () => {
    await open(data => { data.tasks = []; delete data.agents.find(agent => agent.name === 'docs').hold; });
    page.click(await until(() => named('Open docs'), 'the button'));
    const box = await until(() => doc().querySelector('.app-message textarea'), 'the field');
    const fetch = page.window.fetch;
    let answer;
    page.window.fetch = async (path, init) => { if (path === '/api/tasks/add') await new Promise(resolve => { answer = resolve; }); return fetch(path, init); };
    page.type(box, 'First');
    page.click(page.button('Send'));
    await until(() => answer, 'the request');
    page.type(box, 'First. And the second');
    answer();
    await until(() => box.value === '. And the second', 'what was not sent');
    page.click(page.button('Send'));
    await until(() => call('/api/tasks/reply').length === 1, 'the second message');
    assert.deepEqual(call('/api/tasks/reply')[0], { task: daemon.state.tasks[0].id, text: '. And the second' });
  });

  test('for an agent that works on something else, what is typed after a new task is a task of its own', async () => {
    await open(data => { data.tasks = []; });
    page.click(await until(() => named('Open web'), 'the button'));
    const box = await until(() => doc().querySelector('.app-message textarea'), 'the field');
    for (const [index, text] of ['First', 'Second'].entries()) {
      page.type(box, text);
      page.click(page.button('Send'));
      await until(() => call('/api/tasks/add').length === index + 1 && box.value === '', text);
    }
    assert.deepEqual(daemon.state.tasks.map(task => [task.title, task.column]), [['First', 'todo'], ['Second', 'todo']]);
  });

  test('New task keeps what was begun when it is closed, and can start empty', async () => {
    await open();
    await until(() => !page.button('New task').disabled, 'the agents');
    page.click(page.button('New task'));
    await dialog(/What the agent should do/);
    page.type(field('Title'), 'Cart');
    page.type(field('What the agent should do'), 'A long text');
    page.dialog().dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await closed();
    page.click(page.button('New task'));
    await dialog(/began before/);
    assert.deepEqual([field('Title').value, field('What the agent should do').value], ['Cart', 'A long text']);
    assert.equal(page.dialog().querySelector('button, input, textarea, select'), field('Title'), 'the first control gets the focus: Enter there must not empty the form');
    page.click(page.button('Create task', page.dialog()));
    await closed();
    page.click(page.button('New task'));
    await dialog(/What the agent should do/);
    assert.equal(field('Title').value, '', 'a task that was made is no draft');
    page.type(field('Title'), 'Other');
    page.click(page.button('Cancel', page.dialog()));
    await closed();
    page.click(page.button('New task'));
    await dialog(/began before/);
    page.click(page.button('Start empty', page.dialog()));
    await until(() => field('Title').value === '' && !/began before/.test(words(page.dialog())), 'the empty form');
  });

  test('a list that could not be read again says so, with Try again', async () => {
    await open();
    await until(() => row('docs'), 'the list');
    daemon.refuse('/api/agents', 500, 'Internal error.');
    daemon.state.agents = daemon.state.agents.filter(agent => agent.name !== 'docs');
    daemon.drop();
    await until(() => /The agents could not be read again.*Internal error\./.test(page.text()), 'the word about it');
    assert.ok(row('docs'), 'the list that was there');
    page.click(page.button('Try again'));
    await until(() => !row('docs') && !/could not be read again/.test(page.text()), 'the list of now');
  });

  test('accounts or projects that do not load are said, and are not taken for none', async () => {
    const data = Object.assign(sample(), { agents: [], tasks: [] });
    daemon = await startStandIn(data);
    daemon.refuse('/api/accounts', 500, 'Internal error.');
    page = loadPage(daemon.url, daemon.port, { realSockets: true });
    started.push({ daemon, page });
    await until(() => /The accounts did not load.*Internal error\./.test(page.text()) && /No agents yet/.test(page.text()), 'the word about it');
    assert.equal(page.button('Go to Accounts'), undefined, 'there are accounts');
    assert.equal(page.button('New agent').disabled, true);
    page.click(page.button('Try again'));
    await until(() => page.button('Make an agent') && !page.button('New agent').disabled, 'the last step');
    assert.doesNotMatch(page.text(), /did not load/);
  });

  test('New agent stays open when the projects cannot be read again after the trust', async () => {
    await open();
    page.click(page.button('New agent'));
    await dialog(/A worktree of its own/);
    page.type(field('Name'), 'fast');
    choose(field('Project'), '/home/me/code/tools');
    page.click(await until(() => page.button('Trust it…', page.dialog()), 'the button'));
    await dialog(/Trust tools\?/);
    daemon.refuse('/api/projects', 500, 'Internal error.');
    page.click(page.button('Trust project', page.dialog()));
    await until(() => field('Name')?.value === 'fast' && !field('Bypass permissions').disabled, 'the form, with the project trusted');
    await until(() => /The projects could not be read again/.test(page.text()), 'the word about it');
    assert.ok(field('Name'), 'still open');
  });

  test('Stop asks for a Codex agent and at a limit, and says by CLI what a start does', async () => {
    await open(data => { data.agents.find(agent => agent.name === 'docs').status = { state: 'limit', since: Date.now(), detail: 'You have hit your limit' }; });
    await until(() => row('tests'), 'the list');
    await menu('tests', 'Stop');
    await dialog(/Stop tests\?.*not known.*goes on with the last conversation in its folder/);
    page.click(page.button('Cancel', page.dialog()));
    await closed();
    await menu('docs', 'Stop');
    await dialog(/Stop docs\?.*limit.*goes on with the same conversation/);
    page.click(page.button('Cancel', page.dialog()));
    await closed();
    assert.equal(call('/api/agents/stop').length, 0);
    page.click(named('Open docs'));
    await until(() => /does not end by itself/.test(page.text()), 'what ends the limit');
    page.click(page.button('All agents'));
    daemon.changeAgent('agent-tests', { worktree: undefined, terminal: undefined, status: { state: 'stopped', since: Date.now() } });
    page.click(await until(() => named('Open tests'), 'the button'));
    await until(() => /tests is stopped.*A start begins a new conversation/.test(page.text()), 'the stopped Codex agent');
  });

  test('the removal of an account or a project names the agents that cannot be started any more', async () => {
    await open();
    page.click(page.button('Accounts'));
    page.click(await until(() => named('Remove Work'), 'the button'));
    await dialog(/Remove Work\?.*backend, leader and release.*cannot be started any more/);
    page.click(page.button('Remove account', page.dialog()));
    await closed();
    page.click(page.button('Projects'));
    page.click(await until(() => named('Remove handbook'), 'the button'));
    await dialog(/Remove handbook\?.*docs.*cannot be started again until/);
    page.click(page.button('Cancel', page.dialog()));
    await closed();
    page.click([...doc().querySelectorAll('nav button')].find(button => /^Agents/.test(button.textContent)));
    page.click(await until(() => named('Open backend'), 'the agent without an account'));
    await until(() => /account was removed/.test(page.text()), 'why it takes no message');
    assert.doesNotMatch(page.text(), /goes out when it was started/);
    assert.equal(doc().querySelector('.app-message'), null);
  });

  test('a blocked card keeps its report and Reply while another task of its agent asks', async () => {
    await open();
    await tab('tasks');
    const at = Date.now();
    daemon.changeTask('task-4', { agent: 'agent-backend', column: 'needs', report: { kind: 'blocked', text: 'Which provider?', at: at - 20.5 * 60_000 }, messages: [{ id: 'old', text: 'x', at: at - 40 * 60_000, state: 'delivered' }] });
    await until(() => column('needs').contains(card(4)), 'the blocked card');
    assert.match(words(card(4)), /backend is blocked.*Which provider\?/);
    assert.doesNotMatch(words(card(4)), /npm install/);
    assert.ok(named('Reply on Error texts of the payment form'));
    assert.match(words(card(2)), /npm install stripe/);
    // A message on a task does not begin its time again.
    daemon.changeTask('task-4', {});
    assert.match(words(card(4)), /20 min/);
    assert.doesNotMatch(words(card(3)), /\d (s|min)/, 'of a task in Doing the time is not known');
  });

  /** The page's own WebSocket, except that the streams of terminals do what `stream` says. */
  const streams = stream => {
    const Real = page.window.WebSocket;
    page.window.WebSocket = class { static OPEN = 1; constructor(address, protocols) { return address.includes('/term/') ? stream(address) : new Real(address, protocols); } };
    return () => { page.window.WebSocket = Real; };
  };

  test('a terminal that cannot be reached says so with a way on, also when the socket only fails or never answers', async () => {
    await open();
    await until(() => row('backend'), 'the list');
    // What Chrome does with an address the CSP does not allow: an error, and no close.
    let back = streams(() => { const socket = { readyState: 3, close() {} }; setTimeout(() => socket.onerror?.({})); return socket; });
    page.click(named('Open backend'));
    await until(() => /This terminal is not connected/.test(page.text()), 'the failed one');
    back();
    page.click(page.button('Reconnect'));
    await until(() => /Do you want to proceed/.test(words(doc().querySelector('.xterm-rows') ?? doc().body)), 'the terminal');
    assert.doesNotMatch(page.text(), /not connected/);

    const { setTimeout: wait } = page.window;
    page.window.setTimeout = (run, ms, ...rest) => wait(run, ms >= 5_000 ? 20 : ms, ...rest);
    let closedSocket = false;
    back = streams(() => ({ readyState: 0, close() { closedSocket = true; } }));
    page.click(page.button('All agents'));
    page.click(await until(() => named('Open web'), 'the button'));
    await until(() => /This terminal is not connected/.test(page.text()), 'the silent one');
    assert.equal(closedSocket, true);
    back();
    page.window.setTimeout = wait;
  });

  test('a switch gives the terminal to a screen reader, and is kept', async () => {
    await open();
    page.click(await until(() => named('Open backend'), 'the button'));
    const reader = await until(() => doc().querySelector('.app-term-bar [role="switch"]'), 'the switch');
    assert.equal(doc().querySelector('.xterm-accessibility'), null);
    page.click(reader);
    await until(() => doc().querySelector('.xterm-accessibility'), 'the text for a screen reader');
    assert.equal(page.window.localStorage.getItem('xdev-agents.screen-reader'), 'on');
    page.click(page.button('All agents'));
    page.click(await until(() => named('Open web'), 'the button'));
    await until(() => doc().querySelector('.xterm-accessibility'), 'the next terminal too');
    page.click(doc().querySelector('.app-term-bar [role="switch"]'));
    await until(() => !doc().querySelector('.xterm-accessibility'), 'off again');
    assert.equal(page.window.localStorage.getItem('xdev-agents.screen-reader'), null);
  });

  test('an agent that lost its tools says that it has to be stopped and started once', async () => {
    await open(data => { data.agents.find(agent => agent.name === 'docs').toolsLost = true; });
    await until(() => row('docs'), 'the list');
    assert.match(words(row('docs')), /Stop and start once/);
    page.click(named('Open docs'));
    await until(() => /Stop docs and start it once/.test(page.text()), 'the reason');
    page.click(page.button('Stop'));
    await until(() => /docs is stopped/.test(page.text()), 'the stopped agent');
    page.click(page.button('Start docs'));
    await until(() => /The terminal of docs/.test(words(doc().querySelector('.xterm-rows') ?? doc().body)), 'the terminal again');
    assert.doesNotMatch(page.text(), /start it once/);
  });

  test('a Codex agent has a terminal, and says why it gets no tasks', async () => {
    await open();
    page.click(await until(() => named('Open tests'), 'the button'));
    await until(() => /Messages and tasks/.test(page.text()), 'the reason');
    assert.match(page.text(), /Codex/);
    assert.equal(doc().querySelector('.app-message'), null);
    assert.equal(page.button('New task'), undefined);
  });

  test('Tasks: five columns, for all projects or for one', async () => {
    await open();
    await tab('tasks');
    const titles = [...doc().querySelectorAll('[data-column]')].map(element => element.dataset.column);
    assert.deepEqual(titles, ['todo', 'doing', 'needs', 'check', 'done']);
    assert.ok(column('needs').contains(card(2)));
    assert.match(words(card(2)), /from leader/);
    assert.match(words(card(6)), /Last message of docs.*I wrote docs\/refunds\.md/);
    assert.match(words(card(9)), /Dropped/);
    choose(doc().querySelector('.app-filter select'), '/home/me/code/handbook');
    await until(() => !card(2), 'only the tasks of the project');
    assert.ok(card(6) && card(7));
  });

  test('Tasks: New task, assign, reply, done and drop', async () => {
    await open();
    await tab('tasks');
    page.click(page.button('New task'));
    await dialog(/What the agent should do/);
    page.type(field('Title'), 'Search field');
    choose(field('Project'), '/home/me/code/shop');
    await until(() => [...field('Agent').options].some(option => option.value === 'agent-web'), 'the agents of the project');
    assert.ok(![...field('Agent').options].some(option => option.value === 'agent-tests'), 'a Codex agent gets none');
    page.click(page.button('Create task', page.dialog()));
    await closed();
    assert.deepEqual(call('/api/tasks/add'), [{ project: '/home/me/code/shop', title: 'Search field', text: 'Search field' }]);

    page.click(named('Assign Look for unused packages'));
    await dialog(/Assign “Look for unused packages”/);
    choose(field('Agent'), 'agent-web');
    page.click(page.button('Assign task', page.dialog()));
    await closed();
    assert.deepEqual(call('/api/tasks/assign'), [{ task: 'task-5', agent: 'agent-web' }]);

    page.click(named('Reply on Describe the refund process'));
    await dialog(/Messages to docs/);
    page.type(page.dialog().querySelector('textarea'), 'Finance approves it.');
    page.click(page.button('Send', page.dialog()));
    await until(() => column('doing').contains(card(6)), 'the card where the daemon put it');
    page.click(named('Close', page.dialog()));
    await closed();

    page.click(named('Done: Glossary'));
    await until(() => column('done').contains(card(7)), 'the closed task');
    await menu('Checkout page', 'Drop…');
    await dialog(/Drop “Checkout page”\?.*web is not stopped/);
    page.click(page.button('Drop task', page.dialog()));
    await until(() => column('done').contains(card(3)), 'the dropped task');
    await closed();
    await menu('Checkout page', 'Reply…');
    await dialog(/A reply opens this task again/);
    page.type(page.dialog().querySelector('textarea'), 'Do it after all.');
    page.click(page.button('Send', page.dialog()));
    await until(() => column('doing').contains(card(3)), 'the task open again');
    assert.deepEqual(call('/api/tasks/close'), [{ task: 'task-7' }, { task: 'task-3', dropped: true }]);
  });

  test('a message that did not arrive says that it holds the next tasks back, with Reply, where it does', async () => {
    await open(data => {
      data.tasks.find(task => task.id === 'task-3').messages[0].state = 'notDelivered';
      data.tasks.find(task => task.id === 'task-7').messages[0].state = 'withheld';
      // As the daemon leaves a task whose agent was removed before it confirmed the message.
      Object.assign(data.tasks.find(task => task.id === 'task-5'), { messages: [{ id: 'old', text: 'x', at: Date.now(), state: 'notDelivered' }] });
    });
    await tab('tasks');
    assert.match(words(card(3)), /Not delivered.*web did not confirm it.*The next tasks of web wait until you reply or close this one\./);
    assert.match(words(card(7)), /Not sent.*input field/);
    assert.doesNotMatch(words(card(7)), /next tasks/, 'one to check holds nothing back');
    assert.doesNotMatch(words(card(5)), /Not delivered/, 'one in To do is not told yet');
    assert.ok(named('Reply on Checkout page'), 'a reply from Doing');
    daemon.changeTask('task-3', { messages: [{ ...daemon.state.tasks.find(task => task.id === 'task-3').messages[0], state: 'delivered' }] });
    await until(() => !/Not delivered/.test(words(card(3))), 'the card after the event');
  });

  test('two tasks of one agent can be in Doing', async () => {
    await open();
    await tab('tasks');
    daemon.changeTask('task-4', { column: 'doing', messages: [{ id: 'x', text: 'And the empty card?', at: Date.now(), state: 'waiting' }] });
    await until(() => column('doing').contains(card(4)), 'the second task');
    assert.ok(column('doing').contains(card(3)));
    assert.match(words(card(4)), /Waiting.*goes out when web is idle/);
  });

  test('markup in a task stays text', async () => {
    const markup = '<img src=x onerror="document.title=1"> [a](javascript:alert(1))';
    await open(data => { Object.assign(data.tasks.find(task => task.id === 'task-7'), { title: markup, text: markup, report: { kind: 'done', text: markup, at: Date.now() } }); });
    await tab('tasks');
    assert.ok(words(card(7)).includes(markup));
    page.click(card(7));
    await dialog(/What to do/);
    assert.ok(words(page.dialog()).includes(markup));
    assert.equal(doc().querySelector('main img, [role="dialog"] img, a[href^="javascript"]'), null);
  });

  test('Accounts: a sign-in of this computer is linked, marked, and stays when the account goes', async () => {
    await open();
    page.click(page.button('Accounts'));
    await until(() => named('Remove Personal'), 'the accounts');
    page.click(page.button('Use a sign-in of this computer'));
    await dialog(/nothing in it is copied/);
    page.click(page.button('Use this sign-in', page.dialog()));
    await until(() => /Enter the path of the folder/.test(words(page.dialog())), 'the folder is required');
    page.type(field('Name'), 'Mine');
    page.type(field('Folder with the sign-in'), '/home/me/.claude');
    daemon.refuse('/api/accounts/link', 400, 'There is no such folder.');
    page.click(page.button('Use this sign-in', page.dialog()));
    await until(() => /The account was not added\. There is no such folder\./.test(words(page.dialog())), 'the refusal');
    page.click(page.button('Use this sign-in', page.dialog()));
    await until(() => !page.dialog() && named('Remove Mine'), 'the account');
    assert.deepEqual(call('/api/accounts/link')[1], { provider: 'claude', name: 'Mine', path: '/home/me/.claude' });
    assert.match(page.text(), /Mine ?This computer/);
    page.click(named('Remove Mine'));
    await dialog(/belongs to this computer and stays as it is/);
    assert.doesNotMatch(words(page.dialog()), /deletes its folder/);
  });
});
