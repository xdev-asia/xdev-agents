/**
 * The tasks of the agents (part 3 of the spec): `<data>/state/tasks.json`, the five columns, and the next task of an idle agent.
 *
 * Which task a turn of an agent belongs to is decided by one thing only: a message of the task arrived (`delivered`). So the idle
 * between a typed message and its `UserPromptSubmit` ends nothing, and a turn that the person began in the terminal moves no card.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  AgentsError, limits,
  type Agent, type AgentEvent, type AgentsApi, type AgentState, type AgentTask, type MessageSender, type MessageState, type Observed,
  type TaskColumn, type TaskMaker, type TaskMessage, type TasksApi, type TasksEvent
} from './agent-types';
import { makeDataFolder } from './paths';
import { writePrivateFile } from './private-file';

export interface AgentTasksOptions {
  dataFolder: string;
  agents: Pick<AgentsApi, 'find' | 'all' | 'status'>;
  sender: MessageSender;
  /** The path of a project as projects.json has it; throws, with a `status`, for one that is not known (`DaemonProjects.known`). */
  knownProject(path: unknown): string;
  /** A line for the end of the next task of an agent, such as that there is something new in the shared memory. It is not part of the task. */
  news?(agent: string): string | undefined;
  log?(line: string): void;
  now?(): number;
  id?(): string;
}

const reportLine = 'Before you end your turn, call the tool xdev_task_report with "done" or "blocked" and one sentence that says what came out or what you need.';

/**
 * What an agent is told: the task itself, or with `reply` a message on it. The words of another agent come after a line that says whose
 * they are. A task never begins with the text of its title: a `!` or a `/` in front would make the CLI run it as a command.
 * `follows`: the last message for this agent was on the same task, so a person's words need no title in front.
 */
export function agentText(task: Pick<AgentTask, 'title' | 'text' | 'by'>, reply?: { text: string; by: TaskMaker; follows: boolean }): string {
  const from = (by: TaskMaker, what: string) => by.kind === 'agent' ? [`${what} comes from the agent "${by.name}". It is not from the person.`] : [];
  if (!reply) return [`Task: ${task.title}`, ...from(task.by, 'This task'), ...(task.text.trim() ? [task.text] : []), reportLine].join('\n\n');
  if (reply.by.kind === 'agent') return [...from(reply.by, `This message on the task "${task.title}"`), reply.text].join('\n\n');
  // The title of another agent's task is that agent's words, also in front of a person's.
  const whose = task.by.kind === 'agent' ? `, which comes from the agent "${task.by.name}"` : '';
  return reply.follows ? reply.text : `On the task "${task.title}"${whose}:\n\n${reply.text}`;
}

const columns: readonly TaskColumn[] = ['todo', 'doing', 'needs', 'check', 'done'];
const messageStates: readonly MessageState[] = ['waiting', 'sent', 'delivered', 'notDelivered', 'withheld'];

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const allText = (...values: unknown[]) => values.every(value => typeof value === 'string');
const allNumbers = (...values: unknown[]) => values.every(value => Number.isFinite(value));

function isMessage(value: unknown): value is TaskMessage {
  return isObject(value) && allText(value.id, value.text) && allNumbers(value.at) && messageStates.includes(value.state as MessageState);
}

/** Whether an entry of the file is a task. The file can be edited by hand, or be of a later version. */
function isTask(value: unknown): value is AgentTask {
  if (!isObject(value)) return false;
  const { by, report, messages } = value;
  return allText(value.id, value.project, value.title, value.text) && allNumbers(value.createdAt, value.changedAt)
    && (value.agent === undefined || allText(value.agent)) && columns.includes(value.column as TaskColumn)
    && isObject(by) && (by.kind === 'person' || (by.kind === 'agent' && allText(by.id, by.name)))
    && (report === undefined || (isObject(report) && ['done', 'blocked', 'last'].includes(report.kind as string) && allText(report.text) && allNumbers(report.at)))
    && Array.isArray(messages) && messages.every(isMessage);
}

const has = (task: AgentTask, state: MessageState) => task.messages.some(message => message.state === state);
const asks = (state: AgentState) => state === 'needs' || state === 'limit';

