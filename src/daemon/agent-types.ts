/**
 * What the parts of the agents share: the shapes the API answers with and what each part offers to the others. Every part gets the others
 * as these interfaces, so it can be tested with stand-ins; main.ts puts the real ones together. The page takes the types from here.
 */
import type { AccountUsage } from '../account-usage';

/** A refusal with the HTTP status the API answers with; its message is shown to the person or to the agent that asked. */
export class AgentsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export const limits = { agents: 100, tasksPerProject: 1_000, openLeaderTasks: 20, name: 80, title: 200, text: 8_000, lastMessage: 8_000, promptStart: 200, model: 100, changedFiles: 1_000, changesText: 200_000, commands: 20, command: 1_000, runOutput: 200_000 } as const;

/**
 * A name for `--model`, as the CLI gets it: nothing that begins like an option, and no space or quote, which a shell of Windows could read in
 * its own way.
 */
export const modelName = /^[A-Za-z0-9][!#-&(-_a-~]*$/;

// ---- Agents

export type AgentState = 'working' | 'needs' | 'idle' | 'limit' | 'stopped' | 'unknown';

export interface AgentWorktree {
  /** The top folder of the repository the worktree belongs to. */
  repo: string;
  path: string;
  /** `xdev/agent/<name>`. */
  branch: string;
  /** The commit the branch began at. */
  base: string;
}

/** An agent as `state/agents.json` keeps it: no tokens. */
export interface Agent {
  id: string;
  name: string;
  /** The id of the account, `claude:<uuid>`. */
  account: string;
  /** The path of the project, as projects.json has it. */
  project: string;
  /** Where it works: the folder in the worktree that matches the project's, or the project's own. */
  folder: string;
  worktree?: AgentWorktree;
  leader: boolean;
  bypass: boolean;
  /** What Claude Code gets as `--model` at each start; without it the CLI goes by its own settings. */
  model?: string;
  /** The CLI's session, which a start goes on with. */
  sessionId?: string;
  /** The terminal it runs in, while it does. */
  terminal?: string;
  createdAt: number;
}

export interface AgentStatus {
  state: AgentState;
  since: number;
  /** One line on what it does or asks, such as `Allow "npm install"?`. Text of the agent: shown as text only. */
  detail?: string;
  /** The last output of its terminal: all that is known of a Codex or Gemini agent, whose state is `unknown` while it runs. */
  outputAt?: number;
  /** With `limit`: when the account's quota resets, where that is known. */
  resetsAt?: number;
}

/**
 * Why messages for an agent wait although it is idle: a person typed in its terminal, text of the daemon may stand in its input field, or its
 * work is being checked.
 */
export type Hold = 'typed' | 'left' | 'checks';

export interface PublicAgent extends Omit<Agent, 'sessionId'> {
  status: AgentStatus;
  provider: 'claude' | 'codex' | 'gemini';
  /** Undefined when the account was removed; the agent can then not be started. */
  accountName?: string;
  quota?: AccountUsage;
  hold?: Hold;
  /** The tools moved to another port since this agent was started, or could not be started then: it reaches them again after a stop and a start. */
  toolsLost?: true;
  /** The commands that prepare its worktree, as they ran the last time. While they do, the agent is `stopped`. */
  setup?: AgentSetup;
  /** The checks of its work, as they ran the last time. What they say of its last commit is in its changes. */
  checks?: CommandRun;
  /** The model the last turn ended with, as the CLI names it: another one than `model` when a person chose one in the terminal. */
  modelUsed?: string;
  /** Its account is known not to be signed in, so it waits for a sign-in in its terminal. Absent when it is signed in and when that is not known. */
  signedOut?: true;
}

/** The last set-up of an agent. `due`: the agent does not start without one that passed, unless a person says so. */
export interface AgentSetup extends CommandRun { due?: true }

export type AgentsEvent = { type: 'agent.changed'; agent: PublicAgent } | { type: 'agent.removed'; agent: string };

/** agents.ts. The bodies are those of the API: anything can be in them. */
export interface AgentsApi {
  list(): Promise<{ agents: PublicAgent[] }>;
  /** `{name, account, project, worktree?: boolean, leader?: boolean, bypass?: boolean, model?: string}`; `worktree` is true unless it says false. It is not started.
   * `note`: one sentence for the person, such as why the files of `.worktreeinclude` were not copied. */
  add(body: Record<string, unknown>): Promise<{ agent: PublicAgent; note?: string }>;
  /**
   * `{agent, anyway?: boolean}`. Where a set-up is due it runs first: the answer comes when it began, and the agent starts by itself when it
   * passed. `anyway`: without it.
   */
  start(body: Record<string, unknown>): Promise<{ agent: PublicAgent }>;
  /** `{agent}`: runs the set-up of a stopped agent, also one that passed before. The agent is not started. */
  setUp(body: Record<string, unknown>): Promise<{ agent: PublicAgent }>;
  /** `{agent, kind}`: the last run of that kind with what its commands wrote. */
  output(body: Record<string, unknown>): Promise<{ run?: CommandRun; output: RunOutput[] }>;
  stop(body: Record<string, unknown>): Promise<{ agent: PublicAgent }>;
  /** `{agent, name?, leader?, model?: string | null}`: a model is used from the next start on. */
  change(body: Record<string, unknown>): Promise<{ agent: PublicAgent }>;
  /** Closes the terminal. `kept`: the worktree that stays because of changes or commits of its own. */
  remove(body: Record<string, unknown>): Promise<{ removed: true; kept?: { path: string; branch: string } }>;
  find(id: string): Agent | undefined;
  /** The agents of a project, or all. */
  all(project?: string): Agent[];
  status(id: string): AgentStatus;
}

// ---- What an agent is doing

/** One line of `<data>/state/agent-events/<agent>.jsonl`, which media/agent-event.cjs writes from the input of a hook. */
export interface AgentEvent {
  at: number;
  /** The name of the hook: `UserPromptSubmit`, `Stop` and so on. */
  event: string;
  /** The type of a `Notification`, the source of a `SessionStart`, the reason of a `SessionEnd`, the error of a `StopFailure`. */
  type?: string;
  tool?: string;
  /** What a `PermissionRequest` is about, one line of at most 200 characters. */
  detail?: string;
  session?: string;
  /** The first 200 characters of the prompt, and `promptHash` of the whole. */
  prompt?: string;
  hash?: string;
  /** The last message of a `Stop`, up to 8,000 characters. */
  last?: string;
  /** The model of the turn that ended. */
  model?: string;
}

/** What the events of an agent add up to. */
export interface Observed {
  state: AgentState;
  since: number;
  detail?: string;
  session?: string;
  /** The agent's last message, from the last `Stop`. */
  last?: string;
  /** How the last turn ended; undefined while one runs, and when none was seen to end. */
  ended?: 'answer' | 'error' | 'interrupt';
  /** The time of the last prompt that the CLI did not write itself. */
  promptAt?: number;
  /** The model of the last turn that ended. */
  model?: string;
}

/** agent-events.ts: the files of the hooks. */
export interface AgentEvents {
  /** The file the hook of this agent appends to. */
  file(agent: string): string;
  /** Reads what is in the file (events written while the daemon was stopped too) and follows it from then on. */
  follow(agent: string): void;
  /** Its terminal opened now: the state is `unknown` when no event comes within 15 s. */
  started(agent: string): void;
  /** Its terminal is gone: `stopped`. */
  ended(agent: string): void;
  /** Stops following and deletes the file. */
  forget(agent: string): void;
  observed(agent: string): Observed;
  /** Reads the file now instead of at the next look, so a caller that is about to press Enter sees what was written up to this moment. */
  refresh(agent: string): Observed;
  /** Each event once, in the order of the file, with what they add up to. Not called for the ones `follow` found, only for later ones. */
  onEvent: ((agent: string, event: AgentEvent, observed: Observed) => void) | undefined;
  /** The state changed, by an event or by time. */
  onState: ((agent: string, observed: Observed) => void) | undefined;
  dispose(): void;
}

// ---- Worktrees

/** worktrees.ts */
export interface Worktrees {
  /** A worktree of the repository `project` is in, with `folder` in it that matches the project's; undefined when it is in none. */
  create(input: { agent: string; name: string; project: string }): Promise<{ worktree: AgentWorktree; folder: string; note?: string } | undefined>;
  /** Removes it with its branch, when it has no change and no commit of its own; otherwise all of it stays and `kept` is true. */
  remove(worktree: AgentWorktree): Promise<{ kept: boolean }>;
}

// ---- Commands of a project

/** The commands of a project, each as the person typed it. */
export interface CommandLists { setup: string[]; checks: string[] }

export type RunKind = keyof CommandLists;

/** A command of a run. `skipped`: one before it failed or was stopped. */
export interface RunCommand {
  text: string;
  state: 'waiting' | 'running' | 'passed' | 'failed' | 'stopped' | 'skipped';
  /** When it began. */
  at?: number;
  /** How long it took. */
  ms?: number;
  /** Absent when it did not end by itself. */
  code?: number;
  /** Why it failed without a code: it took too long, a signal ended it, or it could not be started. */
  why?: 'late' | 'signal' | 'start';
}

/** The commands of one list, as they ran for an agent. */
export interface CommandRun {
  kind: RunKind;
  /** `waiting`: other runs go first. `stopped`: a person or the end of the daemon ended it, or its turn was refused (`why`). */
  state: 'waiting' | 'running' | 'passed' | 'failed' | 'stopped';
  /** When it was asked for, then when it began. */
  at: number;
  commands: RunCommand[];
  why?: string;
  /** Of checks: the commit that was in the folder. */
  tip?: string;
  /** Of checks: why the result says nothing about that commit. */
  spoiled?: string;
}

/** What a command wrote. Text of the programs: shown as text only. `cut`: the beginning is gone. */
export interface RunOutput { command: string; text: string; cut?: true }

// ---- Changes

/** A file that is not as it was where the branch of the agent left the branch of the project. Its paths begin at the top of the repository. */
export interface ChangedFile {
  path: string;
  kind: 'added' | 'changed' | 'deleted' | 'renamed';
  /** The path before it was renamed. */
  from?: string;
  /** Lines; absent for a binary file. */
  added?: number;
  removed?: number;
  binary?: true;
}

/** Why there is no merge now, with the sentence for the person. `commit`: the agent can be asked to commit. */
export interface NoMerge { why: 'works' | 'commit' | 'nothing' | 'project'; text: string }

/** The checks of the project for the last commit of an agent. */
export interface AgentChecks {
  /** The commands that are set now; empty when there are none. */
  commands: string[];
  /** Why they could not be read. */
  problem?: string;
  /** The last time they ran. */
  run?: CommandRun;
  /** Why what `run` says is not about the last commit. */
  old?: string;
  /** All of them passed for the last commit. */
  passed?: true;
  /** Why they cannot run now. */
  noRun?: string;
}

export interface AgentChanges {
  /** The branch in the worktree, or undefined when it is on none. */
  branch?: string;
  /** The branch in the project's folder, which a merge goes into. */
  into?: string;
  /** The last commit of the agent: a merge names it, so what is merged is what was looked at. */
  tip: string;
  /** At most `limits.changedFiles`; `files` of `total` counts all. */
  files: ChangedFile[];
  total: { files: number; added: number; removed: number };
  /** There is work that is not committed. */
  uncommitted?: true;
  /** Absent when it can be merged now. */
  noMerge?: NoMerge;
  /** How many commits of `into` the branch does not have; absent for none. The checks did not see them. */
  behind?: number;
  checks: AgentChecks;
}

/** The text of the changes of one file, as `git diff` writes it from its first `@@` on. Text of the agent: shown as text only. */
export interface FileChanges { path: string; text: string; /** Cut at `limits.changesText`. */ cut?: true; binary?: true }

export type MergeAnswer = { merged: { commit: string; into: string } } | { conflict: { files: string[]; branch: string; into: string } };

/** agent-changes.ts: only for an agent with a worktree. */
export interface ChangesApi {
  /** `{agent}`. Changes nothing in the worktree, its index or the project. */
  changes(body: Record<string, unknown>): Promise<{ changes: AgentChanges }>;
  /** `{agent, path, from?}` of a `ChangedFile`. */
  file(body: Record<string, unknown>): Promise<{ file: FileChanges }>;
  /**
   * `{agent, tip, into?, behind?: number, anyway?: boolean}`: `git merge --no-ff` in the project's folder; not when that is on another branch than
   * `into`. With a conflict the folder is as it was before. `behind`, as in the changes: when the checks passed, the merge is refused if the
   * project has another number of newer commits by now. `anyway`: also when checks are set and did not pass for `tip`.
   */
  merge(body: Record<string, unknown>): Promise<MergeAnswer>;
  /** `{agent}`: runs the checks of the project in the worktree. The answer comes when they began, or wait for their turn. */
  check(body: Record<string, unknown>): Promise<{ checking: true }>;
  stopChecks(body: Record<string, unknown>): Promise<{ stopped: true }>;
}

// ---- Tasks

export type TaskColumn = 'todo' | 'doing' | 'needs' | 'check' | 'done';

export type TaskMaker = { kind: 'person' } | { kind: 'agent'; id: string; name: string };

/**
 * `waiting`: not sent yet. `sent`: typed, no `UserPromptSubmit` with it yet. `delivered`: it came. `notDelivered`: it did not within 10 s.
 * `withheld`: the state changed between the paste and the Enter, so the text may stand in the input field.
 */
export type MessageState = 'waiting' | 'sent' | 'delivered' | 'notDelivered' | 'withheld';

export interface TaskMessage { id: string; text: string; at: number; state: MessageState }

/** A task, as `state/tasks.json` keeps it and the API answers with it. */
export interface AgentTask {
  id: string;
  project: string;
  title: string;
  text: string;
  agent?: string;
  by: TaskMaker;
  column: TaskColumn;
  /** `last`: the last message of a turn that ended without a report. */
  report?: { kind: 'done' | 'blocked' | 'last'; text: string; at: number };
  /** The first one is the task itself, made when its turn comes. */
  messages: TaskMessage[];
  createdAt: number;
  changedAt: number;
  /** Closed without being done. */
  dropped?: true;
}

export type TasksEvent = { type: 'task.changed'; task: AgentTask } | { type: 'task.removed'; task: string };

/** agent-tasks.ts. `by` is who asks: the person on the page, or an agent through the tools. The bodies can hold anything. */
export interface TasksApi {
  list(): { tasks: AgentTask[] };
  /** `{project, title, text, agent?}` */
  add(body: Record<string, unknown>, by: TaskMaker): { task: AgentTask };
  /** `{task, agent: string | null}`: only for a task in To do. */
  assign(body: Record<string, unknown>): { task: AgentTask };
  /** `{task, text}`: a message to the same agent; the card goes back to Doing. */
  reply(body: Record<string, unknown>, by: TaskMaker): { task: AgentTask };
  /** `{task, dropped?: boolean}` */
  close(body: Record<string, unknown>, by: TaskMaker): { task: AgentTask };
  /** `{kind: 'done' | 'blocked', text}` on the current task of `agent`. */
  report(body: Record<string, unknown>, agent: string): { task: AgentTask };
  /** The task in Doing or Needs you of an agent. */
  current(agent: string): AgentTask | undefined;
  /** An agent was removed: its open tasks go to To do without an agent. */
  agentRemoved(agent: string): void;
}

// ---- Sending

/** agent-send.ts: types messages into the terminals of agents, by the rules of part 4 of the spec. */
export interface MessageSender {
  /** Puts it behind the ones that wait for this agent. `onMessage` tells what becomes of it. */
  send(agent: string, message: { id: string; text: string }): void;
  /** Takes back a message that still waits; false when it was sent already. */
  drop(agent: string, message: string): boolean;
  /** The person says the input field is theirs to give: ends a hold. The agent must still be idle for a message to go out. */
  sendNow(agent: string): void;
  hold(agent: string): Hold | undefined;
  /** Sends nothing to this agent until `resume`, by `sendNow` neither. False, and no pause, while a message is on its way. */
  pause(agent: string): boolean;
  resume(agent: string): void;
  /** Whether nothing was heard of the agent since an Enter that is more than 10 s ago: its state is not known then, whatever the events say. */
  silent(agent: string): boolean;
  /** `silent` of this agent is another now. */
  onSilent: ((agent: string) => void) | undefined;
  onMessage: ((agent: string, message: string, state: MessageState) => void) | undefined;
  onHold: ((agent: string, hold: Hold | undefined) => void) | undefined;
  /** What the sender is told: an event of the hooks, a change of the state, and that a person typed in the terminal of the agent. */
  event(agent: string, event: AgentEvent, observed: Observed): void;
  state(agent: string, state: AgentState): void;
  typed(agent: string): void;
  forget(agent: string): void;
  dispose(): void;
}

// ---- Tools

/** agent-tools.ts: the tools of the leader and of the agents, on a loopback port of their own. */
export interface AgentTools {
  start(): Promise<void>;
  /** The file for `--mcp-config` of an agent that starts now, mode 0600, with a new token that only this agent has. */
  configFor(agent: string): string;
  /** Whether the running agent was given another address than the one the tools have now, or none. */
  lost(agent: string): boolean;
  /** The agent stopped or was removed: its token is no longer good and its file is gone. */
  revoke(agent: string): void;
  dispose(): Promise<void>;
}
