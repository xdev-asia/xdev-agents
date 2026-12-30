/**
 * What the Agents and Tasks pages show: the groups, the words of the states, where a message goes, and how the events of the daemon change
 * what the page knows. No React and no browser, so it is tested without a page.
 */
import { limits, type MessageState } from '../daemon/agent-types';
import type { AccountUsage } from '../account-usage';
import { appName } from '../names';
import type { AgentState, AgentTask, Provider, PublicAgent, PublicProject, TaskColumn, TaskMessage } from './api-types';
import { duration, quotaBars, span, type QuotaBar } from './quota';
import { endedAt, failure, isActive, setupState } from './runs-view';

export { span };

const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name, undefined, { numeric: true });
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
export const count = (number: number, one: string, many = `${one}s`): string => `${number} ${number === 1 ? one : many}`;

// ---- The list

const groupTitles: ReadonlyArray<{ state: AgentState; title: string }> = [
  { state: 'needs', title: 'Needs you' },
  { state: 'limit', title: 'Limit reached' },
  { state: 'working', title: 'Working' },
  // All that is known of these is that their terminal runs: Codex and Gemini agents, and Claude ones that sent no event.
  { state: 'unknown', title: 'Running' },
  { state: 'idle', title: 'Idle' },
  { state: 'stopped', title: 'Stopped' }
];

/** The state of an agent, where one this page does not know (a newer daemon) counts as unknown. */
export function agentState(agent: PublicAgent): AgentState {
  return groupTitles.some(group => group.state === agent.status.state) ? agent.status.state : 'unknown';
}

/** An agent as the page shows it. `asks`: it is idle, and a task of it needs the person: it is blocked, or its turn ended with an error. */
export interface ShownAgent extends PublicAgent { asks?: { task: string; text: string } }

const lastMessage = (task: AgentTask): TaskMessage | undefined => task.messages[task.messages.length - 1];
/** Since when a task needs the person, as far as that is known. */
const neededSince = (task: AgentTask): number => task.report?.at ?? task.changedAt;

/** Marks the agents that need the person although the state the daemon tells is not `needs`. The others stay the same objects. */
export function withAsks(agents: PublicAgent[], tasks: readonly AgentTask[]): ShownAgent[] {
  const first = new Map<string, AgentTask>();
  for (const task of tasks) {
    const other = task.agent === undefined ? undefined : first.get(task.agent);
    if (task.agent !== undefined && task.column === 'needs' && (!other || neededSince(task) < neededSince(other))) first.set(task.agent, task);
  }
  if (!first.size) return agents;
  return agents.map(agent => {
    const task = first.get(agent.id), state = agentState(agent);
    if (!task || (state !== 'idle' && state !== 'unknown')) return agent;
    // A report that it is done says nothing about what is wrong now.
    const text = (task.report && task.report.kind !== 'done' ? oneLine(task.report.text) : '') || oneLine(agent.status.detail ?? '') || `“${task.title}” needs you`;
    return { ...agent, asks: { task: task.id, text } };
  });
}

/** It runs with an account that is not signed in and says nothing, so it asks for the sign-in. One that did report something has another way in. */
export const asksForSignIn = (agent: PublicAgent): boolean => !!agent.signedOut && agentState(agent) === 'unknown';

/** The set-up of an agent that was not started since: it runs, failed or was stopped. */
const setupOf = (agent: PublicAgent): ReturnType<typeof setupState> => (agentState(agent) === 'stopped' ? setupState(agent) : undefined);

/** The state an agent is shown and grouped with; what a message or a stop does goes by `agentState`. */
export function shownState(agent: ShownAgent): AgentState {
  const setup = setupOf(agent);
  if (setup === 'runs') return 'working';
  return agent.asks || asksForSignIn(agent) || setup === 'failed' ? 'needs' : agentState(agent);
}

/** Since when it is in the state it is shown with. */
const shownSince = (agent: ShownAgent): number => {
  const setup = setupOf(agent);
  return setup === 'runs' ? agent.setup!.at : setup === 'failed' ? endedAt(agent.setup!) : agent.status.since;
};