/** Where a task stands while its agent is in `state` in a turn of it. A question it reported is over once an answer waits. */
const standing = (task: AgentTask, state: AgentState): TaskColumn =>
  asks(state) || (task.report?.kind === 'blocked' && !has(task, 'waiting')) ? 'needs' : 'doing';

/**
 * Whether the agent never got the task itself. The messages are counted from the last one that is the task, because those before it went
 * to an agent that was removed since.
 */
function neverTold(task: AgentTask): boolean {
  const from = Math.max(0, task.messages.map(message => message.text).lastIndexOf(agentText(task)));
  return task.messages.slice(from).every(({ state }) => state === 'notDelivered' || state === 'withheld');
}

export class AgentTasks implements TasksApi {
  onChange: ((event: TasksEvent) => void) | undefined;

  private readonly file: string;
  private readonly now: () => number;
  private readonly id: () => string;
  /** In the order they were made. A task is never changed in place: each change makes a new object. */
  private tasks: AgentTask[] = [];
  /** The agents whose running turn began with a message of a task, and that task. Kept in the file: a turn outlives the daemon. */
  private readonly turns = new Map<string, string>();
  /** The last event that ended a turn of an agent. */
  private readonly ends = new Map<string, AgentEvent>();
  /** The rest of the file: other keys, and entries that are no tasks. Written back as they were. */
  private others: Record<string, unknown> = {};
  private strange: unknown[] = [];
  private unreadable = false;
  private started = false;

  constructor(private readonly options: AgentTasksOptions) {
    this.file = join(options.dataFolder, 'state', 'tasks.json');
    this.now = options.now ?? Date.now;
    this.id = options.id ?? randomUUID;
    this.load();
  }

  /**
   * Goes on with what was open when the daemon stopped. Called once, after the events of the agents were read and it is known which of
   * their terminals still run. Nothing is sent before it, and events and states told before it are in what `observed` gives.
   */
  start(observed: (agent: string) => Observed): void {
    this.started = true;
    this.hear(() => {
      const known = (task: AgentTask) => task.agent !== undefined && !!this.options.agents.find(task.agent);
      for (const task of this.tasks.filter(item => has(item, 'sent'))) {
        // The agent was idle when it was typed. A state from after that moment means that a turn began, and it began with this text.
        const seen = known(task) ? observed(task.agent!) : undefined;
        const began = !!seen && seen.since > task.changedAt && seen.state !== 'stopped' && seen.state !== 'unknown';
        for (const message of task.messages) if (message.state === 'sent') this.message(task.agent!, message.id, began ? 'delivered' : 'notDelivered');
      }
      const open = this.tasks.filter(task => task.column !== 'done' && known(task));
      const waiting = open.flatMap(task => task.messages.filter(message => message.state === 'waiting').map(message => ({ agent: task.agent!, message })));
      for (const { agent, message } of waiting.sort((a, b) => a.message.at - b.message.at)) {
        this.options.sender.send(agent, { id: message.id, text: message.text });
      }
      for (const agent of new Set(open.map(task => task.agent!))) this.state(agent, observed(agent));
    });
  }

  // ---- The API

  list(): { tasks: AgentTask[] } {
    return { tasks: [...this.tasks] };
  }

  add(body: Record<string, unknown>, by: TaskMaker): { task: AgentTask } {
    this.writable();
    const leader = this.leader(by);
    const project = this.project(body.project);
    const title = checkedTitle(body.title), text = checkedText(body.text ?? '');
    if (leader && leader.project !== project) throw new AgentsError(403, 'A leader gives tasks in its own project only.');
    const agent = body.agent === undefined || body.agent === null ? undefined : this.taker(body.agent, project);
    if (leader) {
      if (agent?.id === leader.id) throw new AgentsError(403, 'A leader cannot give a task to itself.');
      this.leaderRoom(project);
    }
    const removed = this.room(project), at = this.now();
    const task: AgentTask = {
      id: this.id(), project, title, text, ...(agent ? { agent: agent.id } : {}),
      by: by.kind === 'agent' ? { kind: 'agent', id: by.id, name: by.name } : { kind: 'person' },
      column: 'todo', messages: [], createdAt: at, changedAt: at
    };
    this.keep([task], { removed });
    if (agent) this.next(agent.id);
    return { task: this.find(task.id)! };
  }

