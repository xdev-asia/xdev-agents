const assert = require('node:assert/strict');
const { test, describe } = require('node:test');
const view = require('../dist/web/agents-view.js');

// What the Agents and Tasks pages show and where a message goes, without a page: src/web/agents-view.ts.

const now = 1_800_000_000_000;
const minute = 60_000;
const agent = (name, state, more = {}) => ({
  id: name, name, account: 'claude:1', accountName: 'Work', provider: 'claude', project: '/home/me/shop', folder: '/home/me/shop',
  leader: false, bypass: false, createdAt: now - 60 * minute, ...more, status: { state, since: now - 2 * minute, ...more.status }
});
const task = (id, column, more = {}) => ({
  id, project: '/home/me/shop', title: id, text: id, by: { kind: 'person' }, column, messages: [], createdAt: now - 10 * minute, changedAt: now - 5 * minute, ...more
});

describe('the list of agents', () => {
  test('is grouped by state, the ones that need the person first, and leaves empty groups out', () => {
    const groups = view.groupAgents([
      agent('docs', 'idle'), agent('web', 'working'), agent('old', 'stopped'), agent('backend', 'needs'), agent('leader', 'working', { leader: true }),
      agent('codex', 'unknown', { provider: 'codex' }), agent('full', 'limit')
    ]);
    assert.deepEqual(groups.map(group => [group.title, group.agents.map(item => item.name)]), [
      ['Needs you', ['backend']], ['Limit reached', ['full']], ['Working', ['leader', 'web']], ['Running', ['codex']], ['Idle', ['docs']], ['Stopped', ['old']]
    ]);
    assert.deepEqual(view.groupAgents([]), []);
  });

  test('puts the one that waits longest first among those that need the person, and the leader first elsewhere', () => {
    const waits = (name, minutes) => agent(name, 'needs', { status: { since: now - minutes * minute } });
    assert.deepEqual(view.groupAgents([waits('a', 1), waits('b', 9), waits('c', 4)])[0].agents.map(item => item.name), ['b', 'c', 'a']);
    assert.deepEqual(view.groupAgents([agent('b', 'idle'), agent('a10', 'idle'), agent('a9', 'idle'), agent('z', 'idle', { leader: true })])[0].agents.map(item => item.name), ['z', 'a9', 'a10', 'b']);
  });

  test('a state the page does not know is shown as running, not dropped', () => {
    assert.deepEqual(view.groupAgents([agent('x', 'dreaming')]).map(group => group.title), ['Running']);
  });

  test('the title of the tab begins with the number of agents that need the person', () => {
    assert.equal(view.pageTitle([]), 'xDev Agents');
    assert.equal(view.pageTitle([agent('a', 'working'), agent('b', 'limit')]), 'xDev Agents');
    assert.equal(view.pageTitle([agent('a', 'needs'), agent('b', 'needs'), agent('c', 'idle')]), '(2) xDev Agents');
  });
});

