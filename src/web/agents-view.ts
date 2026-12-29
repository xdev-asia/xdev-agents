/**
 * What the Agents and Tasks pages show: the groups, the words of the states, where a message goes, and how the events of the daemon change
 * what the page knows. No React and no browser, so it is tested without a page.
 */
import { limits, type Hold, type MessageState } from '../daemon/agent-types';
import type { AccountUsage } from '../account-usage';
import { appName } from '../names';
import type { AgentState, AgentTask, Provider, PublicAgent, PublicProject, TaskColumn, TaskMessage } from './api-types';
import { duration, quotaBars, type QuotaBar } from './quota';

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

export interface AgentGroup { state: AgentState; title: string; agents: PublicAgent[] }

/** The groups that have agents, those that need the person first: among them by the longest wait, elsewhere the leader, then by name. */
export function groupAgents(agents: readonly PublicAgent[]): AgentGroup[] {
  return groupTitles.map(({ state, title }) => ({
    state, title,
    agents: agents.filter(agent => agentState(agent) === state)
      .sort((a, b) => (state === 'needs' ? a.status.since - b.status.since : Number(b.leader) - Number(a.leader)) || byName(a, b))
  })).filter(group => group.agents.length);
}

export const needing = (agents: readonly PublicAgent[]): PublicAgent[] => agents.filter(agent => agentState(agent) === 'needs');

export function pageTitle(agents: readonly PublicAgent[]): string {
  const waiting = needing(agents).length;
  return waiting ? `(${waiting}) ${appName}` : appName;
}

/** `40 s`, then as `duration` in quota.ts: `3 min`, `2 h 10 min`, `1 d 2 h`. */
export function span(ms: number): string {
  return ms < 60_000 ? `${Math.max(0, Math.floor(ms / 1000))} s` : duration(ms);
}

const stateWords: Record<AgentState, string> = {
  needs: 'Needs you', limit: 'Limit reached', working: 'Working', unknown: 'State unknown', idle: 'Idle', stopped: 'Stopped'
};

/** The state in words and how long it lasts. Of a Codex or Gemini agent that runs only the last output is known. */
export function stateLine(agent: PublicAgent, now: number): { word: string; time?: string } {
  const { since, outputAt, resetsAt } = agent.status, state = agentState(agent);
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

const lastMessage = (task: AgentTask): TaskMessage | undefined => task.messages[task.messages.length - 1];

/** Its last message did not arrive while it is the task the agent is on: the agent gets no other one until the person replies or closes this one. */
export function holdsBack(task: AgentTask): boolean {
  const state = lastMessage(task)?.state;
  return (task.column === 'doing' || task.column === 'needs') && (state === 'notDelivered' || state === 'withheld');
}

/** What the agent does or asks, or what waits for it, in one line; empty when there is nothing to say. */
export function agentDetail(agent: PublicAgent, tasks: readonly AgentTask[]): string {
  const state = agentState(agent), detail = oneLine(agent.status.detail ?? '');
  const own = (column: TaskColumn) => tasks.filter(task => task.agent === agent.id && task.column === column);
  if (state === 'needs') return detail || 'It asks something in its terminal.';
  if (state === 'working' || state === 'limit') {
    // Two can be in Doing: a reply waits there for the end of the turn that belongs to the other one.
    const doing = own('doing');
    return (doing.find(task => lastMessage(task)?.state !== 'waiting') ?? doing[0] ?? own('needs')[0])?.title ?? detail;
  }
  if (tasks.some(task => task.agent === agent.id && holdsBack(task))) return 'A message did not arrive: its tasks wait for you';
  if (state === 'idle' && agent.hold) {
    const waiting = waitingMessages(agent, tasks);
    if (waiting) return `${count(waiting, 'message waits', 'messages wait')}: open it to see why`;
  }
  const check = own('check').length, todo = own('todo').length;
  if (check) return `${count(check, 'task')} to check`;
  return state === 'stopped' && todo ? `${count(todo, 'task waits', 'tasks wait')} for its start` : '';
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

// ---- Tasks

const providerNames: Record<Provider, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI' };

/** Why agents of this CLI get no tasks and no messages; undefined for Claude Code. */
export function noTasksReason(provider: Provider): string | undefined {
  return provider === 'claude' ? undefined
    : `${providerNames[provider]} does not tell when it is idle or asks something, so a task could answer a question by accident. Type in its terminal instead.`;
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
      column.id === 'todo' ? a.createdAt - b.createdAt : column.id === 'needs' ? a.changedAt - b.changedAt : b.changedAt - a.changedAt)
  }));
}

