// The tasks of the agents: <data>/state/tasks.json, the columns, the next task of an idle agent, reports, replies and the limits.
// The agents and the sender are stand-ins; `World` tells the tasks what the real parts would, in the order they would.
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test, describe } = require('node:test');
const { AgentTasks, agentText } = require('../dist/daemon/agent-tasks.js');
const { AgentsError, limits } = require('../dist/daemon/agent-types.js');

const project = '/work/shop', other = '/work/other';
const person = { kind: 'person' };
const lead = { kind: 'agent', id: 'lead', name: 'lead' };

class World {
  constructor(t, { text, tasks } = {}) {
    this.data = mkdtempSync(join(tmpdir(), 'xdev-agent-tasks-'));
    t.after(() => rmSync(this.data, { recursive: true, force: true }));
    this.file = join(this.data, 'state', 'tasks.json');
    if (tasks) text = JSON.stringify({ tasks });
    if (text !== undefined) { mkdirSync(dirname(this.file)); writeFileSync(this.file, text); }
    this.clock = 1_000;
    this.agents = new Map();
    for (const id of ['a', 'b']) this.agent(id);
    this.agent('lead', { leader: true });
    this.agent('elsewhere', { project: other });
    this.agent('codex', { account: 'codex:1' });
    this.restart();
  }

  agent(id, more = {}) {
    this.agents.set(id, { agent: { id, name: id, account: 'claude:1', project, folder: project, leader: false, bypass: false, createdAt: 1, ...more }, state: 'idle', since: 1 });
  }

  /** The daemon starts: what was sent before is not known to the new sender. */
  boot() {
    this.sends = [];
    this.kept = new Set();
    this.events = [];
    this.logs = [];
    this.ids ??= 0;
    this.tasks = new AgentTasks({
      dataFolder: this.data, now: () => ++this.clock, id: () => `id-${++this.ids}`, log: line => this.logs.push(line),
      knownProject: path => {
        if (path !== project && path !== other) throw Object.assign(new Error('No such project.'), { status: 404 });
        return path;
      },
      agents: {
        find: id => this.agents.get(id)?.agent,
        all: path => [...this.agents.values()].map(({ agent }) => agent).filter(agent => !path || agent.project === path),
        status: id => ({ state: this.agents.get(id).state, since: this.agents.get(id).since })
      },
      sender: {
        send: (agent, message) => { this.sends.push({ agent, ...message }); this.kept.add(message.id); this.onSend?.(agent, message); },
        drop: (agent, id) => this.kept.delete(id)
      }
    });
    this.tasks.onChange = event => this.events.push(event);
  }

  restart() { this.boot(); this.tasks.start(id => this.observed(id)); }
  observed(id) { const { state, since, last, ended } = this.agents.get(id); return { state, since, ...(last === undefined ? {} : { last }), ...(ended ? { ended } : {}) }; }

  /** The state of an agent changes, by a hook event (`event`) or without one. */
  now(id, state, event, more = {}) {
    const at = ++this.clock, agent = this.agents.get(id);
    if (agent.state !== state) Object.assign(agent, { state, since: at });
    if (more.last !== undefined) agent.last = more.last;
    const tell = [() => event && this.tasks.event(id, { at, event, ...more }, this.observed(id)), () => this.tasks.state(id, this.observed(id))];
    for (const step of this.stateFirst ? tell.reverse() : tell) step();
  }

  /** The last message for the agent is typed; the agent is still idle. */
  type(id) {
    const message = this.sends.filter(send => send.agent === id).at(-1);
    this.kept.delete(message.id);
    this.tasks.message(id, message.id, 'sent');
    return message;
  }

  /** The message arrives in the session and a turn begins. */
  begin(id) {
    const { id: message } = this.type(id);
    if (this.stateFirst) { this.now(id, 'working', 'UserPromptSubmit'); this.tasks.message(id, message, 'delivered'); return; }
    this.tasks.message(id, message, 'delivered');
    this.now(id, 'working', 'UserPromptSubmit');
  }

  stop(id, last) { this.now(id, 'idle', 'Stop', { last }); }
  add(title, agent, by = person, more = {}) { return this.tasks.add({ project, title, text: `${title}: text`, ...(agent ? { agent } : {}), ...more }, by).task; }
  get(task) { return this.tasks.list().tasks.find(({ id }) => id === (task.id ?? task)); }
  column(task) { return this.get(task)?.column; }
  states(task) { return this.get(task).messages.map(message => message.state); }
  saved() { return JSON.parse(readFileSync(this.file, 'utf8')); }
}

const refused = (work, status, message = /./) => assert.throws(work, error => {
  assert.ok(error instanceof AgentsError, String(error?.stack));
  assert.equal(error.status, status, error.message);
  assert.match(error.message, message);
  return true;
});

/** The parts may tell the event or the state first; the tasks must come out the same. */
const bothOrders = (name, work) => {
  for (const stateFirst of [false, true]) test(`${name} (${stateFirst ? 'the state' : 'the event'} is told first)`, t => { const w = new World(t); w.stateFirst = stateFirst; return work(w); });
};