describe('an agent that is idle and still needs the person', () => {
  const blocked = (id, more = {}) => task(id, 'needs', { agent: 'ana', report: { kind: 'blocked', text: 'Which payment\nprovider?', at: now - 3 * minute }, ...more });
  const failed = (id, more = {}) => task(id, 'needs', { agent: 'ana', report: { kind: 'last', text: 'Please run /login', at: now - 3 * minute }, ...more });
  const shown = (state, tasks, more) => view.withAsks([agent('ana', state, more), agent('bob', 'idle')], tasks);

  test('a report that it is blocked and a turn that failed put it in Needs you, and count in the title', () => {
    for (const [tasks, text] of [[[blocked('Pay')], 'Which payment provider?'], [[failed('Login')], 'Please run /login']]) {
      const agents = shown('idle', tasks);
      assert.deepEqual(view.groupAgents(agents).map(group => [group.title, group.agents.map(item => item.name)]), [['Needs you', ['ana']], ['Idle', ['bob']]]);
      assert.equal(view.pageTitle(agents), '(1) xDev Agents');
      assert.deepEqual(view.needing(agents).map(item => item.name), ['ana']);
      assert.equal(view.agentDetail(agents[0], tasks), text);
      assert.deepEqual(view.stateLine(agents[0], now), { word: 'Needs you', time: '2 min' });
    }
  });

  test('without a text of the task it shows the detail of the daemon, then the title', () => {
    const bare = task('Login', 'needs', { agent: 'ana' }), done = task('Login', 'needs', { agent: 'ana', report: { kind: 'done', text: 'It is done.', at: now } });
    assert.equal(view.agentDetail(shown('idle', [done], { status: { detail: 'Please run /login' } })[0], [done]), 'Please run /login');
    assert.equal(view.agentDetail(shown('idle', [bare])[0], [bare]), '“Login” needs you');
  });

  test('what the daemon says of the state stays: a message still goes out at once, and it stops without a question', () => {
    const [ana] = shown('idle', [blocked('Pay')]);
    assert.equal(ana.status.state, 'idle');
    assert.equal(view.agentState(ana), 'idle');
    assert.equal(view.sendHint(ana), '');
    assert.equal(view.stopQuestion(ana), undefined);
  });

  test('one that works, is stopped or at its limit stays in its group, and other columns change nothing', () => {
    for (const state of ['working', 'stopped', 'limit']) assert.equal(view.needing(shown(state, [blocked('Pay')])).length, 0, state);
    for (const column of ['todo', 'doing', 'check', 'done']) assert.equal(view.needing(shown('idle', [blocked('Pay', { column })])).length, 0, column);
    const agents = [agent('ana', 'idle')];
    assert.equal(view.withAsks(agents, []), agents, 'nothing is made anew without a reason');
  });

  test('a message goes to the task that asks', () => {
    const tasks = [blocked('Pay', { changedAt: now - 9 * minute }), task('Other', 'check', { agent: 'ana', changedAt: now })];
    assert.equal(view.messageTarget(view.withAsks([agent('ana', 'idle')], tasks)[0], tasks).id, 'Pay');
  });
});

describe('times and states in words', () => {
  test('span: seconds under a minute, then minutes, hours and days', () => {
    assert.deepEqual([-5, 0, 900, 40_000, 59_999, 3 * minute, 130 * minute, 26 * 60 * minute].map(view.span), ['0 s', '0 s', '0 s', '40 s', '59 s', '3 min', '2 h 10 min', '1 d 2 h']);
  });

  test('a state says how long it lasts', () => {
    assert.deepEqual(view.stateLine(agent('a', 'needs'), now), { word: 'Needs you', time: '2 min' });
    assert.deepEqual(view.stateLine(agent('a', 'working', { status: { since: now - 40_000 } }), now), { word: 'Working', time: '40 s' });
    assert.deepEqual(view.stateLine(agent('a', 'stopped', { status: { since: 0 } }), now), { word: 'Stopped' });
  });

  test('a limit says when it resets, and how long it lasts when that is not known', () => {
    assert.deepEqual(view.stateLine(agent('a', 'limit', { status: { resetsAt: now + 130 * minute } }), now), { word: 'Limit reached', time: 'resets in 2 h 10 min' });
    assert.deepEqual(view.stateLine(agent('a', 'limit'), now), { word: 'Limit reached', time: '2 min' });
    assert.deepEqual(view.stateLine(agent('a', 'limit', { status: { resetsAt: now - 1 } }), now), { word: 'Limit reached', time: 'has reset' });
  });

  test('an unknown state shows the last output; a Codex or Gemini agent has nothing else', () => {
    assert.deepEqual(view.stateLine(agent('a', 'unknown', { status: { outputAt: now - 3_000 } }), now), { word: 'State unknown', time: 'output 3 s ago' });
    assert.deepEqual(view.stateLine(agent('a', 'unknown'), now), { word: 'State unknown' });
    assert.deepEqual(view.stateLine(agent('a', 'unknown', { provider: 'codex', status: { outputAt: now - 3_000 } }), now), { word: 'Output 3 s ago' });
    assert.deepEqual(view.stateLine(agent('a', 'unknown', { provider: 'gemini' }), now), { word: 'Running' });
    assert.deepEqual(view.stateLine(agent('a', 'stopped', { provider: 'codex' }), now), { word: 'Stopped', time: '2 min' });
  });
});