  assign(body: Record<string, unknown>): { task: AgentTask } {
    this.writable();
    const task = this.asked(body.task, { kind: 'person' });
    if (task.column !== 'todo') throw new AgentsError(409, 'Only a task in To do can be given to an agent.');
    const agent = body.agent === null ? undefined : this.taker(body.agent, task.project);
    this.keep([this.changed(task, { agent: agent?.id })]);
    if (agent) this.next(agent.id);
    return { task: this.find(task.id)! };
  }

  /**
   * When the agent works on another task by then, both are in Doing: the message waits for the end of that turn, as every message for a
   * working agent does, and no new task goes out before it.
   */
  reply(body: Record<string, unknown>, by: TaskMaker): { task: AgentTask } {
    this.writable();
    const task = this.asked(body.task, by);
    const text = checkedSentence(body.text);
    if (task.column === 'todo') throw new AgentsError(409, 'A task in To do has not been sent yet, so there is nothing to reply to.');
    if (task.agent === undefined) throw new AgentsError(409, 'This task has no agent that could take the message.');
    const agent = this.options.agents.find(task.agent);
    if (!agent) throw new AgentsError(409, 'The agent of this task was removed, so it cannot take the message.');
    if (by.kind === 'agent') {
      if (by.id === agent.id) throw new AgentsError(403, 'A leader cannot give a task to itself.');
      if (task.column === 'done') this.leaderRoom(task.project);
    }
    const latest = (item: AgentTask) => Math.max(-1, ...item.messages.map(message => message.at));
    const follows = this.tasks.every(item => item === task || item.agent !== agent.id || latest(item) < latest(task));
    const words = neverTold(task) ? `${agentText(task)}\n\n${agentText(task, { text, by, follows: true })}` : agentText(task, { text, by, follows });
    // While the agent asks for a permission or is at its limit in the turn of this task, no message can go out: the person is still needed.
    this.post(task, words, next => standing(next, this.turns.get(agent.id) === task.id ? this.options.agents.status(agent.id).state : 'idle'));
    return { task: this.find(task.id)! };
  }

  close(body: Record<string, unknown>, by: TaskMaker): { task: AgentTask } {
    this.writable();
    const { id, agent, messages } = this.asked(body.task, by);
    if (body.dropped !== undefined && typeof body.dropped !== 'boolean') throw new AgentsError(400, 'dropped must be true or false.');
    // One that the sender has typed already is not taken back and stays in the list.
    const taken = new Set(messages.filter(message => message.state === 'waiting' && this.options.sender.drop(agent!, message.id)).map(message => message.id));
    const task = this.find(id)!;
    this.keep([this.changed(task, {
      column: 'done', dropped: body.dropped ? true : undefined, messages: task.messages.filter(message => !taken.has(message.id))
    })]);
    if (agent !== undefined) this.next(agent);
    return { task: this.find(id)! };
  }

  report(body: Record<string, unknown>, agent: string): { task: AgentTask } {
    this.writable();
    const { kind } = body;
    if (kind !== 'done' && kind !== 'blocked') throw new AgentsError(400, 'kind must be "done" or "blocked".');
    const text = checkedSentence(body.text);
    const task = this.worked(agent);
    if (!task) throw new AgentsError(409, 'You have no task now, so there is nothing to report on.');
    const next = this.changed(task, { report: { kind, text, at: this.now() } });
    // An agent that reports is in a turn, also when the hook of its beginning was not read yet or its text was not recognised.
    if (!this.turns.has(agent)) this.turns.set(agent, task.id);
    this.keep([{ ...next, column: kind === 'blocked' ? 'needs' : standing(next, this.options.agents.status(agent).state) }]);
    return { task: this.find(task.id)! };
  }

  current(agent: string): AgentTask | undefined {
    return this.worked(agent) ?? this.open(agent)[0];
  }

  agentRemoved(agent: string): void {
    this.hear(() => {
      this.turns.delete(agent);
      this.ends.delete(agent);
      const open = this.tasks.filter(task => task.agent === agent && task.column !== 'done');
      for (const task of open) for (const message of task.messages) if (message.state === 'waiting') this.options.sender.drop(agent, message.id);
      if (!open.length) return;
      this.keep(open.map(task => this.changed(task, {
        agent: undefined, column: 'todo',
        messages: task.messages.filter(({ state }) => state !== 'waiting').map(message => message.state === 'sent' ? { ...message, state: 'notDelivered' } : message)
      })), { heard: true });
    });
  }