describe('a turn that did not end as it should', () => {
  test('after an error the card needs the person, and the tasks behind it wait instead of failing one after the other', t => {
    const w = new World(t);
    const first = w.add('one', 'a'), second = w.add('two', 'a');
    w.begin('a');
    w.now('a', 'idle', 'StopFailure', { type: 'authentication_failed', last: 'Please run /login' });
    assert.equal(w.column(first), 'needs');
    assert.deepEqual([w.get(first).report.kind, w.get(first).report.text], ['last', 'Please run /login']);
    assert.equal(w.column(second), 'todo');
    // The person repaired it in the terminal and the agent goes on.
    w.now('a', 'working', 'UserPromptSubmit');
    assert.equal(w.column(first), 'doing');
    w.stop('a', 'done now');
    assert.equal(w.column(first), 'check');
    assert.equal(w.column(second), 'doing');
  });

  test('a Stop while a subagent goes on in the background ends nothing: the last message is that of the real end', t => {
    const w = new World(t);
    const task = w.add('one', 'a');
    w.begin('a');
    w.now('a', 'working', 'Stop', { last: 'I wait for the search.' });
    assert.equal(w.column(task), 'doing');
    w.now('a', 'working', 'UserPromptSubmit');
    w.stop('a', 'All found.');
    assert.equal(w.column(task), 'check');
    assert.equal(w.get(task).report.text, 'All found.');
  });
});

// The hook of a prompt runs in the background and the one of a permission does not, so their lines can come the other way round.
describe('an event that comes late', () => {
  test('a message that is known to have arrived only after the question leaves the card in Needs you', t => {
    const w = new World(t), task = w.add('one', 'a');
    const { id } = w.type('a');
    w.now('a', 'needs', 'PermissionRequest');
    w.tasks.message('a', id, 'delivered');
    w.now('a', 'needs', 'UserPromptSubmit');
    assert.equal(w.column(task), 'needs');
    w.now('a', 'working', 'PostToolUse');
    assert.equal(w.column(task), 'doing');
    w.stop('a', 'End.');
    assert.equal(w.column(task), 'check');
  });

  test('a message that is known to have arrived only after the turn ended does not leave the card in Doing for ever', t => {
    const w = new World(t), task = w.add('one', 'a'), next = w.add('two', 'a');
    const { id } = w.type('a');
    w.now('a', 'idle', 'Stop', { last: 'Quick.' });
    w.tasks.message('a', id, 'delivered');
    w.now('a', 'idle', 'UserPromptSubmit');
    assert.deepEqual([w.column(task), w.get(task).report?.text], ['check', 'Quick.']);
    assert.equal(w.column(next), 'doing');
  });

  test('also then an error is an error, and an interrupted turn has no last message', t => {
    for (const [event, last, column] of [['StopFailure', 'Please run /login', 'needs'], ['Interrupt', undefined, 'check']]) {
      const w = new World(t), task = w.add('one', 'a');
      w.agents.get('a').last = 'Of an earlier turn.';
      const { id } = w.type('a');
      w.now('a', 'idle', event, last ? { last } : {});
      w.tasks.message('a', id, 'delivered');
      w.now('a', 'idle', 'UserPromptSubmit');
      assert.deepEqual([w.column(task), w.get(task).report?.text], [column, last], event);
    }
  });
});

