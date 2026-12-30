const assert = require('node:assert/strict');
const { test, describe, after } = require('node:test');
const { FirstStart, startName } = require('../dist/web/start.js');
const { loadPage, until } = require('../e2e/web-harness.cjs');
const { sample, startStandIn } = require('./agents-stand-in.cjs');

// The form that makes the first agent (src/web/start.ts and StartForm.tsx): its steps one after the other, each of them failing once, and
// what a person changes in between. The built page in jsdom against the stand-in; the keys and the looks are in e2e/run-agents-web.cjs.

describe('the name of the first agent', () => {
  const named = (name, others = []) => startName({ path: '/p', name }, others.map(other => ({ project: '/p', name: other })));
  test('comes from the folder and is one the daemon takes', () => {
    assert.equal(named('shop'), 'shop-agent');
    assert.equal(named('Giỏ hàng'), 'Giỏ hàng-agent');
    assert.equal(named('/'), 'agent');
    assert.equal(named('C:\\'), 'C-agent');
    assert.equal(named('a\u202eb\n'), 'ab-agent');
    assert.ok(named('😀'.repeat(90) + 'x').length <= 80);
    assert.equal(named('x'.repeat(300)).length, 36);
  });
  test('is free in the project', () => {
    assert.equal(named('shop', ['Shop-Agent', 'shop-agent-2']), 'shop-agent-3');
    assert.equal(startName({ path: '/p', name: 'shop' }, [{ project: '/q', name: 'shop-agent' }]), 'shop-agent');
  });
});

test('the trust goes with the folder it was given to', () => {
  const start = new FirstStart();
  start.change({ typed: '/a', project: '' });
  start.change({ trust: '/a' });
  start.change({ text: 'work', account: 'claude:1' });
  assert.equal(start.state.trust, '/a');
  start.change({ typed: '/ab' });
  assert.equal(start.state.trust, undefined);
  start.change({ trust: '/ab' });
  start.change({ project: '/c' });
  assert.equal(start.state.trust, undefined);
});