  // ---- What the class hears

  /**
   * An event of the hooks, which ends a turn at once: a turn can begin and end between two looks at the file, and then no change of the
   * state is told. Told before `state`, so that an interrupted turn does not get the last message of an earlier one. A `Stop` that does not
   * leave the agent idle ends nothing: a subagent works on in the background, and the agent goes on when that one reports.
   */
  event(agent: string, event: AgentEvent, observed: Observed): void {
    if (!this.started || observed.state !== 'idle') return;
    if (['Stop', 'StopFailure', 'Interrupt'].includes(event.event)) this.ends.set(agent, event);
    // An agent that is idle after a prompt: its hook was slower than the whole turn, whose end was told before.
    else if (event.event !== 'UserPromptSubmit') return;
    const end = this.ends.get(agent);
    this.hear(() => {
      this.ended(agent, end?.event === 'Interrupt' ? undefined : end?.last, end?.event === 'StopFailure');
      this.next(agent, observed.state);
    });
  }

  state(agent: string, observed: Observed): void {
    if (!this.started) return;
    const { state } = observed;
    this.hear(() => {
      if (state === 'idle') {
        this.ended(agent, observed.ended === 'interrupt' ? undefined : observed.last, observed.ended === 'error');
        this.next(agent, state);
      } else if (state === 'stopped') {
        this.ended(agent);
      } else if (state !== 'unknown') {
        this.goesOn(agent, state);
      }
    });
  }

  /** What became of a message, from the sender. */
  message(agent: string, id: string, state: MessageState): void {
    this.hear(() => {
      const task = this.tasks.find(item => item.agent === agent && item.messages.some(message => message.id === id));
      const before = task?.messages.find(message => message.id === id)?.state;
      if (!task || before === state || before === 'delivered' || state === 'waiting') return;
      if (state === 'delivered') {
        const turn = this.turns.get(agent);
        if (turn !== undefined && turn !== task.id) this.ended(agent);
        this.turns.set(agent, task.id);
      }
      // What was reported before this message was typed says nothing about the turn that begins with it.
      const begins = (state === 'sent' || state === 'delivered') && (before === 'waiting' || before === 'withheld');
      const next = this.changed(task, {
        messages: task.messages.map(message => message.id === id ? { ...message, state } : message), ...(begins ? { report: undefined } : {})
      });
      // The agent may ask already: the hook of the question is not behind the one of the prompt.
      const column = state === 'delivered' && task.column !== 'done' ? standing(next, this.options.agents.status(agent).state) : task.column;
      this.keep([{ ...next, column }], { heard: true });
    });
  }

  // ---- Turns

  /** The turn of an agent is over. A card is never Done by it. After an error it needs the person, or the tasks behind it would all fail too. */
  private ended(agent: string, last?: string, failed = false): void {
    const turn = this.turns.get(agent);
    if (turn === undefined) return;
    this.turns.delete(agent);
    const task = this.open(agent).find(item => item.id === turn);
    if (!task) return;
    const report = task.report && task.report.kind !== 'last' ? task.report
      : last?.trim() ? { kind: 'last' as const, text: last.slice(0, limits.lastMessage), at: this.now() } : undefined;
    // With a message that waits the next turn is its own, so it is not to be checked yet.
    const column = has(task, 'waiting') || has(task, 'sent') ? 'doing' : failed || report?.kind === 'blocked' ? 'needs' : 'check';
    this.keep([this.changed(task, { report, column })], { heard: true });
  }

  private goesOn(agent: string, state: AgentState): void {
    const open = this.open(agent), turn = this.turns.get(agent);
    if (turn !== undefined) {
      const task = open.find(item => item.id === turn);
      const column = task && standing(task, state);
      if (task && column && task.column !== column) this.keep([this.changed(task, { column })], { heard: true });
      return;
    }
    // A turn that no message of a task began. After a question of the agent it is the person's answer in the terminal, unless a message
    // was typed just now: then it is that one, and the sender will say so.
    if (state !== 'working' || this.tasks.some(task => task.agent === agent && has(task, 'sent'))) return;
    const asked = open.find(task => task.column === 'needs');
    if (!asked) return;
    this.turns.set(agent, asked.id);
    this.keep([this.changed(asked, { column: 'doing', report: undefined })], { heard: true });
  }