export interface AgentGroup { state: AgentState; title: string; agents: ShownAgent[] }

/** The groups that have agents, those that need the person first: among them by the longest wait, elsewhere the leader, then by name. */
export function groupAgents(agents: readonly ShownAgent[]): AgentGroup[] {
  return groupTitles.map(({ state, title }) => ({
    state, title,
    agents: agents.filter(agent => shownState(agent) === state)
      .sort((a, b) => (state === 'needs' ? shownSince(a) - shownSince(b) : Number(b.leader) - Number(a.leader)) || byName(a, b))
  })).filter(group => group.agents.length);
}

export const needing = (agents: readonly ShownAgent[]): ShownAgent[] => agents.filter(agent => shownState(agent) === 'needs');

export function pageTitle(agents: readonly ShownAgent[]): string {
  const waiting = needing(agents).length;
  return waiting ? `(${waiting}) ${appName}` : appName;
}

const stateWords: Record<AgentState, string> = {
  needs: 'Needs you', limit: 'Limit reached', working: 'Working', unknown: 'State unknown', idle: 'Idle', stopped: 'Stopped'
};

/** The state in words and how long it lasts. Of a Codex or Gemini agent that runs only the last output is known. */
export function stateLine(agent: ShownAgent, now: number): { word: string; time?: string } {
  const { outputAt, resetsAt } = agent.status, since = shownSince(agent), state = shownState(agent);
  if (setupOf(agent) === 'runs') return { word: 'Getting ready', time: span(now - since) };
  if (asksForSignIn(agent)) return { word: 'Not signed in', ...(since > 0 ? { time: span(now - since) } : {}) };
  if (state === 'unknown') {
    const output = outputAt ? `output ${span(now - outputAt)} ago` : undefined;
    if (agent.provider !== 'claude') return { word: output ? `O${output.slice(1)}` : 'Running' };
    return { word: stateWords.unknown, ...(output ? { time: output } : {}) };
  }
  if (state === 'limit' && resetsAt) return { word: stateWords.limit, time: resetsAt > now ? `resets in ${duration(resetsAt - now)}` : 'has reset' };
  return { word: stateWords[state], ...(since > 0 ? { time: span(now - since) } : {}) };
}

/** How many messages for the agent were not sent yet. */
export function waitingMessages(agent: PublicAgent, tasks: readonly AgentTask[]): number {
  return tasks.filter(task => task.agent === agent.id && task.column !== 'done').reduce((sum, task) => sum + task.messages.filter(message => message.state === 'waiting').length, 0);
}

/** Its last message did not arrive while it is the task the agent is on: the agent gets no other one until the person replies or closes this one. */
export function holdsBack(task: AgentTask): boolean {
  const state = lastMessage(task)?.state;
  return (task.column === 'doing' || task.column === 'needs') && (state === 'notDelivered' || state === 'withheld');
}

/**
 * The task the turn of the agent belongs to: the one in Doing or Needs you whose message came last, because the messages go out one after
 * the other. Another one there waits for the end of that turn, or for the person.
 */
function turnTask(agent: PublicAgent, tasks: readonly AgentTask[]): AgentTask | undefined {
  let latest: AgentTask | undefined, at = -Infinity;
  for (const task of tasks) {
    if (task.agent !== agent.id || (task.column !== 'doing' && task.column !== 'needs')) continue;
    for (const message of task.messages) if (message.state === 'delivered' && message.at > at) [latest, at] = [task, message.at];
  }
  return latest;
}

/** Whether what the agent asks now, or its limit, is about this task and not about another one it has. */
export function asksOn(task: AgentTask, agent: PublicAgent, tasks: readonly AgentTask[]): boolean {
  const state = agentState(agent);
  return task.column === 'needs' && (state === 'needs' || state === 'limit') && turnTask(agent, tasks)?.id === task.id;
}

/**
 * Since when a task is in its column. Undefined where that is not known: `changedAt` changes with every message, so a task in Doing, or one
 * that needs the person without a report or a question, would seem to begin again. Of a task in To do it is the time it was made.
 */