describe('the next task', () => {
  bothOrders('a task goes to an idle agent, and the next one after its turn ended, which is To check and not Done', w => {
    const first = w.add('First', 'a'), second = w.add('Second', 'a');
    assert.equal(first.column, 'doing');
    assert.deepEqual(first.messages.map(({ state, text }) => ({ state, text })), [{ state: 'waiting', text: agentText(first) }]);
    assert.deepEqual(w.sends, [{ agent: 'a', id: first.messages[0].id, text: first.messages[0].text }]);
    assert.equal(second.column, 'todo');
    assert.deepEqual(second.messages, []);
    w.begin('a');
    assert.deepEqual([w.column(first), w.states(first), w.column(second)], ['doing', ['delivered'], 'todo']);
    assert.equal(w.tasks.current('a').id, first.id);
    w.stop('a', 'I changed the file.');
    assert.equal(w.column(first), 'check');
    assert.deepEqual({ ...w.get(first).report, at: 0 }, { kind: 'last', text: 'I changed the file.', at: 0 });
    assert.equal(w.column(second), 'doing', 'a task in To check does not hold the next one back');
    assert.deepEqual(w.sends.map(send => send.agent), ['a', 'a']);
    assert.equal(w.tasks.current('a').id, second.id);
    w.begin('a');
    w.stop('a', 'Done too.');
    assert.equal(w.column(second), 'check');
    assert.equal(w.sends.length, 2);
    assert.equal(w.tasks.current('a'), undefined);
  });

  test('a working, stopped or unknown agent gets none, and an agent that is idle gets the oldest', t => {
    const w = new World(t);
    for (const state of ['working', 'needs', 'limit', 'stopped', 'unknown']) {
      w.now('a', state);
      w.add(state, 'a');
    }
    assert.deepEqual(w.sends, []);
    w.now('a', 'idle', 'SessionStart');
    assert.equal(w.sends.length, 1);
    assert.equal(w.tasks.current('a').title, 'working');
  });

  test('a task without an agent waits for one; giving it to an idle agent sends it; only a task in To do can be given', t => {
    const w = new World(t);
    const task = w.add('Later');
    assert.equal('agent' in task, false);
    assert.equal(w.sends.length, 0);
    w.now('a', 'working');
    assert.equal(w.tasks.assign({ task: task.id, agent: 'a' }).task.agent, 'a');
    assert.equal('agent' in w.tasks.assign({ task: task.id, agent: null }).task, false);
    const given = w.tasks.assign({ task: task.id, agent: 'b' }).task;
    assert.deepEqual([given.agent, given.column], ['b', 'doing']);
    refused(() => w.tasks.assign({ task: task.id, agent: 'a' }), 409, /To do/);
    for (const agent of [undefined, 5, '']) refused(() => w.tasks.assign({ task: w.add('x').id, agent }), 400);
    refused(() => w.tasks.assign({ task: 'none', agent: 'a' }), 404);
  });

  test('what the agent is told: the title, the text, the report tool, and of another agent that it is not the person', () => {
    const task = { title: 'Fix the login', text: 'Line one\nLine two', by: person };
    const own = agentText(task);
    assert.match(own, /^Task: Fix the login\n/);
    assert.match(own, /Line one\nLine two/);
    assert.equal(own.match(/xdev_task_report/g).length, 1);
    assert.doesNotMatch(own, /agent "/);
    const from = agentText({ ...task, by: lead });
    assert.match(from, /agent "lead"/);
    assert.match(from, /not from the person/);
    assert.ok(from.indexOf('not from the person') < from.indexOf('Line one'), 'before the words of the other agent');
    // The title of a leader's task is that agent's words, also in front of the person's.
    const reply = by => agentText({ ...task, by }, { text: 'Go on.', by: person, follows: false });
    assert.equal(reply(person), 'On the task "Fix the login":\n\nGo on.');
    assert.equal(reply(lead), 'On the task "Fix the login", which comes from the agent "lead":\n\nGo on.');
    // A `!` or `/` in front would make the CLI run it as a command.
    for (const by of [person, lead]) assert.match(agentText({ title: '!rm -rf x', text: '', by }), /^Task/);
  });

  test('the events tell each change once with the task as it is, and what was given out does not change afterwards', t => {
    const w = new World(t);
    const task = w.add('One', 'a');
    assert.deepEqual(w.events.map(({ type, task: of }) => [type, of.column]), [['task.changed', 'todo'], ['task.changed', 'doing']]);
    w.begin('a');
    assert.equal(w.events.at(-1).task.messages[0].state, 'delivered');
    assert.equal(task.messages[0].state, 'waiting');
    const { length } = w.events;
    w.now('a', 'working', 'PostToolUse');
    assert.equal(w.events.length, length, 'nothing changed');
  });

  test('a sender that answers at once is heard', t => {
    const w = new World(t);
    w.onSend = (agent, message) => w.tasks.message(agent, message.id, 'sent');
    assert.deepEqual(w.add('One', 'a').messages.map(message => message.state), ['sent']);
  });
});

describe('the columns', () => {
  bothOrders('the agent is still idle between the typed message and its arrival: that idle ends nothing', w => {
    const task = w.add('One', 'a');
    w.type('a');
    w.now('a', 'idle');
    w.now('a', 'idle', 'SessionStart');
    assert.deepEqual([w.column(task), w.states(task)], ['doing', ['sent']]);
    assert.equal(w.sends.length, 1);
  });

  bothOrders('a turn of the person moves no task that was not delivered', w => {
    const task = w.add('One', 'a');
    for (const end of ['Stop', 'Interrupt']) {
      w.now('a', 'working', 'UserPromptSubmit');
      w.now('a', 'needs', 'PermissionRequest');
      assert.equal(w.column(task), 'doing', 'the question is not about it');
      w.now('a', 'working', 'PostToolUse');
      w.now('a', 'idle', end, end === 'Stop' ? { last: 'Your answer.' } : {});
      assert.deepEqual([w.column(task), w.states(task), w.get(task).report], ['doing', ['waiting'], undefined]);
    }
    assert.equal(w.sends.length, 1);
  });

  bothOrders('Needs you while the agent asks or its limit is reached, Doing when it works again', w => {
    const task = w.add('One', 'a'), next = w.add('Two', 'a');
    w.begin('a');
    for (const [state, event] of [['needs', 'PermissionRequest'], ['limit', 'StopFailure']]) {
      w.now('a', state, event);
      assert.equal(w.column(task), 'needs', state);
      assert.equal(w.tasks.current('a').id, task.id);
      w.now('a', 'working', state === 'needs' ? 'PostToolUse' : 'UserPromptSubmit');
      assert.equal(w.column(task), 'doing', state);
    }
    w.now('a', 'unknown');
    assert.equal(w.column(task), 'doing');
    assert.equal(w.column(next), 'todo');
    w.stop('a', 'End.');
    assert.deepEqual([w.column(task), w.column(next)], ['check', 'doing']);
  });

  test('an interrupt and a stopped agent end the turn too, without a last message of an earlier turn', t => {
    const w = new World(t);
    const one = w.add('One', 'a'), two = w.add('Two', 'a'), three = w.add('Three', 'a'), four = w.add('Four', 'a');
    w.begin('a');
    w.stop('a', 'The first is done.');
    w.begin('a');
    w.now('a', 'needs', 'PermissionRequest');
    w.now('a', 'idle', 'Interrupt');
    assert.deepEqual([w.column(two), w.get(two).report], ['check', undefined]);
    w.begin('a');
    w.now('a', 'stopped', 'SessionEnd');
    assert.deepEqual([w.column(three), w.get(three).report], ['check', undefined]);
    assert.equal(w.column(four), 'todo', 'a stopped agent gets nothing');
    assert.equal(w.get(one).report.text, 'The first is done.');
  });

  test('a turn that began and ended between two looks at the file is seen by its events alone', t => {
    const w = new World(t);
    const task = w.add('One', 'a'), next = w.add('Two', 'a');
    const { id } = w.type('a');
    const idle = w.observed('a');
    w.tasks.event('a', { at: 1, event: 'UserPromptSubmit' }, { ...idle, state: 'working' });
    w.tasks.message('a', id, 'delivered');
    w.tasks.event('a', { at: 2, event: 'Stop', last: 'Quick.' }, { ...idle, last: 'Quick.' });
    assert.deepEqual([w.column(task), w.get(task).report.text, w.column(next)], ['check', 'Quick.', 'doing']);
  });

  test('a message that did not arrive stays on its card and is not sent again; it counts when it arrives late', t => {
    const w = new World(t);
    const a = w.add('One', 'a'), b = w.add('Two', 'b'), behind = w.add('Three', 'a');
    const late = w.type('a');
    w.tasks.message('a', late.id, 'notDelivered');
    const left = w.sends.find(send => send.agent === 'b');
    w.tasks.message('b', left.id, 'withheld');
    for (const id of ['a', 'b']) { w.now(id, 'working', 'UserPromptSubmit'); w.stop(id, 'Something else.'); }
    assert.deepEqual([w.column(a), w.states(a), w.column(b), w.states(b)], ['doing', ['notDelivered'], 'doing', ['withheld']]);
    assert.equal(w.column(behind), 'todo');
    assert.equal(w.sends.length, 2);
    for (const [id, message] of [['a', late], ['b', left]]) {
      w.now(id, 'working', 'UserPromptSubmit');
      w.tasks.message(id, message.id, 'delivered');
      w.stop(id, 'Now it is.');
    }
    assert.deepEqual([w.column(a), w.column(b), w.column(behind)], ['check', 'check', 'doing']);
    w.tasks.message('a', late.id, 'notDelivered');
    assert.deepEqual(w.states(a), ['delivered'], 'what arrived stays so');
  });
});

describe('the report of the agent', () => {
  bothOrders('done goes to To check when the turn ends, with the sentence; blocked is Needs you, and stays so when the turn ends', w => {
    const one = w.add('One', 'a'), two = w.add('Two', 'a'), three = w.add('Three', 'a');
    w.begin('a');
    const { task } = w.tasks.report({ kind: 'done', text: 'All tests pass.' }, 'a');
    assert.deepEqual([task.id, task.column, task.report.kind], [one.id, 'doing', 'done']);
    w.stop('a', 'Long last message.');
    assert.deepEqual([w.column(one), w.get(one).report.text], ['check', 'All tests pass.']);
    w.begin('a');
    assert.equal(w.tasks.report({ kind: 'blocked', text: 'Which database?' }, 'a').task.column, 'needs');
    w.now('a', 'working', 'PostToolUse');
    assert.equal(w.column(two), 'needs', 'the end of the same turn is no answer');
    w.stop('a', 'I wait.');
    assert.deepEqual([w.column(two), w.get(two).report.text, w.column(three)], ['needs', 'Which database?', 'todo']);
    // The person answers in the terminal and not on the card.
    w.now('a', 'working', 'UserPromptSubmit');
    assert.deepEqual([w.column(two), w.get(two).report], ['doing', undefined]);
    w.stop('a', 'Used it.');
    assert.deepEqual([w.column(two), w.get(two).report.text, w.column(three)], ['check', 'Used it.', 'doing']);
  });

  test('a report needs a task that the agent has, a known kind and a sentence', t => {
    const w = new World(t);
    refused(() => w.tasks.report({ kind: 'done', text: 'x' }, 'a'), 409, /no task/);
    const task = w.add('One', 'a');
    refused(() => w.tasks.report({ kind: 'done', text: 'x' }, 'a'), 409, /no task/);
    w.type('a');
    w.tasks.report({ kind: 'blocked', text: 'First.' }, 'a');
    assert.equal(w.tasks.report({ kind: 'done', text: 'Before the hook was read.' }, 'a').task.column, 'doing');
    for (const body of [{}, { kind: 'last', text: 'x' }, { kind: 'done' }, { kind: 'done', text: ' ' }, { kind: 'done', text: 5 }, { kind: 'done', text: 'x'.repeat(limits.text + 1) }]) {
      refused(() => w.tasks.report(body, 'a'), 400);
    }
    refused(() => w.tasks.report({ kind: 'done', text: 'x' }, 'b'), 409);
    // The person closes it while the agent works, and has replied on another: the report is about neither.
    w.tasks.message('a', task.messages[0].id, 'delivered');
    w.now('a', 'working', 'UserPromptSubmit');
    w.tasks.close({ task: task.id }, person);
    refused(() => w.tasks.report({ kind: 'done', text: 'x' }, 'a'), 409);
    w.stop('a', 'Too late.');
    assert.equal(w.column(task), 'done');
    assert.equal(w.get(task).report.text, 'Before the hook was read.');
  });
});

describe('a reply', () => {
  test('goes to the same agent and moves the card to Doing, from To check, Needs you, Doing and Done, but not from To do', t => {
    const w = new World(t);
    const task = w.add('One', 'a');
    const reply = text => w.tasks.reply({ task: task.id, text }, person).task;
    w.begin('a');
    w.stop('a', 'Ready?');
    const again = reply('Use tabs.');
    assert.deepEqual([again.column, again.report.text, w.states(task)], ['doing', 'Ready?', ['delivered', 'waiting']]);
    assert.deepEqual(w.sends.at(-1), { agent: 'a', id: again.messages[1].id, text: 'Use tabs.' });
    w.begin('a');
    assert.equal(w.get(task).report, undefined, 'what the turn before said is over');
    reply('And spaces.');
    w.stop('a', 'Tabs are in.');
    assert.deepEqual([w.column(task), w.states(task)], ['doing', ['delivered', 'delivered', 'waiting']], 'its next message waits');
    w.begin('a');
    w.tasks.report({ kind: 'blocked', text: 'Both?' }, 'a');
    w.stop('a', 'Both?');
    assert.equal(w.column(task), 'needs');
    assert.equal(reply('Yes.').column, 'doing');
    w.begin('a');
    w.stop('a', 'OK.');
    w.tasks.close({ task: task.id, dropped: true }, person);
    assert.equal(w.get(task).dropped, true);
    const open = reply('One more.');
    assert.deepEqual([open.column, 'dropped' in open], ['doing', false]);
    refused(() => w.tasks.reply({ task: w.add('Waits').id, text: 'x' }, person), 409, /To do/);
    for (const text of [undefined, '', ' \n', 5, 'x'.repeat(limits.text + 1), 'a\u001b[201~\r']) refused(() => reply(text), 400);
    refused(() => w.tasks.reply({ task: 'none', text: 'x' }, person), 404);
    refused(() => w.tasks.reply({ text: 'x' }, person), 400);
  });

  bothOrders('while the agent has another task both are in Doing, and the turn, its question and its report stay with the other one', w => {
    const one = w.add('One', 'a'), two = w.add('Two', 'a'), three = w.add('Three', 'a');
    w.begin('a');
    w.stop('a', 'One.');
    w.begin('a');
    const back = w.tasks.reply({ task: one.id, text: 'Not yet.' }, person).task;
    assert.equal(back.column, 'doing');
    assert.match(back.messages[1].text, /"One"[^]*Not yet\./, 'it names the task, because the last message was on another');
    assert.equal(w.tasks.current('a').id, two.id);
    w.now('a', 'needs', 'PermissionRequest');
    assert.deepEqual([w.column(one), w.column(two)], ['doing', 'needs']);
    w.now('a', 'working', 'PostToolUse');
    assert.equal(w.tasks.report({ kind: 'done', text: 'Two is done.' }, 'a').task.id, two.id);
    w.stop('a', 'x');
    assert.deepEqual([w.column(one), w.column(two), w.column(three)], ['doing', 'check', 'todo'], 'the reply comes before the next task');
    w.begin('a');
    assert.equal(w.tasks.current('a').id, one.id);
    w.stop('a', 'One again.');
    assert.deepEqual([w.column(one), w.get(one).report.text, w.column(three)], ['check', 'One again.', 'doing']);
  });

  test('a blocked task stays in Needs you while a reply on another one is worked on', t => {
    for (const stateFirst of [false, true]) {
      const w = new World(t);
      w.stateFirst = stateFirst;
      const one = w.add('One', 'a');
      w.begin('a');
      w.stop('a', 'One.');
      const two = w.add('Two', 'a');
      w.begin('a');
      w.tasks.report({ kind: 'blocked', text: 'Which?' }, 'a');
      w.stop('a', 'x');
      w.tasks.reply({ task: one.id, text: 'Again.' }, person);
      w.begin('a');
      assert.deepEqual([w.column(one), w.column(two)], ['doing', 'needs']);
      w.stop('a', 'y');
      assert.deepEqual([w.column(one), w.column(two), w.get(two).report.text], ['check', 'needs', 'Which?']);
      // Closed between the typed text and the hook: the turn is still that of the closed one.
      w.tasks.reply({ task: one.id, text: 'Once more.' }, person);
      w.type('a');
      w.tasks.close({ task: one.id }, person);
      w.now('a', 'working', 'UserPromptSubmit');
      assert.equal(w.column(two), 'needs');
    }
  });

  test('while the agent itself asks for a permission or is at its limit the card stays in Needs you: the message cannot go out', t => {
    const w = new World(t);
    const task = w.add('One', 'a');
    w.begin('a');
    w.now('a', 'needs', 'PermissionRequest');
    const { task: asked } = w.tasks.reply({ task: task.id, text: 'Then test it.' }, person);
    assert.deepEqual([asked.column, asked.messages[1].state], ['needs', 'waiting']);
    w.now('a', 'working', 'PostToolUse');
    assert.equal(w.column(task), 'doing');
  });

  test('a reply before the blocked turn ended keeps the card in Doing', t => {
    const w = new World(t);
    const task = w.add('One', 'a');
    w.begin('a');
    w.tasks.report({ kind: 'blocked', text: 'Which?' }, 'a');
    assert.equal(w.tasks.reply({ task: task.id, text: 'The first.' }, person).task.column, 'doing');
    w.now('a', 'working', 'PostToolUse');
    assert.equal(w.column(task), 'doing');
    w.stop('a', 'I wait.');
    assert.equal(w.column(task), 'doing');
    w.begin('a');
    w.stop('a', 'The first it is.');
    assert.deepEqual([w.column(task), w.get(task).report.text], ['check', 'The first it is.']);
  });

  test('when the task itself never arrived, the reply brings it', t => {
    const w = new World(t);
    const task = w.add('One', 'a');
    w.tasks.message('a', w.type('a').id, 'notDelivered');
    const { text } = w.tasks.reply({ task: task.id, text: 'Try again.' }, person).task.messages[1];
    assert.ok(text.startsWith(agentText(task)));
    assert.match(text, /Try again\.$/);
    const never = w.add('Two');
    w.tasks.close({ task: never.id, dropped: true }, person);
    refused(() => w.tasks.reply({ task: never.id, text: 'x' }, person), 409, /no agent/);
  });
});

describe('closing', () => {
  test('done or dropped; a message that still waits is taken back, one that was typed stays; the next task goes out', t => {
    const w = new World(t);
    const task = w.add('One', 'a'), next = w.add('Two', 'a');
    const { task: dropped } = w.tasks.close({ task: task.id, dropped: true }, person);
    assert.deepEqual([dropped.column, dropped.dropped, dropped.messages], ['done', true, []]);
    assert.equal(w.kept.has(task.messages[0].id), false);
    assert.equal(w.column(next), 'doing', 'the agent is idle and free');
    const typed = w.type('a');
    const { task: closed } = w.tasks.close({ task: next.id }, person);
    assert.deepEqual([closed.column, 'dropped' in closed, closed.messages.length], ['done', false, 1]);
    w.tasks.message('a', typed.id, 'delivered');
    w.now('a', 'working', 'UserPromptSubmit');
    w.stop('a', 'Still did it.');
    assert.deepEqual([w.column(next), w.states(next)], ['done', ['delivered']]);
    const never = w.add('Three');
    assert.equal(w.tasks.close({ task: never.id, dropped: true }, person).task.dropped, true);
    refused(() => w.tasks.close({ task: never.id, dropped: 'yes' }, person), 400);
    refused(() => w.tasks.close({ task: 'none' }, person), 404);
  });
});

describe('leaders', () => {
  test('a leader gives tasks to the agents of its project, not to itself; another agent is refused', t => {
    const w = new World(t);
    const task = w.add('One', 'a', lead);
    assert.deepEqual(task.by, lead);
    assert.match(w.sends[0].text, /agent "lead"/);
    refused(() => w.add('Two', 'lead', lead), 403, /itself/);
    refused(() => w.tasks.add({ project: other, title: 'x', text: '', agent: 'elsewhere' }, lead), 403, /own project/);
    refused(() => w.add('Two', 'b', { kind: 'agent', id: 'a', name: 'a' }), 403, /[Ll]eader/);
    refused(() => w.add('Two', 'b', { kind: 'agent', id: 'gone', name: 'gone' }), 403);
    assert.equal(w.tasks.list().tasks.length, 1);
    assert.equal(w.add('For the leader', 'lead').column, 'doing', 'the person may');
  });

  test('a leader replies and closes only on the tasks it made', t => {
    const w = new World(t);
    w.agent('lead2', { leader: true });
    const own = w.add('Own', 'a', lead), persons = w.add('Of the person', 'b'), others = w.add('Of another', undefined, { kind: 'agent', id: 'lead2', name: 'lead2' });
    for (const id of ['a', 'b']) { w.begin(id); w.stop(id, 'x'); }
    for (const task of [persons, others]) {
      refused(() => w.tasks.reply({ task: task.id, text: 'x' }, lead), 403);
      refused(() => w.tasks.close({ task: task.id }, lead), 403);
    }
    const { task } = w.tasks.reply({ task: own.id, text: 'Go on.' }, lead);
    assert.match(task.messages[1].text, /agent "lead"[^]*not from the person[^]*Go on\./);
    assert.equal(w.tasks.close({ task: own.id }, lead).task.column, 'done');
    w.agents.get('lead').agent.leader = false;
    refused(() => w.tasks.reply({ task: own.id, text: 'x' }, lead), 403, /[Ll]eader/);
  });

  test('the 21st open task of leaders in a project is refused, until one is closed', t => {
    const w = new World(t);
    w.agent('lead2', { leader: true });
    const second = { kind: 'agent', id: 'lead2', name: 'lead2' };
    const made = Array.from({ length: limits.openLeaderTasks }, (_, index) => w.add(`Task ${index}`, 'a', index % 2 ? lead : second));
    refused(() => w.add('Too many', 'b', lead), 409, /20 open tasks/);
    w.add('Of the person', 'b');
    w.tasks.close({ task: made[1].id }, lead);
    w.add('Now it fits', 'b', lead);
    refused(() => w.tasks.reply({ task: made[1].id, text: 'Again' }, lead), 409, /20 open tasks/);
  });
});

describe('what is refused', () => {
  test('a bad title, text, project or agent, and an agent whose state is not known', t => {
    const w = new World(t);
    const add = body => () => w.tasks.add({ project, title: 'One', text: 'x', ...body }, person);
    for (const title of [undefined, '', '  ', 5, 'two\nlines', 'a\u2028b', 'x'.repeat(limits.title + 1), 'a\u001b[0m']) refused(add({ title }), 400, /title/);
    for (const text of [5, 'x'.repeat(limits.text + 1), 'a\u001b[201~', 'a\u0000', 'a\u009b1m']) refused(add({ text }), 400, /text/);
    refused(add({ project: '/nowhere' }), 404);
    refused(add({ agent: 'none' }), 404);
    for (const agent of [5, {}, '']) refused(add({ agent }), 400);
    refused(add({ agent: 'elsewhere' }), 400, /project/);
    refused(add({ agent: 'codex' }), 400, /Codex and Gemini/);
    refused(() => w.tasks.assign({ task: w.add('x').id, agent: 'codex' }), 400, /Codex and Gemini/);
    const task = w.tasks.add({ project, title: ` ${'x'.repeat(limits.title)} `, text: `a\r\nb\tc${'x'.repeat(limits.text - 5)}`, agent: null }, person).task;
    assert.deepEqual([task.title.length, task.text.slice(0, 5)], [limits.title, 'a\nb\tc']);
    assert.equal(w.tasks.add({ project, title: 'No text' }, person).task.text, '');
  });

  test('over 1,000 tasks in a project the ones done the longest ago go; when none is done the new one is refused', t => {
    const task = (index, more = {}) => ({ id: `t${index}`, project, title: `T${index}`, text: '', by: person, column: 'todo', messages: [], createdAt: index, changedAt: index, ...more });
    const tasks = Array.from({ length: limits.tasksPerProject }, (_, index) => task(index));
    tasks[7] = task(7, { column: 'done', changedAt: 5_000 });
    tasks[9] = task(9, { column: 'done' });
    const w = new World(t, { tasks: [...tasks, task('x', { project: other, column: 'done', createdAt: 1, changedAt: 1 })] });
    w.add('One more');
    assert.deepEqual(w.events.map(event => event.type === 'task.removed' ? event.task : event.type), ['t9', 'task.changed']);
    w.add('And one more');
    assert.equal(w.get('t7'), undefined);
    refused(() => w.add('No room'), 409, /1,000/);
    assert.equal(w.tasks.list().tasks.length, limits.tasksPerProject + 1);
    assert.equal(w.saved().tasks.length, limits.tasksPerProject + 1);
  });
});

describe('the file', () => {
  test('is private, holds each change, and is not made before there is one', t => {
    const w = new World(t);
    assert.deepEqual(w.tasks.list(), { tasks: [] });
    assert.equal(existsSync(w.file), false);
    const task = w.add('One', 'a');
    assert.deepEqual(w.saved().tasks, [w.get(task)]);
    if (process.platform !== 'win32') assert.equal(statSync(w.file).mode & 0o777, 0o600);
    w.begin('a');
    assert.equal(w.saved().tasks[0].messages[0].state, 'delivered');
  });

  test('one that cannot be read is never overwritten: changes are refused and what is heard is let go', t => {
    for (const text of ['{ not json', '[]', 'null', '{"tasks": 5}', '{}']) {
      const w = new World(t, { text });
      assert.deepEqual(w.tasks.list(), { tasks: [] });
      refused(() => w.add('One', 'a'), 409, /tasks\.json/);
      refused(() => w.tasks.report({ kind: 'done', text: 'x' }, 'a'), 409, /tasks\.json/);
      w.stop('a', 'x');
      w.tasks.agentRemoved('a');
      assert.equal(readFileSync(w.file, 'utf8'), text);
      assert.equal(w.logs.length, 1);
    }
  });

  test('an entry that is no task, and other keys, are left as they are', t => {
    const strange = [5, { id: 'x' }, { id: 'y', project, title: 't', text: '', by: { kind: 'robot' }, column: 'todo', messages: [], createdAt: 1, changedAt: 1 }];
    const w = new World(t, { text: JSON.stringify({ later: true, tasks: strange }) });
    assert.deepEqual(w.tasks.list(), { tasks: [] });
    const task = w.add('One');
    assert.equal(w.saved().later, true);
    assert.deepEqual(w.saved().tasks, [w.get(task), ...strange]);
  });

  test('a change that cannot be written is not made, and nothing is sent', t => {
    const w = new World(t);
    writeFileSync(join(w.data, 'state'), 'a file where the folder should be');
    assert.throws(() => w.add('One', 'a'));
    assert.deepEqual([w.tasks.list().tasks, w.sends, w.events], [[], [], []]);
  });
});

describe('a restart of the daemon', () => {
  test('gives the waiting messages to the sender again, in order, and sends nothing else', t => {
    const w = new World(t);
    const one = w.add('One', 'a'), two = w.add('Two', 'a');
    w.begin('a');
    w.stop('a', 'One.');
    w.begin('a');
    const first = w.tasks.reply({ task: two.id, text: 'Two, first.' }, person).task.messages.at(-1);
    const second = w.tasks.reply({ task: one.id, text: 'One, second.' }, person).task.messages.at(-1);
    const third = w.tasks.reply({ task: two.id, text: 'Two, third.' }, person).task.messages.at(-1);
    w.restart();
    assert.deepEqual(w.sends.map(send => send.id), [first.id, second.id, third.id]);
    assert.deepEqual(w.sends[0], { agent: 'a', id: first.id, text: first.text });
    w.now('a', 'needs', 'PermissionRequest');
    assert.deepEqual([w.column(one), w.column(two)], ['doing', 'needs'], 'whose turn it is was kept');
  });

  test('a turn that ended meanwhile is seen, and the next task goes out once', t => {
    const w = new World(t);
    const one = w.add('One', 'a'), two = w.add('Two', 'a');
    w.begin('a');
    Object.assign(w.agents.get('a'), { state: 'idle', since: ++w.clock, last: 'Ended alone.' });
    w.restart();
    assert.deepEqual([w.column(one), w.get(one).report.text, w.column(two)], ['check', 'Ended alone.', 'doing']);
    assert.equal(w.sends.length, 1);
    w.restart();
    assert.deepEqual(w.sends.map(send => send.id), [w.get(two).messages[0].id]);
  });

  test('an error or an interrupt that ended the turn meanwhile is not taken for an answer', t => {
    for (const [ended, column, report] of [['error', 'needs', 'API Error'], ['interrupt', 'check', undefined]]) {
      const w = new World(t), one = w.add('One', 'a'), two = w.add('Two', 'a');
      w.begin('a');
      Object.assign(w.agents.get('a'), { state: 'idle', since: ++w.clock, last: 'API Error', ended });
      w.restart();
      assert.deepEqual([w.column(one), w.get(one).report?.text, w.column(two)], [column, report, ended === 'error' ? 'todo' : 'doing'], ended);
    }
  });

  test('a typed message that was not confirmed is not delivered, unless the agent began to work after it', t => {
    const cases = [
      ['idle as before', {}, 'doing', 'notDelivered'],
      ['stopped', { state: 'stopped' }, 'doing', 'notDelivered'],
      ['not known', { state: 'unknown' }, 'doing', 'notDelivered'],
      ['works', { state: 'working' }, 'doing', 'delivered'],
      ['asks', { state: 'needs' }, 'needs', 'delivered'],
      ['worked and ended', { state: 'idle', last: 'Did it.' }, 'check', 'delivered']
    ];
    for (const [name, change, column, state] of cases) {
      const w = new World(t);
      const task = w.add('One', 'a');
      w.type('a');
      if (change.state) Object.assign(w.agents.get('a'), change, { since: ++w.clock });
      w.restart();
      assert.deepEqual([w.column(task), w.states(task), w.sends], [column, [state], []], name);
    }
  });

  test('until it is told to start it sends nothing, so nothing is given to the sender twice', t => {
    const w = new World(t);
    const one = w.add('One', 'a');
    w.begin('a');
    w.stop('a', 'One.');
    w.boot();
    w.stop('a', 'One.');
    const two = w.add('Two', 'b');
    assert.equal(two.column, 'todo');
    w.tasks.reply({ task: one.id, text: 'Again.' }, person);
    assert.deepEqual(w.sends, []);
    w.tasks.start(id => w.observed(id));
    assert.deepEqual(w.sends.map(send => send.id), [w.get(one).messages[1].id, w.get(two).messages[0].id]);
  });

  test('tasks of an agent that is not in the list are left alone', t => {
    const w = new World(t);
    const task = w.add('One', 'a');
    w.agents.delete('a');
    w.restart();
    assert.deepEqual([w.column(task), w.get(task).agent, w.sends], ['doing', 'a', []]);
    refused(() => w.tasks.reply({ task: task.id, text: 'x' }, person), 409, /removed/);
  });
});

describe('an agent that was removed', () => {
  test('leaves its open tasks in To do without an agent, without the messages that were not sent; another agent then gets the whole task', t => {
    const w = new World(t);
    const done = w.add('Done', 'a');
    w.begin('a');
    w.tasks.close({ task: done.id }, person);
    w.stop('a', 'x');
    const doing = w.add('Doing', 'a'), waits = w.add('Waits', 'a');
    w.begin('a');
    const unsent = w.tasks.reply({ task: doing.id, text: 'More.' }, person).task.messages[1];
    w.agents.delete('a');
    w.tasks.agentRemoved('a');
    for (const task of [doing, waits]) assert.deepEqual([w.column(task), 'agent' in w.get(task)], ['todo', false]);
    assert.deepEqual(w.states(doing), ['delivered']);
    assert.equal(w.kept.has(unsent.id), false);
    assert.deepEqual([w.column(done), w.get(done).agent], ['done', 'a']);
    assert.equal(w.tasks.current('a'), undefined);
    const given = w.tasks.assign({ task: doing.id, agent: 'b' }).task;
    assert.deepEqual(given.messages.map(message => message.text), [agentText(doing), agentText(doing)]);
    w.tasks.message('b', w.type('b').id, 'notDelivered');
    assert.ok(w.tasks.reply({ task: doing.id, text: 'Again.' }, person).task.messages.at(-1).text.startsWith(agentText(doing)), 'b never got it');
  });

  test('a message that was typed for it and not confirmed holds nothing at the next agent', t => {
    const w = new World(t);
    const task = w.add('One', 'a');
    w.type('a');
    w.agents.delete('a');
    w.tasks.agentRemoved('a');
    assert.deepEqual([w.column(task), w.states(task)], ['todo', ['notDelivered']]);
    w.tasks.assign({ task: task.id, agent: 'b' });
    w.begin('b');
    w.stop('b', 'Done by b.');
    assert.equal(w.column(task), 'check');
  });
});