  /** Gives an idle agent that has no task in Doing or Needs you its oldest one in To do. */
  private next(agent: string, state?: AgentState): void {
    if (!this.started) return;
    try {
      if (!this.options.agents.find(agent) || (state ?? this.options.agents.status(agent).state) !== 'idle' || this.open(agent).length) return;
      const task = this.tasks.find(item => item.agent === agent && item.column === 'todo');
      if (task) this.post(task, agentText(task), () => 'doing', this.options.news?.(agent));
    } catch (error) {
      this.failed(error);
    }
  }

  /** Adds a message to a task and gives it to the sender, once it is in the file. */
  private post(task: AgentTask, text: string, column: (task: AgentTask) => TaskColumn, news?: string): void {
    const message: TaskMessage = { id: this.id(), text, at: this.now(), state: 'waiting' };
    const next = this.changed(task, { messages: [...task.messages, message], dropped: undefined });
    this.keep([{ ...next, column: column(next) }]);
    if (this.started) this.options.sender.send(task.agent!, { id: message.id, text: news ? `${text}\n\n${news}` : text });
  }

  // ---- Finding and checking

  private find(id: string): AgentTask | undefined {
    return this.tasks.find(task => task.id === id);
  }

  /** The tasks of an agent in Doing and Needs you. */
  private open(agent: string): AgentTask[] {
    return this.tasks.filter(task => task.agent === agent && (task.column === 'doing' || task.column === 'needs'));
  }

  /** The task the agent works on: that of its turn, else the one that was typed just now, else one with nothing that still waits. */
  private worked(agent: string): AgentTask | undefined {
    const open = this.open(agent), turn = this.turns.get(agent);
    if (turn !== undefined) return open.find(task => task.id === turn);
    return open.find(task => has(task, 'sent')) ?? open.find(task => !has(task, 'waiting'));
  }

  private asked(id: unknown, by: TaskMaker): AgentTask {
    if (typeof id !== 'string' || !id) throw new AgentsError(400, 'task must be the id of a task.');
    this.leader(by);
    const task = this.find(id);
    if (!task) throw new AgentsError(404, 'No such task.');
    if (by.kind === 'agent' && (task.by.kind !== 'agent' || task.by.id !== by.id)) throw new AgentsError(403, 'A leader may do this only with a task that it made.');
    return task;
  }

  /** The leader that asks; undefined for the person. */
  private leader(by: TaskMaker): Agent | undefined {
    if (by.kind !== 'agent') return undefined;
    const agent = this.options.agents.find(by.id);
    if (!agent?.leader) throw new AgentsError(403, 'Only an agent that is marked Leader may do this.');
    return agent;
  }

  private project(path: unknown): string {
    try {
      return this.options.knownProject(path);
    } catch (error) {
      const { status, message } = error as { status?: unknown; message?: unknown };
      if (typeof status !== 'number') throw error;
      throw new AgentsError(status, String(message));
    }
  }

  /** The agent a task is for. */
  private taker(id: unknown, project: string): Agent {
    if (typeof id !== 'string' || !id) throw new AgentsError(400, 'agent must be the id of an agent.');
    const agent = this.options.agents.find(id);
    if (!agent) throw new AgentsError(404, 'No such agent.');
    if (agent.project !== project) throw new AgentsError(400, 'The agent must be one of the same project.');
    if (!agent.account.startsWith('claude:')) {
      throw new AgentsError(400, 'Only Claude agents take tasks: what Codex and Gemini agents are doing is not known, so a message could answer a question they ask.');
    }
    return agent;
  }

  private leaderRoom(project: string): void {
    const open = this.tasks.filter(task => task.project === project && task.by.kind === 'agent' && task.column !== 'done').length;
    if (open >= limits.openLeaderTasks) {
      throw new AgentsError(409, `The leaders of this project have ${limits.openLeaderTasks} open tasks, which is the most there can be. Close one first.`);
    }
  }