describe('what an agent does or asks', () => {
  test('one that needs the person shows its question, on one line', () => {
    assert.equal(view.agentDetail(agent('a', 'needs', { status: { detail: 'Allow "npm\n  install"?' } }), []), 'Allow "npm install"?');
    assert.equal(view.agentDetail(agent('a', 'needs'), []), 'It asks something in its terminal.');
  });

  test('one that works shows its task, or what it says it does', () => {
    const busy = agent('a', 'working', { status: { detail: 'Edit' } });
    assert.equal(view.agentDetail(busy, [task('Checkout page', 'doing', { agent: 'a' }), task('Other', 'doing', { agent: 'b' })]), 'Checkout page');
    assert.equal(view.agentDetail(busy, []), 'Edit');
    assert.equal(view.agentDetail(agent('a', 'working'), []), '');
  });

  test('with two tasks in Doing it shows the one it works on, not the one whose reply waits for the end of the turn', () => {
    const message = state => [{ id: 'm', text: 'x', at: now, state }];
    const tasks = [task('Replied', 'doing', { agent: 'a', messages: message('waiting') }), task('Running', 'doing', { agent: 'a', messages: message('delivered') })];
    assert.equal(view.agentDetail(agent('a', 'working'), tasks), 'Running');
    assert.equal(view.agentDetail(agent('a', 'working'), tasks.slice(0, 1)), 'Replied');
  });

  test('an idle, stopped or unknown one shows what the daemon noted, where there is nothing better to say', () => {
    const lost = 'The earlier conversation was not found, so a new one began.', ended = 'Claude Code ended with code 1.';
    assert.equal(view.agentDetail(agent('a', 'idle', { status: { detail: lost } }), []), lost);
    assert.equal(view.agentDetail(agent('a', 'unknown', { status: { detail: lost } }), []), lost);
    assert.equal(view.agentDetail(agent('a', 'idle', { status: { detail: lost } }), [task('1', 'check', { agent: 'a' })]), '1 task to check');
    assert.equal(view.agentDetail(agent('a', 'stopped', { status: { detail: ended } }), [task('1', 'todo', { agent: 'a' })]), ended, 'why it stopped comes first');
    // The page of the agent shows it too; what is asked or done stands in the terminal there.
    for (const state of ['idle', 'stopped', 'unknown', 'limit']) assert.equal(view.agentNote(agent('a', state, { status: { detail: ended } })), ended, state);
    for (const state of ['needs', 'working']) assert.equal(view.agentNote(agent('a', state, { status: { detail: ended } })), '', state);
  });

  test('one whose message did not arrive says that its next tasks wait for the person', () => {
    const lost = state => task('1', 'doing', { agent: 'a', messages: [{ id: 'm', text: 'x', at: now, state }] });
    for (const state of ['notDelivered', 'withheld']) assert.equal(view.agentDetail(agent('a', 'idle'), [lost(state), task('2', 'todo', { agent: 'a' })]), 'A message did not arrive: its tasks wait for you');
    const answered = { ...lost('withheld'), messages: [...lost('withheld').messages, { id: 'n', text: 'y', at: now, state: 'delivered' }] };
    assert.equal(view.agentDetail(agent('a', 'idle'), [answered]), '');
    for (const column of ['todo', 'check', 'done']) assert.equal(view.holdsBack({ ...lost('withheld'), column }), false, `${column} holds nothing back`);
  });

  test('an idle one shows what waits for the person or for the agent', () => {
    const tasks = [task('1', 'check', { agent: 'a' }), task('2', 'check', { agent: 'a' }), task('3', 'todo', { agent: 'a' }), task('4', 'done', { agent: 'a' })];
    assert.equal(view.agentDetail(agent('a', 'idle'), tasks), '2 tasks to check');
    assert.equal(view.agentDetail(agent('a', 'idle'), tasks.slice(1)), '1 task to check');
    assert.equal(view.agentDetail(agent('a', 'stopped'), tasks.slice(2)), '1 task waits for its start');
    assert.equal(view.agentDetail(agent('a', 'idle'), tasks.slice(3)), '');
  });

  test('an idle one whose messages wait says so', () => {
    const waiting = task('1', 'doing', { agent: 'a', messages: [{ id: 'm', text: 'x', at: now, state: 'waiting' }] });
    assert.equal(view.agentDetail(agent('a', 'idle', { hold: 'typed' }), [waiting]), '1 message waits: open it to see why');
    assert.equal(view.waitingMessages(agent('a', 'idle'), [waiting, task('2', 'doing', { agent: 'b', messages: waiting.messages })]), 1);
  });
});