describe('the form for the first agent', () => {
  let daemon, page;
  const started = [];
  const shop = '/home/me/code/shop', other = '/home/me/code/notes', work = 'Empty the cart with one button.\nAnd a test for it.';
  const nothing = { agents: [], tasks: [], projects: [], accounts: [], folders: { [shop]: true, [other]: false } };
  /** A computer with Claude Code signed in and nothing in the app, or with what `more` says. */
  async function open(more = { ownSignIn: true }) {
    daemon = await startStandIn({ ...sample(), ...structuredClone({ ...nothing, ...more }) });
    page = loadPage(daemon.url, daemon.port, { realSockets: true });
    started.push({ daemon, page });
    await until(() => form() && daemon.connected() === 1, 'the form');
  }
  const doc = () => page.window.document;
  const words = element => element.textContent.replace(/\s+/g, ' ').trim();
  const form = () => doc().querySelector('.app-start form');
  const field = label => { const text = [...form().querySelectorAll('label')].find(item => words(item).startsWith(label)); return text && (text.control ?? doc().getElementById(text.htmlFor)); };
  const choose = (select, value) => { assert.ok([...select.options].some(option => option.value === value), `${value} can be chosen`); select.value = value; select.dispatchEvent(new page.window.Event('change', { bubbles: true })); };
  const press = () => page.click(page.button('Start', form()));
  const calls = () => daemon.calls.map(call => call.path);
  const count = path => calls().filter(call => call === path).length;
  const fill = (path = shop) => {
    if (path) page.type(field('Folder of the project'), path);
    page.type(field('What is to be done'), work);
    if (!field('I trust').checked) page.click(field('I trust'));
  };
  const failed = title => until(() => title.test(form().querySelector('[role="alert"]')?.textContent ?? '') && !page.button('Start', form()).disabled, `the word ${title}`);
  const opened = name => until(() => doc().querySelector('[data-focus-home]')?.textContent === name && doc().querySelector('.app-agent'), `the page of ${name}`);

  after(async () => { for (const { daemon: server, page: shown } of started) { assert.deepEqual(shown.errors, []); shown.close(); await server.stop(); } });

  const everything = ['/api/accounts/link', '/api/projects/add', '/api/projects/trust', '/api/agents/add', '/api/agents/start', '/api/tasks/add'];

  test('goes from an empty computer to an agent with its task, and opens it', async () => {
    await open();
    assert.match(words(form()), /The sign-in of this computer \(~\/\.claude\)/);
    assert.match(words(form()), /That lets agents start in this folder.*without asking first\./);
    assert.equal(page.button('More choices…'), undefined, 'the dialog could make nothing yet');
    fill();
    press();
    await opened('shop-agent');
    assert.deepEqual(calls().filter(path => everything.includes(path)), everything);
    const body = path => daemon.calls.find(call => call.path === path).body;
    assert.deepEqual(body('/api/accounts/link'), { provider: 'claude', name: 'This computer', path: '~/.claude' });
    const [account] = daemon.state.accounts, [agent] = daemon.state.agents, [task] = daemon.state.tasks;
    assert.deepEqual(body('/api/agents/add'), { name: 'shop-agent', account: account.id, project: shop, worktree: true });
    assert.deepEqual([task.agent, task.title, task.text, task.column], [agent.id, 'Empty the cart with one button.', work, 'doing']);
    await until(() => /shop-agent was made\./.test(page.text()), 'the word about it');
    assert.doesNotMatch(page.text(), /not a git repository/);
    page.click(page.button('All agents'));
    await until(() => doc().querySelector(`[data-focus-key="agent:${agent.id}"]`), 'the list');
    assert.equal(form(), null);
  });

  test('says what is missing, and asks nothing of the daemon before', async () => {
    await open();
    press();
    await until(() => /Enter the folder of the project\./.test(words(form())), 'the words at the fields');
    assert.match(words(form()), /Write what the agent should do\..*An agent starts only in a folder you trust\./);
    assert.equal(doc().activeElement, field('Folder of the project'), 'the keyboard goes to the first of them');
    page.type(field('Folder of the project'), shop);
    page.type(field('What is to be done'), 'x'.repeat(8_001));
    press();
    await until(() => doc().activeElement === field('What is to be done'), 'the next one');
    assert.match(words(form()), /at most 8,000 characters/);
    page.type(field('What is to be done'), work);
    press();
    await until(() => doc().activeElement === field('I trust'), 'the last one');
    assert.deepEqual(daemon.calls, []);
  });

  const steps = [
    ['/api/accounts/link', /The sign-in of this computer was not added/], ['/api/projects/add', /The project was not added/], ['/api/projects/trust', /The project was not trusted/],
    ['/api/agents/add', /The agent was not made/], ['/api/agents/start', /The agent was made but did not start/], ['/api/tasks/add', /The agent runs but did not get the task/]
  ];
  for (const [path, title] of steps) {
    test(`${path} that fails is named, and a second Start goes on from there`, async () => {
      await open();
      fill();
      daemon.refuse(path, 409, 'Not <b>now</b>.');
      press();
      await failed(title);
      assert.match(words(form()), /Not <b>now<\/b>\./, 'the answer of the daemon, as text');
      assert.equal(field('What is to be done').value, work);
      assert.equal(doc().activeElement, page.button('Start', form()), 'Enter tries again');
      // Another text is what the agent gets.
      page.type(field('What is to be done'), 'Something else');
      press();
      await opened('shop-agent');
      for (const step of everything) assert.equal(count(step), step === path ? 2 : 1, `${step} after ${path} failed`);
      assert.deepEqual([daemon.state.accounts.length, daemon.state.projects.length, daemon.state.agents.length], [1, 1, 1]);
      assert.deepEqual(daemon.state.tasks.map(task => task.text), ['Something else']);
    });
  }

  test('stays while its agent comes with the events, and shows what it does', async () => {
    await open();
    fill();
    const answer = daemon.hold('/api/agents/add');
    press();
    await until(() => daemon.state.agents.length === 1 && /Making the agent…/.test(words(form())), 'the agent in the daemon');
    // An event after it is on the page, so that of the agent is too.
    daemon.changeAgent(daemon.state.agents[0].id, { status: { state: 'stopped', since: Date.now(), detail: 'Later.' } });
    await new Promise(done => setTimeout(done, 100));
    assert.ok(form(), 'the form');
    assert.equal(field('What is to be done').value, work);
    assert.equal(field('What is to be done').disabled, true);
    press();
    page.click(page.button('Accounts'));
    await until(() => /No Codex accounts yet/.test(page.text()), 'another page');
    page.click([...doc().querySelectorAll('nav button')].find(button => words(button).startsWith('Agents')));
    await until(() => form() && /Making the agent…/.test(words(form())), 'the form, which still works');
    answer();
    await opened('shop-agent');
    assert.equal(count('/api/agents/add'), 1);
  });

  test('an answer that was lost does not make a second agent', async () => {
    await open();
    fill();
    const answer = daemon.hold('/api/agents/add');
    press();
    await until(() => daemon.state.agents.length === 1, 'the agent in the daemon');
    answer('lost');
    await failed(/The agent was not made/);
    press();
    await opened('shop-agent');
    assert.equal(count('/api/agents/add'), 1);
    assert.equal(daemon.state.tasks[0].agent, daemon.state.agents[0].id);
  });

  test('a project that is added meanwhile takes neither the place nor the trust of the typed folder', async () => {
    await open();
    fill();
    page.click(page.button('Projects'));
    await until(() => /No projects yet/.test(page.text()), 'the Projects page');
    daemon.state.projects.push({ path: other, name: 'notes', trusted: false, missing: false });
    page.click(page.button('Agents'));
    await until(() => form() && field('Project'), 'the form with a project to choose');
    assert.equal(field('Project').value, '');
    assert.equal(field('Folder of the project').value, shop);
    assert.equal(field('I trust').checked, true);
    choose(field('Project'), other);
    await until(() => !field('Folder of the project'), 'the project in its place');
    assert.equal(field('I trust').checked, false);
  });

  test('another folder after a failure takes the first agent back, and asks for the trust again', async () => {
    await open();
    fill();
    daemon.refuse('/api/agents/start', 409, 'Claude Code was not found on this computer.');
    press();
    await failed(/did not start/);
    const [first] = daemon.state.agents;
    choose(field('Project'), '');
    page.type(field('Folder of the project'), other);
    assert.equal(field('I trust').checked, false);
    press();
    await until(() => /Tick this to go on/.test(words(form())), 'the trust is missing');
    page.click(field('I trust'));
    daemon.keep({ path: '/data/worktrees/1', branch: 'xdev/agent/shop-agent' });
    press();
    await opened('notes-agent');
    assert.deepEqual(daemon.calls.filter(call => call.path === '/api/agents/remove').map(call => call.body), [{ agent: first.id }]);
    assert.deepEqual(daemon.state.agents.map(agent => [agent.name, agent.project]), [['notes-agent', other]]);
    assert.match(page.text(), /notes is not a git repository, so it works in the project's folder\./);
    assert.match(page.text(), /The worktree of shop-agent is still there.*\/data\/worktrees\/1, branch xdev\/agent\/shop-agent/);
    assert.equal(count('/api/accounts/link'), 1);
  });

  const [one, two] = sample().accounts, projects = [{ path: shop, name: 'shop', trusted: true, missing: false }, { path: other, name: 'notes', trusted: false, missing: false }];

  test('another account after a failure is the one the agent gets', async () => {
    await open({ accounts: [one, two], projects });
    assert.equal(field('I trust'), undefined, 'the project is trusted already');
    page.type(field('What is to be done'), work);
    daemon.refuse('/api/tasks/add', 500, 'Internal error.');
    press();
    await failed(/did not get the task/);
    choose(field('Account'), two.id);
    press();
    await opened('shop-agent');
    assert.deepEqual(daemon.state.agents.map(agent => agent.account), [two.id]);
    assert.deepEqual(daemon.state.tasks.map(task => task.agent), [daemon.state.agents[0].id]);
    assert.equal(count('/api/projects/trust') + count('/api/projects/add') + count('/api/accounts/link'), 0);
  });

  test('without an account it leads to Accounts and keeps what was typed', async () => {
    await open({ accounts: [sample().accounts[2]] });
    assert.match(words(form()), /An agent needs an account of Claude Code.*Codex and Gemini agents get no tasks/);
    assert.equal(page.button('Start', form()).disabled, true);
    page.type(field('Folder of the project'), shop);
    page.type(field('What is to be done'), work);
    page.click(page.button('Go to Accounts'));
    await until(() => /No Claude Code accounts yet/.test(page.text()), 'the Accounts page');
    daemon.state.accounts.push(one);
    page.click([...doc().querySelectorAll('nav button')].find(button => words(button).startsWith('Agents')));
    await until(() => form() && field('Account'), 'the form with the account');
    assert.deepEqual([...field('Account').options].map(words), ['Work']);
    assert.deepEqual([field('Folder of the project').value, field('What is to be done').value], [shop, work]);
  });

  test('an account that is not signed in can be chosen, with its sign-in beside it', async () => {
    await open({ accounts: [{ ...one, signedIn: false }], projects });
    assert.match(words(form()), /Work \(not signed in\).*Work is not signed in.*its task waits until then/);
    page.click(doc().querySelector('[aria-label="Sign in with Work"]'));
    await until(() => /Claude Code · Work/.test(page.text()) && !form(), 'the terminal of the sign-in');
    assert.deepEqual(daemon.calls.find(call => call.path === '/api/accounts/open').body, { account: one.id, action: 'signIn' });
    page.click([...doc().querySelectorAll('nav button')].find(button => words(button).startsWith('Agents')));
    await until(() => form() && /Work is not signed in/.test(words(form())), 'the form again');
    // The person signs in, and the program ends.
    daemon.state.accounts[0].signedIn = true;
    daemon.endTerminal(daemon.terminals.at(-1).id);
    await until(() => !/not signed in/.test(words(form())), 'the account of now');
  });

  test('More choices leads to the dialog, and what was typed goes to the agent that is made there', async () => {
    await open({ accounts: [one], projects, note: 'The files of .worktreeinclude were not copied: they are more than 100 MB.' });
    page.type(field('What is to be done'), work);
    page.click(page.button('More choices…'));
    await until(() => page.dialog() && /come along when a \.worktreeinclude in the project names them/.test(words(page.dialog())), 'the dialog');
    page.type(page.dialog().querySelector('input'), 'backend');
    page.click(page.button('Create and start', page.dialog()));
    await opened('backend');
    await until(() => doc().querySelector('.app-message textarea').value === work, 'the message field');
    assert.match(page.text(), /backend was made.*The files of \.worktreeinclude were not copied/, 'what the daemon says about it');
    assert.deepEqual(daemon.state.tasks, []);
  });

  test('an agent that does not start can be opened, with what was typed in its message field', async () => {
    await open({ accounts: [one], projects, note: 'The files of .worktreeinclude were not copied: they are more than 100 MB.' });
    page.type(field('What is to be done'), work);
    daemon.refuse('/api/agents/start', 409, 'Claude Code was not found on this computer.');
    press();
    await failed(/did not start/);
    assert.match(page.text(), /shop-agent was made.*were not copied/);
    page.click(page.button('Open shop-agent'));
    await opened('shop-agent');
    assert.equal(doc().querySelector('.app-message textarea').value, work);
    page.click(page.button('All agents'));
    await until(() => !doc().querySelector('.app-agent'), 'the list');
    assert.equal(form(), null, 'the agent is one like the others now');
  });

  test('when somebody makes another agent and a step fails, the list says so and the text waits in New task', async () => {
    await open({ accounts: [one], projects });
    page.type(field('What is to be done'), work);
    const answer = daemon.hold('/api/agents/add');
    daemon.refuse('/api/agents/start', 409, 'Claude Code was not found on this computer.');
    press();
    await until(() => daemon.state.agents.length === 1, 'the agent in the daemon');
    const agent = { ...daemon.state.agents[0], id: 'theirs', name: 'theirs' };
    daemon.state.agents.push(agent);
    daemon.emit({ type: 'agent.changed', agent });
    answer();
    await until(() => !form() && /The agent was made but did not start.*Claude Code was not found/.test(page.text()), 'the word in the list');
    page.click(page.button('Dismiss'));
    page.click(page.button('New task'));
    await until(() => page.dialog(), 'the dialog');
    assert.equal(page.dialog().querySelector('textarea').value, work);
  });
});