export function taskSince(task: AgentTask, agent: PublicAgent | undefined, tasks: readonly AgentTask[]): number | undefined {
  switch (task.column) {
    case 'todo': return task.createdAt;
    case 'doing': return undefined;
    case 'needs': return agent && asksOn(task, agent, tasks) ? agent.status.since : task.report?.at;
    case 'check': case 'done': return task.changedAt;
  }
}

const signInWords = (agent: PublicAgent): string => `${agent.accountName ?? 'Its account'} is not signed in. Sign in in its terminal.`;

/** What there is to say of the set-up of an agent that was not started since. */
export function setupWords(agent: PublicAgent): string {
  const { setup } = agent;
  switch (setup && setupOf(agent)) {
    case 'runs': return oneLine(setup!.commands.find(command => command.state === 'running')?.text ?? (setup!.state === 'waiting' ? 'Waits for the commands of other agents' : ''));
    case 'failed': return failure(setup!);
    case 'stopped': return `The set-up was stopped${setup!.why ? `: ${setup!.why}` : ''}`;
    default: return '';
  }
}

/** What the daemon noted of an agent that neither works nor asks: how it ended, that its conversation is a new one, or its limit. */
export function agentNote(agent: PublicAgent): string {
  if (asksForSignIn(agent)) return signInWords(agent);
  const state = agentState(agent);
  return state === 'needs' || state === 'working' ? '' : oneLine(agent.status.detail ?? '');
}

/** What the agent does or asks, or what waits for it, in one line; empty when there is nothing to say. */
export function agentDetail(agent: ShownAgent, tasks: readonly AgentTask[]): string {
  const state = agentState(agent), detail = oneLine(agent.status.detail ?? '');
  if (asksForSignIn(agent)) return signInWords(agent);
  if (agent.asks) return agent.asks.text;
  const setup = setupOf(agent);
  if (setup === 'runs' || setup === 'failed') return setupWords(agent);
  const own = (column: TaskColumn) => tasks.filter(task => task.agent === agent.id && task.column === column);
  if (state === 'needs') return detail || 'It asks something in its terminal.';
  if (state === 'working' || state === 'limit') return (turnTask(agent, tasks) ?? own('doing')[0] ?? own('needs')[0])?.title ?? detail;
  if (state === 'stopped' && detail) return detail;
  if (setup) return setupWords(agent);
  if (state === 'idle' && isActive(agent.checks)) {
    const running = agent.checks!.commands.find(command => command.state === 'running');
    return running ? `Its checks run: ${oneLine(running.text)}` : 'Its checks wait for other commands';
  }
  if (tasks.some(task => task.agent === agent.id && holdsBack(task))) return 'A message did not arrive: its tasks wait for you';
  if (state === 'idle' && agent.hold) {
    const waiting = waitingMessages(agent, tasks);
    if (waiting) return `${count(waiting, 'message waits', 'messages wait')}: open it to see why`;
  }
  const check = own('check').length, todo = own('todo').length;
  if (check) return `${count(check, 'task')} to check`;
  return state === 'stopped' && todo ? `${count(todo, 'task waits', 'tasks wait')} for its start` : detail;
}

/** The window of the account's quota that is used most: a row has room for one. */
export function fullestWindow(usage: AccountUsage | undefined, now: number): QuotaBar | undefined {
  return quotaBars(usage, now).reduce<QuotaBar | undefined>((most, bar) => (!most || bar.used > most.used ? bar : most), undefined);
}

/** The name of the project in the list of projects, else the last folder of its path (`/` and `\`, whatever system the daemon runs on). */
export function projectName(path: string, projects: readonly Pick<PublicProject, 'path' | 'name'>[] = []): string {
  return projects.find(project => project.path === path)?.name ?? path.split(/[\\/]+/).filter(Boolean).pop() ?? path;
}

export type StartProblem = { kind: 'trust' | 'other'; text: string };