describe('the message field', () => {
  const me = agent('a', 'idle');

  test('replies on the task in Doing, Needs you or To check, the newest first', () => {
    const tasks = [
      task('old', 'check', { agent: 'a', changedAt: now - 9 }), task('new', 'needs', { agent: 'a', changedAt: now - 1 }), task('mid', 'doing', { agent: 'a', changedAt: now - 5 }),
      task('todo', 'todo', { agent: 'a', changedAt: now }), task('done', 'done', { agent: 'a', changedAt: now }), task('theirs', 'doing', { agent: 'b', changedAt: now })
    ];
    assert.equal(view.messageTarget(me, tasks).id, 'new');
    assert.deepEqual(view.messageRequest(me, view.messageTarget(me, tasks), ' Use port 3000 \n'), { path: '/api/tasks/reply', body: { task: 'new', text: 'Use port 3000' } });
  });

  test('without such a task it makes one whose title is the first line', () => {
    assert.equal(view.messageTarget(me, [task('todo', 'todo', { agent: 'a' })]), undefined);
    assert.deepEqual(view.messageRequest(me, undefined, '\n  Fix the login\nIt fails on Safari.'), {
      path: '/api/tasks/add', body: { project: '/home/me/shop', title: 'Fix the login', text: 'Fix the login\nIt fails on Safari.', agent: 'a' }
    });
  });

  test('a long first line is cut to the length of a title, between two characters', () => {
    const { body } = view.messageRequest(me, undefined, 'x'.repeat(198) + '😀😀');
    assert.equal(body.title, 'x'.repeat(198) + '…');
    assert.ok(body.title.length <= 200);
    assert.equal(body.text.length, 202);
  });

  test('what was begun keeps its task when another one becomes the current one, and names both', () => {
    const refund = task('Refund', 'check', { agent: 'a', changedAt: now - 9 }), glossary = task('Glossary', 'doing', { agent: 'a', changedAt: now });
    const at = (draft, tasks) => view.draftTarget(draft, me, tasks);
    assert.deepEqual(at({ text: '' }, [refund, glossary]), { target: glossary }, 'nothing is begun: the current one');
    assert.deepEqual(at({ text: 'x', target: 'Refund' }, [refund]), { target: refund });
    const kept = at({ text: 'x', target: 'Refund' }, [refund, glossary]);
    assert.deepEqual([kept.target, kept.instead], [refund, glossary]);
    assert.match(`${kept.title} ${kept.note}`, /reply is for “Refund”.*“Glossary”/);
    // One that was begun as a new task stays one.
    const fresh = at({ text: 'x', target: null }, [glossary]);
    assert.deepEqual([fresh.target, fresh.instead], [undefined, glossary]);
    assert.match(`${fresh.title} ${fresh.note}`, /new task.*“Glossary”/);
    // Closed meanwhile: a reply opens it again. Gone, given back or with another agent: it has nowhere to go until the person says where.
    assert.match(at({ text: 'x', target: 'Refund' }, [{ ...refund, column: 'done' }]).note, /closed.*opens it again/);
    for (const tasks of [[], [{ ...refund, column: 'todo', agent: undefined }], [{ ...refund, agent: 'b' }]]) assert.equal(at({ text: 'x', target: 'Refund' }, tasks).lost, true);
  });

  test('only what was sent leaves the field', () => {
    assert.equal(view.unsent('first', 'first'), '');
    assert.equal(view.unsent('first. And the second', 'first'), '. And the second');
    assert.equal(view.unsent('Changed first', 'first'), 'Changed first', 'edited meanwhile: nothing is lost');
  });

  test('a text that is empty or too long is refused with the reason', () => {
    assert.match(view.textProblem('  \n'), /Write/);
    assert.equal(view.textProblem('x'.repeat(8_000)), undefined);
    assert.match(view.textProblem('x'.repeat(8_312)), /at most 8,000 characters.*8,312/);
  });
});