/** The task a message to the agent replies on: the one in Doing, Needs you or To check that changed last. */
export function messageTarget(agent: PublicAgent, tasks: readonly AgentTask[]): AgentTask | undefined {
  return tasks.filter(task => task.agent === agent.id && (task.column === 'doing' || task.column === 'needs' || task.column === 'check'))
    .sort((a, b) => b.changedAt - a.changedAt || b.createdAt - a.createdAt)[0];
}

/** At most `limits.title` characters, not cut inside a pair that is one character on the screen. */
function shortTitle(line: string): string {
  return line.length <= limits.title ? line : `${line.slice(0, limits.title - 1).replace(/[\ud800-\udbff]$/, '')}…`;
}

/** The request a message to the agent becomes: a reply on its task, or a new task whose title is the first line. */
export function messageRequest(agent: PublicAgent, tasks: readonly AgentTask[], input: string): { path: string; body: Record<string, unknown> } {
  const text = input.trim(), target = messageTarget(agent, tasks);
  if (target) return { path: '/api/tasks/reply', body: { task: target.id, text } };
  return { path: '/api/tasks/add', body: { project: agent.project, title: shortTitle(oneLine(text.split('\n', 1)[0])), text, agent: agent.id } };
}

/** Why a text cannot be sent as a message or a task. */
export function textProblem(text: string): string | undefined {
  const length = text.trim().length;
  if (!length) return 'Write what the agent should do.';
  return length > limits.text ? `A message has at most ${limits.text.toLocaleString('en')} characters; this one has ${length.toLocaleString('en')}.` : undefined;
}

/** What became of a message, in words; `trouble` when the person has to look. `blocks`: the next tasks of the agent wait for that (`holdsBack`). */
export function messageWords(state: MessageState, agent: string, { hold, blocks }: { hold?: Hold; blocks?: boolean } = {}): { label: string; hint?: string; trouble: boolean } {
  const held = blocks ? ` The next tasks of ${agent} wait until you reply or close this one.` : '';
  switch (state) {
    case 'waiting': return { label: 'Waiting', hint: hold ? `It is held back: open ${agent} to see why.` : `It goes out when ${agent} is idle.`, trouble: false };
    case 'sent': return { label: 'Sent, not confirmed yet', trouble: false };
    case 'delivered': return { label: 'Delivered', trouble: false };
    case 'notDelivered': return { label: 'Not delivered', hint: `${agent} did not confirm it within 10 s. It is not sent again by itself: look in the terminal first.${held}`, trouble: true };
    case 'withheld': return { label: 'Not sent', hint: `The state of ${agent} changed just before Enter, so the text may stand in the input field of its terminal. Look there before you send it again.${held}`, trouble: true };
  }
}

/** What happens to a message that is written now; empty when it goes out at once. */
export function sendHint(agent: PublicAgent): string {
  switch (agentState(agent)) {
    case 'needs': return `${agent.name} asks something. Answer it in the terminal; a message goes out after that.`;
    case 'limit': return `The usage limit of its account is reached. A message goes out when ${agent.name} is idle again.`;
    case 'working': return `${agent.name} works. A message goes out when it is done with this turn.`;
    case 'stopped': return `${agent.name} is stopped. A message goes out when it was started and is idle.`;
    case 'unknown': return `${agent.name} did not say what it does. A message goes out when it reports that it is idle.`;
    case 'idle': return '';
  }
}

/** Why messages wait although the agent is idle. */
export function holdText(hold: Hold, agent: string): string {
  return hold === 'typed'
    ? `Someone typed in the terminal of ${agent}, and that text would be sent together with a message. Send it or clear it there, or press Send now when the input field is empty.`
    : `A text that was not sent may still stand in the input field of ${agent}. Clear it in the terminal, then press Send now.`;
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