/** Why the agent cannot be started now; undefined when it can, or when the projects were not read yet (the daemon decides then). */
export function startProblem(agent: PublicAgent, projects: readonly PublicProject[] | undefined): StartProblem | undefined {
  if (agent.accountName === undefined) return { kind: 'other', text: 'Its account was removed, so it cannot be started.' };
  if (!projects) return undefined;
  const name = projectName(agent.project, projects), project = projects.find(item => item.path === agent.project);
  if (!project) return { kind: 'other', text: `${name} is no longer on the Projects page. Add it again to start this agent.` };
  if (project.missing) return { kind: 'other', text: `The folder of ${name} is not there.` };
  return project.trusted ? undefined : { kind: 'trust', text: `${name} is not trusted. An agent starts only in a trusted project.` };
}

/** What a start does with the conversation, as the daemon does it for each CLI. */
export function startWords(agent: PublicAgent): string {
  if (agent.provider === 'claude') return 'A start goes on with the same conversation.';
  // Codex goes on with the last conversation of a folder, which in the folder of the project can be the one of somebody else.
  return agent.provider === 'codex' && agent.worktree ? 'A start goes on with the last conversation in its folder.' : 'A start begins a new conversation.';
}

/** What a stop ends now, to be asked first; undefined for an agent that is known to do nothing. */
export function stopQuestion(agent: PublicAgent): string | undefined {
  const ends: Partial<Record<AgentState, string>> = {
    working: 'It is working, and this turn ends unfinished.',
    needs: 'It waits for your answer, and the question is lost.',
    limit: 'It has reached the usage limit of its account. What it had begun stays as it is.',
    unknown: 'What it does now is not known. If it is in the middle of something, that ends unfinished.'
  };
  const now = ends[agentState(agent)];
  return now && `${now} ${startWords(agent)}`;
}