describe('the board', () => {
  const tasks = [
    task('t2', 'todo', { createdAt: 2 }), task('t1', 'todo', { createdAt: 1 }), task('d', 'doing'), task('n2', 'needs', { changedAt: 9 }), task('n1', 'needs', { changedAt: 3 }),
    task('c1', 'check', { changedAt: 1 }), task('c2', 'check', { changedAt: 2 }), task('f', 'done'), task('elsewhere', 'todo', { project: '/home/me/api' })
  ];

  test('has five columns in the order of the spec, for one project or for all', () => {
    const all = view.boardColumns(tasks);
    assert.deepEqual(all.map(column => column.title), ['To do', 'Doing', 'Needs you', 'To check', 'Done']);
    assert.deepEqual(all.map(column => column.tasks.length), [3, 1, 2, 2, 1]);
    assert.deepEqual(view.boardColumns(tasks, '/home/me/api').map(column => column.tasks.length), [1, 0, 0, 0, 0]);
  });

  test('To do is in the order the agents take it, Needs you by the longest wait, the others by the last change', () => {
    const columns = view.boardColumns(tasks, '/home/me/shop').map(column => column.tasks.map(item => item.id));
    assert.deepEqual(columns, [['t1', 't2'], ['d'], ['n1', 'n2'], ['c2', 'c1'], ['f']]);
  });

  test('a card shows a time only where it is known: a message on a task starts nothing again', () => {
    const at = (item, me = agent('a', 'idle')) => view.taskSince({ agent: 'a', ...item }, me, [{ agent: 'a', ...item }]);
    const delivered = [{ id: 'm', text: 'x', at: now - 9 * minute, state: 'delivered' }];
    assert.equal(at(task('t', 'doing')), undefined, 'when it began is not known');
    assert.equal(at(task('t', 'todo')), now - 10 * minute, 'since it was made');
    assert.equal(at(task('t', 'check')), now - 5 * minute);
    assert.equal(at(task('t', 'done')), now - 5 * minute);
    assert.equal(at(task('t', 'needs', { report: { kind: 'blocked', text: '?', at: now - 7 * minute } })), now - 7 * minute);
    assert.equal(at(task('t', 'needs', { messages: delivered }), agent('a', 'needs')), now - 2 * minute, 'since the agent asks');
    assert.equal(at(task('t', 'needs')), undefined);
  });

  test('a question of the agent belongs to the task whose message came last', () => {
    const sent = (minutes, state = 'delivered') => ({ id: `${minutes}`, text: 'x', at: now - minutes * minute, state });
    const pay = task('Pay', 'needs', { agent: 'a', messages: [sent(30)], report: { kind: 'blocked', text: 'Which provider?', at: now - 20 * minute } });
    const search = task('Search', 'needs', { agent: 'a', messages: [sent(40), sent(5)] });
    const asking = agent('a', 'needs', { status: { detail: 'Allow "npm install"?' } });
    assert.equal(view.asksOn(search, asking, [pay, search]), true);
    assert.equal(view.asksOn(pay, asking, [pay, search]), false);
    assert.equal(view.asksOn(pay, asking, [pay]), true, 'its own');
    assert.equal(view.asksOn(search, agent('a', 'idle'), [pay, search]), false);
  });

  test('a task can go to the Claude agents of its project, and the others say why not', () => {
    const agents = [agent('b', 'idle'), agent('a', 'working'), agent('codex', 'unknown', { provider: 'codex' }), agent('far', 'idle', { project: '/home/me/api' })];
    const { able, unable } = view.agentsFor('/home/me/shop', agents);
    assert.deepEqual([able.map(item => item.name), unable.map(item => item.name)], [['a', 'b'], ['codex']]);
    assert.equal(view.noTasksReason('claude'), undefined);
    assert.match(view.noTasksReason('codex'), /Codex/);
    assert.match(view.noTasksReason('gemini'), /Gemini CLI/);
  });
});