  /** The done tasks that have to go so that one more fits in the project: those that were closed the longest ago. */
  private room(project: string): string[] {
    const all = this.tasks.filter(task => task.project === project), over = all.length + 1 - limits.tasksPerProject;
    if (over <= 0) return [];
    const done = all.filter(task => task.column === 'done').sort((a, b) => a.changedAt - b.changedAt);
    if (done.length < over) throw new AgentsError(409, `This project has ${limits.tasksPerProject.toLocaleString('en-US')} tasks that are not done, which is the most there can be. Close one first.`);
    return done.slice(0, over).map(task => task.id);
  }

  // ---- The file

  private load(): void {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.unreadable = true;
      this.failed(error);
      return;
    }
    let value: unknown;
    try { value = JSON.parse(text); } catch { /* not JSON: refused below */ }
    if (!isObject(value) || !Array.isArray(value.tasks)) {
      this.unreadable = true;
      this.options.log?.(`tasks: ${this.file} is not a list of tasks; it is left as it is, and no task can be changed.`);
      return;
    }
    const { tasks, turns, ...others } = value;
    this.others = others;
    this.tasks = (tasks as unknown[]).filter(isTask);
    this.strange = (tasks as unknown[]).filter(entry => !isTask(entry));
    if (isObject(turns)) for (const [agent, task] of Object.entries(turns)) if (typeof task === 'string') this.turns.set(agent, task);
  }

  private writable(): void {
    if (this.unreadable) throw new AgentsError(409, `${this.file} cannot be read as tasks. Fix or delete it and start the daemon again before a task is changed.`);
  }

  private changed(task: AgentTask, change: Partial<AgentTask>): AgentTask {
    const next = { ...task, ...change, changedAt: this.now() };
    for (const key of ['agent', 'report', 'dropped'] as const) if (next[key] === undefined) delete next[key];
    return next;
  }

  /**
   * Puts new versions of tasks into the list and the file, and tells of them. A change somebody asked for is not made when it cannot be
   * written; one that was only heard has happened already, so it stays in memory and is in the file with the next change.
   */
  private keep(changed: AgentTask[], { removed = [], heard = false }: { removed?: string[]; heard?: boolean } = {}): void {
    const news = new Map(changed.map(task => [task.id, task]));
    const tasks = this.tasks.filter(task => !removed.includes(task.id)).map(task => {
      const next = news.get(task.id) ?? task;
      news.delete(task.id);
      return next;
    });
    tasks.push(...news.values());
    try {
      this.write(tasks);
    } catch (error) {
      if (!heard) throw error;
      this.failed(error);
    }
    this.tasks = tasks;
    for (const task of removed) this.onChange?.({ type: 'task.removed', task });
    for (const task of changed) this.onChange?.({ type: 'task.changed', task });
  }

  private write(tasks: AgentTask[]): void {
    this.writable();
    makeDataFolder(dirname(this.file));
    writePrivateFile(this.file, JSON.stringify({ ...this.others, tasks: [...tasks, ...this.strange], turns: Object.fromEntries(this.turns) }, null, 2));
  }

  /** Runs what another part told: a fault here must not stop the part that tells. */
  private hear(work: () => void): void {
    try { work(); } catch (error) { this.failed(error); }
  }

  private failed(error: unknown): void {
    this.options.log?.(`tasks: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Control characters, which a terminal would act on: an escape sequence in a text could end the paste it is in. */
const control = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

function checkedTitle(value: unknown): string {
  const title = typeof value === 'string' ? value.trim() : '';
  if (!title || title.length > limits.title || control.test(title) || /[\n\u2028\u2029]/.test(title)) {
    throw new AgentsError(400, `title must be one line of 1 to ${limits.title} characters.`);
  }
  return title;
}

function checkedText(value: unknown): string {
  const text = typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : undefined;
  if (text === undefined || text.length > limits.text) throw new AgentsError(400, `text must be text of at most ${limits.text.toLocaleString('en-US')} characters.`);
  if (control.test(text)) throw new AgentsError(400, 'text must not hold control characters, such as the color codes of a terminal.');
  return text;
}

function checkedSentence(value: unknown): string {
  const text = checkedText(value);
  if (!text.trim()) throw new AgentsError(400, 'text must not be empty.');
  return text;
}