/** `backend, leader, web and 4 others` */
export function someNames(all: readonly string[]): string {
  const names = [...all].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const shown = names.length > 4 ? [...names.slice(0, 3), `${names.length - 3} others`] : names;
  return shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

// ---- Tasks

const providerNames: Record<Provider, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI' };

/** Why agents of this CLI get no tasks and no messages; undefined for Claude Code. */
export function noTasksReason(provider: Provider): string | undefined {
  return provider === 'claude' ? undefined
    : `${providerNames[provider]} does not tell when it is idle or asks something, so a task could answer a question by accident. Type in its terminal instead.`;
}

/** Why the page has no message field for this agent. */
export function noMessagesReason(agent: PublicAgent): string | undefined {
  if (agent.accountName === undefined && agentState(agent) === 'stopped') return `The account of ${agent.name} was removed, so it cannot be started and gets no message any more. Make a new agent for its work.`;
  return noTasksReason(agent.provider);
}

/** The agents of a project by whether a task can be given to them. */
export function agentsFor(project: string, agents: readonly PublicAgent[]): { able: PublicAgent[]; unable: PublicAgent[] } {
  const own = agents.filter(agent => agent.project === project).sort(byName);
  return { able: own.filter(agent => !noTasksReason(agent.provider)), unable: own.filter(agent => noTasksReason(agent.provider)) };
}

export const columnTitles: ReadonlyArray<{ id: TaskColumn; title: string; empty: string }> = [
  { id: 'todo', title: 'To do', empty: 'No task waits.' },
  { id: 'doing', title: 'Doing', empty: 'No agent works on a task.' },
  { id: 'needs', title: 'Needs you', empty: 'Nothing needs you.' },
  { id: 'check', title: 'To check', empty: 'Nothing to check.' },
  { id: 'done', title: 'Done', empty: 'No task was closed yet.' }
];

export interface BoardColumnView { id: TaskColumn; title: string; empty: string; tasks: AgentTask[] }

/** To do in the order the agents take it, Needs you by the longest wait, the others by the last change. */
export function boardColumns(tasks: readonly AgentTask[], project?: string): BoardColumnView[] {
  return columnTitles.map(column => ({
    ...column,
    tasks: tasks.filter(task => task.column === column.id && (project === undefined || task.project === project)).sort((a, b) =>
      column.id === 'todo' ? a.createdAt - b.createdAt : column.id === 'needs' ? neededSince(a) - neededSince(b) : b.changedAt - a.changedAt)
  }));
}

/** The task a message to the agent replies on: the one it asks about, else the one in Doing, Needs you or To check that changed last. */
export function messageTarget(agent: ShownAgent, tasks: readonly AgentTask[]): AgentTask | undefined {
  return tasks.find(task => task.id === agent.asks?.task) ?? tasks.filter(task => task.agent === agent.id && (task.column === 'doing' || task.column === 'needs' || task.column === 'check'))
    .sort((a, b) => b.changedAt - a.changedAt || b.createdAt - a.createdAt)[0];
}

/** A text that was begun and not sent. */
export interface Draft {
  text: string;
  /** Of a new task. */
  title?: string;
  /** The task a message was begun for; null: it makes a new one. */
  target?: string | null;
}

export interface DraftTarget {
  /** The task the message replies on; undefined when it makes a new one. */
  target?: AgentTask;
  /** The task it was begun for takes no message any more, so it goes nowhere until the person says where. */
  lost?: true;
  /** What there is to say when the task of the agent is another one by now, and that one (undefined: a new task). */
  title?: string;
  note?: string;
  instead?: AgentTask;
}

/** Where a message goes that may have been begun a while ago: to the task it was begun for, whatever the agent has now. */
export function draftTarget({ text, target }: Draft, agent: ShownAgent, tasks: readonly AgentTask[]): DraftTarget {
  const now = messageTarget(agent, tasks), other = now ? `The task of ${agent.name} is now “${now.title}”.` : '';
  if (!text || target === undefined || target === (now?.id ?? null)) return now ? { target: now } : {};
  if (target === null) return { instead: now, title: 'This message makes a new task', note: other };
  const begun = tasks.find(task => task.id === target);
  if (!begun || begun.agent !== agent.id || begun.column === 'todo') return { lost: true, instead: now, title: 'This reply has no task', note: `The one it was begun for cannot take it any more. ${other}`.trim() };
  const closed = begun.column === 'done' ? 'It was closed meanwhile, and the reply opens it again.' : '';
  return { target: begun, instead: now, title: `This reply is for “${begun.title}”`, note: [closed, other].filter(Boolean).join(' ') };
}

/** The draft once its text was changed to `text`: one that was begun keeps its task, a new one is for `now` (null: a new task). */
export const typedDraft = (begun: Draft, text: string, now?: string | null): Draft => ({ text, target: begun.text && begun.target !== undefined ? begun.target : now });

/** What stays in the field once `sent` is on its way: what was typed after it. A text that was changed meanwhile stays whole. */
export const unsent = (text: string, sent: string): string => (text.startsWith(sent) ? text.slice(sent.length) : text);

/** At most `limits.title` characters, not cut inside a pair that is one character on the screen. */
function shortTitle(line: string): string {
  return line.length <= limits.title ? line : `${line.slice(0, limits.title - 1).replace(/[\ud800-\udbff]$/, '')}…`;
}

/** The request a message to the agent becomes: a reply on its task, or a new task whose title is the first line. */
export function messageRequest(agent: PublicAgent, target: AgentTask | undefined, input: string): { path: string; body: Record<string, unknown> } {
  const text = input.trim();
  if (target) return { path: '/api/tasks/reply', body: { task: target.id, text } };
  return { path: '/api/tasks/add', body: { project: agent.project, title: shortTitle(oneLine(text.split('\n', 1)[0])), text, agent: agent.id } };
}

/** Why a text cannot be sent as a message or a task. */
export function textProblem(text: string): string | undefined {
  const length = text.trim().length;
  if (!length) return 'Write what the agent should do.';
  return length > limits.text ? `A message has at most ${limits.text.toLocaleString('en')} characters; this one has ${length.toLocaleString('en')}.` : undefined;
}

/** When a message that waits goes out. */
export function waitingHint(agent: PublicAgent): string {
  const { name } = agent, state = agentState(agent);
  if (agent.accountName === undefined && state === 'stopped') return `${name} cannot be started any more, so it does not go out.`;
  if (agent.hold === 'checks') return `It goes out when the checks of ${name} are over.`;
  if (agent.hold) return `It is held back: open ${name} to see why.`;
  if (state === 'limit') return `${name} is at its usage limit. Once that has reset, go on in its terminal, or stop ${name} and start it: then it goes out.`;
  return `It goes out when ${name} is idle.`;
}

/**
 * What became of a message, in words; `trouble` when the person has to look. `waits`: when it goes out (`waitingHint`). `blocks`: the next
 * tasks of the agent wait for the person (`holdsBack`).
 */
export function messageWords(state: MessageState, agent: string, { waits, blocks }: { waits?: string; blocks?: boolean } = {}): { label: string; hint?: string; trouble: boolean } {
  const held = blocks ? ` The next tasks of ${agent} wait until you reply or close this one.` : '';
  switch (state) {
    case 'waiting': return { label: 'Waiting', hint: waits ?? `It goes out when ${agent} is idle.`, trouble: false };
    case 'sent': return { label: 'Sent, not confirmed yet', trouble: false };
    case 'delivered': return { label: 'Delivered', trouble: false };
    case 'notDelivered': return { label: 'Not delivered', hint: `${agent} did not confirm it within 10 s. It is not sent again by itself: look in the terminal first.${held}`, trouble: true };
    case 'withheld': return { label: 'Not sent', hint: `The state of ${agent} changed just before Enter, so the text may stand in the input field of its terminal. Look there before you send it again.${held}`, trouble: true };
  }
}

/** What happens to a message that is written now; empty when it goes out at once. */
export function sendHint(agent: PublicAgent): string {
  if (asksForSignIn(agent)) return `${agent.name} asks for a sign-in in its terminal. A message goes out after that.`;
  switch (agentState(agent)) {
    case 'needs': return `${agent.name} asks something. Answer it in the terminal; a message goes out after that.`;
    // The daemon hears of the end of a limit only by the next prompt or the next start.
    case 'limit': return `The usage limit of its account is reached, and this state does not end by itself. Once the limit has reset, go on in its terminal, or stop ${agent.name} and start it: a message goes out after that.`;
    case 'working': return `${agent.name} works. A message goes out when it is done with this turn.`;
    case 'stopped': {
      const setup = setupOf(agent);
      if (setup === 'runs') return `${agent.name} gets ready. A message goes out when that is done and it is idle.`;
      return `${setup === 'failed' ? `The set-up of ${agent.name} failed` : `${agent.name} is stopped`}. A message goes out when it was started and is idle.`;
    }
    case 'unknown': return `${agent.name} did not say what it does. A message goes out when it reports that it is idle.`;
    case 'idle': return '';
  }
}

/** Why messages wait although the agent is idle, and what Send now does: Enter also sends what stands in the field. `waiting`: how many wait. */
export function holdNotice({ hold, name }: PublicAgent, waiting: number): { title: string; text: string; release: boolean } | undefined {
  if (!hold) return undefined;
  if (hold === 'checks') {
    return { title: waiting ? 'Messages wait' : 'A message would wait', text: `The checks of ${name} run on its files. ${waiting ? 'The messages go' : 'A message goes'} out when they are over.`, release: false };
  }
  const why = hold === 'typed' ? `Someone may have typed in the terminal, and the text may stand in the input field of ${name}.` : `A message that was not sent may stand in the input field of ${name}.`;
  // What the person typed and did not send is not sent from here while no message waits behind it.
  if (hold === 'typed' && !waiting) return { title: 'A message would wait', text: `${why} Send it or clear it there first.`, release: false };
  return {
    title: waiting ? 'Messages wait' : 'A text was not sent', release: true,
    text: `${why} Send now sends whatever stands there${waiting ? ' too' : ''}. If you do not want that, clear the field in the terminal first.`
  };
}

/** A name in a button or a tag, which cannot break into lines. */
export const shortName = (name: string): string => { const letters = [...name]; return letters.length > 16 ? `${letters.slice(0, 15).join('')}…` : name; };

export function reportTitle(kind: 'done' | 'blocked' | 'last', agent = 'the agent'): string {
  return kind === 'done' ? `${agent} reported it done` : kind === 'blocked' ? `${agent} is blocked` : `Last message of ${agent}`;
}

// ---- What the page knows

export interface AgentsState {
  status: 'loading' | 'error' | 'ready';
  /** Why the last read failed; with `ready` the page still shows what it had. */
  message?: string;
  agents: PublicAgent[];
  tasks: AgentTask[];
  /** The events that came since a read began, put on top of its answer, which may be older. Undefined when nothing is being read. */
  since?: Array<{ event: Record<string, unknown>; now: number }>;
}

export const noData: AgentsState = { status: 'loading', agents: [], tasks: [] };

export type AgentsAction =
  | { type: 'loading' }
  | { type: 'loaded'; agents: PublicAgent[]; tasks: AgentTask[] }
  | { type: 'failed'; message: string }
  | { type: 'event'; event: Record<string, unknown>; now: number }
  /** What a request answered with. `before`: what the page had when the request was sent. */
  | { type: 'answer'; agent?: PublicAgent; task?: AgentTask; before?: PublicAgent | AgentTask };

const put = <T extends { id: string }>(items: T[], item: T): T[] => (items.some(old => old.id === item.id) ? items.map(old => (old.id === item.id ? item : old)) : [...items, item]);
const without = <T extends { id: string }>(items: T[], id: unknown): T[] => (items.some(item => item.id === id) ? items.filter(item => item.id !== id) : items);
const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined);