describe('messages and reports in words', () => {
  const words = (state, name = 'web') => { const { label, hint } = view.messageWords(state, name); return `${label}. ${hint ?? ''}`; };

  test('each state of a message has its words, and one that was held back names the input field', () => {
    assert.match(words('waiting'), /^Waiting\. .*web is idle/);
    assert.match(words('sent'), /^Sent, not confirmed yet/);
    assert.match(words('delivered'), /^Delivered/);
    assert.match(words('notDelivered'), /^Not delivered\. .*not sent again by itself/);
    assert.match(words('withheld'), /^Not sent\. .*may stand in the input field/);
    // Both hold the next tasks of the agent back until the person does something.
    const blocking = state => { const { label, hint = '' } = view.messageWords(state, 'web', { blocks: true }); return `${label} ${hint}`; };
    for (const state of ['notDelivered', 'withheld']) {
      assert.match(blocking(state), /next tasks of web wait until you reply or close this one/);
      assert.doesNotMatch(words(state), /next tasks/, 'an older message, or one of a task to check, holds nothing back');
    }
    for (const state of ['waiting', 'sent', 'delivered']) assert.doesNotMatch(blocking(state), /next tasks/);
    assert.deepEqual(['delivered', 'waiting', 'sent', 'notDelivered', 'withheld'].map(state => view.messageWords(state, 'web').trouble), [false, false, false, true, true]);
  });

  test('a long name is cut for a button, never in the middle of a letter', () => {
    assert.equal(view.shortName('backend'), 'backend');
    assert.equal(view.shortName('𝒲'.repeat(80)), `${'𝒲'.repeat(15)}…`);
  });

  test('a waiting message of an agent on hold does not claim that it goes out by itself', () => {
    assert.match(view.messageWords('waiting', 'web').hint, /goes out when web is idle/);
    const hint = more => view.messageWords('waiting', 'web', { waits: view.waitingHint(agent('web', 'idle', more)) }).hint;
    assert.match(hint({ hold: 'typed' }), /held back.*open web to see why/);
    assert.match(hint({}), /goes out when web is idle/);
    assert.match(view.waitingHint(agent('web', 'limit')), /limit.*in its terminal.*stop.*start/);
    assert.match(view.waitingHint(agent('web', 'stopped', { accountName: undefined })), /cannot be started any more.*does not go out/);
  });

  test('the field says when a message goes out, except when that is now', () => {
    assert.equal(view.sendHint(agent('web', 'idle')), '');
    for (const state of ['needs', 'limit', 'working', 'stopped', 'unknown']) assert.match(view.sendHint(agent('web', state)), /(?=.*web).*goes out/, state);
  });

  test('at a limit nothing goes out by itself: it says what ends that state', () => {
    assert.doesNotMatch(view.sendHint(agent('web', 'limit')), /idle again/);
    assert.match(view.sendHint(agent('web', 'limit')), /does not end by itself.*in its terminal.*stop web and start it/);
  });

  test('an agent whose account is gone takes no message, and says so in place of the field', () => {
    assert.match(view.noMessagesReason(agent('web', 'stopped', { accountName: undefined })), /account of web was removed.*cannot be started/);
    assert.equal(view.noMessagesReason(agent('web', 'stopped')), undefined);
    assert.match(view.noMessagesReason(agent('web', 'unknown', { provider: 'codex' })), /Codex/);
  });

  test('a hold says that Send now sends what stands in the field, and that messages wait only when one does', () => {
    assert.equal(view.holdNotice(agent('web', 'idle'), 1), undefined);
    for (const hold of ['typed', 'left']) {
      const held = view.holdNotice(agent('web', 'idle', { hold }), 1);
      assert.equal(held.title, 'Messages wait');
      assert.equal(held.release, true);
      assert.match(held.text, /input field of web.*Send now sends .*stands there.*clear .*first/, hold);
      assert.doesNotMatch(view.holdNotice(agent('web', 'idle', { hold }), 0).title, /Messages wait/);
    }
    assert.equal(view.holdNotice(agent('web', 'idle', { hold: 'typed' }), 0).release, false, 'the text of the person is theirs to send');
    assert.equal(view.holdNotice(agent('web', 'idle', { hold: 'left' }), 0).release, true, 'a message of theirs stands there');
  });

  test('a report says what kind it is', () => {
    assert.equal(view.reportTitle('done', 'web'), 'web reported it done');
    assert.equal(view.reportTitle('blocked', 'web'), 'web is blocked');
    assert.equal(view.reportTitle('last', undefined), 'Last message of the agent');
  });
});