function withEvent(state: AgentsState, event: Record<string, unknown>, now: number): AgentsState {
  let { agents, tasks } = state;
  const agent = record(event.agent), task = record(event.task);
  if (event.type === 'agent.changed' && typeof agent?.id === 'string' && record(agent.status)) agents = put(agents, event.agent as PublicAgent);
  else if (event.type === 'agent.removed') agents = without(agents, event.agent);
  else if (event.type === 'task.changed' && typeof task?.id === 'string' && Array.isArray(task.messages)) tasks = put(tasks, event.task as AgentTask);
  else if (event.type === 'task.removed') tasks = without(tasks, event.task);
  else if (event.type === 'terminal.activity') {
    const found = agents.find(item => item.terminal !== undefined && item.terminal === event.terminal && agentState(item) === 'unknown');
    if (found) agents = put(agents, { ...found, status: { ...found.status, outputAt: now } });
  }
  return agents === state.agents && tasks === state.tasks ? state : { ...state, agents, tasks };
}

export function reduceAgents(state: AgentsState, action: AgentsAction): AgentsState {
  switch (action.type) {
    case 'loading':
      return { ...state, status: state.status === 'ready' ? 'ready' : 'loading', since: [] };
    case 'loaded':
      return (state.since ?? []).reduce((next, { event, now }) => withEvent(next, event, now), { status: 'ready', agents: action.agents, tasks: action.tasks } as AgentsState);
    case 'failed':
      return { status: state.status === 'ready' ? 'ready' : 'error', message: action.message, agents: state.agents, tasks: state.tasks };
    case 'event': {
      // Also one that changes nothing here: the answer on its way may still have the agent that was removed.
      const next = withEvent(state, action.event, action.now);
      return state.since ? { ...next, since: [...state.since, { event: action.event, now: action.now }] } : next;
    }
    case 'answer': {
      // An event that came between the request and its answer is newer than the answer, and has put another object in the list.
      const { agent, task, before } = action;
      const fresh = <T extends { id: string }>(items: T[], item: T): T[] => (items.find(old => old.id === item.id) === before ? put(items, item) : items);
      return { ...state, agents: agent ? fresh(state.agents, agent) : state.agents, tasks: task ? fresh(state.tasks, task) : state.tasks };
    }
  }
}