describe('starting an agent', () => {
  const projects = [{ path: '/home/me/shop', name: 'shop', trusted: true, missing: false }, { path: '/home/me/api', name: 'api', trusted: false, missing: false }, { path: '/gone', name: 'gone', trusted: false, missing: true }];
  const inProject = (project, more) => agent('a', 'stopped', { project, ...more });

  test('needs its account, its project, its folder and trust', () => {
    assert.equal(view.startProblem(inProject('/home/me/shop'), projects), undefined);
    assert.equal(view.startProblem(inProject('/home/me/api'), projects).kind, 'trust');
    assert.match(view.startProblem(inProject('/gone'), projects).text, /folder of gone is not there/);
    assert.match(view.startProblem(inProject('/home/me/old'), projects).text, /old is no longer on the Projects page/);
    assert.match(view.startProblem(inProject('/home/me/shop', { accountName: undefined }), projects).text, /account was removed/);
    assert.equal(view.startProblem(inProject('/home/me/api'), undefined), undefined, 'not judged before the projects are read');
  });

  test('a project is named as the list names it, else by its folder, on every system', () => {
    assert.equal(view.projectName('/home/me/shop', projects), 'shop');
    assert.equal(view.projectName('C:\\work\\portal\\', projects), 'portal');
    assert.equal(view.projectName('/', []), '/');
  });
});

describe('stopping an agent and what a start does', () => {
  test('it is asked for every agent that runs and is not known to be idle', () => {
    for (const state of ['working', 'needs', 'limit', 'unknown']) assert.ok(view.stopQuestion(agent('a', state)), state);
    for (const state of ['idle', 'stopped']) assert.equal(view.stopQuestion(agent('a', state)), undefined, state);
    assert.match(view.stopQuestion(agent('a', 'unknown', { provider: 'codex' })), /not known/);
  });

  test('a start goes on with the conversation only where the daemon does that', () => {
    const worktree = { repo: '/r', path: '/w', branch: 'b', base: 'c' };
    assert.match(view.startWords(agent('a', 'working')), /goes on with the same conversation/);
    assert.match(view.startWords(agent('a', 'unknown', { provider: 'codex', worktree })), /goes on with the last conversation in its folder/);
    assert.match(view.startWords(agent('a', 'unknown', { provider: 'codex' })), /begins a new conversation/);
    assert.match(view.startWords(agent('a', 'unknown', { provider: 'gemini', worktree })), /begins a new conversation/);
    assert.match(view.stopQuestion(agent('a', 'unknown', { provider: 'gemini' })), /begins a new conversation/);
  });

  test('names of agents: the first few and a number', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 9].map(number => view.someNames('abcdefghi'.slice(0, number).split(''))), ['a', 'a and b', 'a, b and c', 'a, b, c and d', 'a, b, c and 2 others', 'a, b, c and 6 others']);
  });
});

describe('the quota of a row', () => {
  test('is the window that is used most', () => {
    const usage = { observedAt: now, windows: [{ label: '5h', used: 42, resetsAt: now + minute }, { label: '7d', used: 71 }] };
    assert.deepEqual([view.fullestWindow(usage, now).label, view.fullestWindow(usage, now).used], ['Week', 71]);
    assert.equal(view.fullestWindow({ windows: [] }, now), undefined);
    assert.equal(view.fullestWindow(undefined, now), undefined);
  });
});

describe('what the page knows, kept up to date', () => {
  const start = () => view.reduceAgents(view.noData, { type: 'loaded', agents: [agent('a', 'idle')], tasks: [task('1', 'todo')] });
  const event = (state, message) => view.reduceAgents(state, { type: 'event', event: message, now });

  test('events change, add and remove agents and tasks', () => {
    let state = event(start(), { type: 'agent.changed', agent: agent('a', 'needs') });
    state = event(state, { type: 'agent.changed', agent: agent('b', 'idle') });
    assert.deepEqual(state.agents.map(item => [item.id, item.status.state]), [['a', 'needs'], ['b', 'idle']]);
    state = event(state, { type: 'agent.removed', agent: 'a' });
    assert.deepEqual(state.agents.map(item => item.id), ['b']);
    state = event(state, { type: 'task.changed', task: task('1', 'doing') });
    assert.equal(state.tasks[0].column, 'doing');
    state = event(state, { type: 'task.removed', task: '1' });
    assert.deepEqual(state.tasks, []);
  });

  test('other events and ones of the wrong shape change nothing', () => {
    const state = start();
    for (const message of [{ type: 'terminal.opened' }, { type: 'agent.changed' }, { type: 'agent.changed', agent: { id: 'x' } }, { type: 'task.changed', task: { id: 7 } }, {}]) assert.equal(event(state, message), state);
  });

  test('output of a terminal dates the agent whose state is not known', () => {
    const codex = agent('c', 'unknown', { provider: 'codex', terminal: 't1' }), claude = agent('d', 'working', { terminal: 't2' });
    const state = view.reduceAgents(view.noData, { type: 'loaded', agents: [codex, claude], tasks: [] });
    assert.equal(event(state, { type: 'terminal.activity', terminal: 't1' }).agents[0].status.outputAt, now);
    assert.equal(event(state, { type: 'terminal.activity', terminal: 't2' }), state);
  });

  test('an event that comes while the list is read is kept, although the answer is older', () => {
    let state = view.reduceAgents(view.noData, { type: 'loading' });
    state = event(state, { type: 'agent.changed', agent: agent('a', 'needs') });
    assert.equal(state.status, 'loading');
    state = view.reduceAgents(state, { type: 'loaded', agents: [agent('a', 'idle')], tasks: [] });
    assert.equal(state.agents[0].status.state, 'needs');
    assert.equal(state.status, 'ready');
    // A removal of an agent the page did not know yet counts too.
    state = event(view.reduceAgents(view.noData, { type: 'loading' }), { type: 'agent.removed', agent: 'a' });
    assert.deepEqual(view.reduceAgents(state, { type: 'loaded', agents: [agent('a', 'idle'), agent('b', 'idle')], tasks: [] }).agents.map(item => item.id), ['b']);
  });

  test('reading again keeps what is shown, also when it fails', () => {
    let state = view.reduceAgents(start(), { type: 'loading' });
    assert.equal(state.status, 'ready');
    state = view.reduceAgents(state, { type: 'failed', message: 'No answer.' });
    assert.deepEqual([state.status, state.agents.length, state.message], ['ready', 1, 'No answer.']);
    assert.equal(view.reduceAgents(state, { type: 'loading' }).message, 'No answer.', 'the word about it stays until it is read');
    assert.equal(view.reduceAgents(state, { type: 'loaded', agents: [], tasks: [] }).message, undefined);
    assert.deepEqual(view.reduceAgents(view.reduceAgents(view.noData, { type: 'loading' }), { type: 'failed', message: 'No answer.' }).status, 'error');
  });

  test('the answer to a request does not undo an event that came before it', () => {
    const state = start(), before = state.agents[0];
    assert.equal(view.reduceAgents(state, { type: 'answer', agent: agent('a', 'working'), before }).agents[0].status.state, 'working');
    const newer = event(state, { type: 'agent.changed', agent: agent('a', 'needs') });
    assert.equal(view.reduceAgents(newer, { type: 'answer', agent: agent('a', 'working'), before }).agents[0].status.state, 'needs');
    assert.equal(view.reduceAgents(state, { type: 'answer', task: task('2', 'todo') }).tasks.length, 2, 'a new one is added');
  });
});
