/**
 * The agents: a name, an account, a project, a folder and the session of its CLI, kept in `<data>/state/agents.json`. An agent runs as a
 * terminal of the daemon, opened through `DaemonAccounts.launch` as the Accounts page does it. What a Claude agent does is known from the
 * events of its hooks (`AgentEvents`); of a Codex or Gemini agent only the time of its last output is.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { readClaudeQuota, type AccountUsage } from '../account-usage';
import { variables } from '../names';
import type { Capture } from '../quota-slots';
import { terminalProfileId, terminalProviders, validTerminalProfileName, type TerminalProfile, type TerminalProvider } from '../terminal-profiles';
import { hasClaudeConversation, sessionArguments } from '../terminal-restore';
import { isTrusted, type DaemonAccounts } from './accounts';
import {
  AgentsError, limits, modelName, type Agent, type AgentEvent, type AgentEvents, type AgentsApi, type AgentsEvent, type AgentStatus, type AgentTools,
  type CommandRun, type MessageSender, type Observed, type PublicAgent, type RunOutput, type Worktrees
} from './agent-types';
import type { CommandRuns } from './command-runs';
import { writePrivateFile } from './private-file';
import type { DaemonProjects } from './projects';
import { processAlive } from './pty-client';
import type { TerminalExit } from './pty-protocol';
import type { SignIns } from './sign-ins';
import type { DaemonTerminals, TerminalsEvent } from './terminals';

export const agentsFile = join('state', 'agents.json');

/** What a Claude agent is started with beside its session: the settings file with the hooks, and with the status line when `capture` is there. */
export interface LaunchFiles {
  settingsFile?: string;
  env?: Readonly<Record<string, string | null>>;
  args?: readonly string[];
}

export interface DaemonAgentsOptions {
  dataFolder: string;
  accounts: Pick<DaemonAccounts, 'find' | 'launch' | 'look'>;
  projects: Pick<DaemonProjects, 'known' | 'commandsOf'>;
  /** Without it (a daemon with no pty host) agents are kept but none starts. */
  terminals?: Pick<DaemonTerminals, 'list' | 'close' | 'envOf'>;
  worktrees: Worktrees;
  /** What prepares a new worktree. */
  runs: Pick<CommandRuns, 'run' | 'last' | 'active' | 'stop' | 'forget' | 'output'>;
  events: AgentEvents;
  tools?: Pick<AgentTools, 'configFor' | 'lost' | 'revoke'>;
  sender?: Pick<MessageSender, 'hold' | 'silent' | 'forget'>;
  /** Whether the CLI of an account says that it is signed in. */
  signIns?: Pick<SignIns, 'look' | 'signedOut'>;
  launchFiles?: (agent: Agent, capture: Capture | undefined) => LaunchFiles | Promise<LaunchFiles>;
  log(line: string): void;
  now?: () => number;
  /** The page hears of mere output, and of events that change no state, once in this time (default 250 ms). */
  quietMs?: number;
  /** How long a start or a remove waits for the program of a terminal that was closed (default 5 s). */
  endMs?: number;
  alive?: (pid: number) => boolean;
}

/** An agent with what only this file needs of it. */
interface Kept extends Agent {
  /** When its terminal was last opened. A state or a session of the events that is older belongs to an earlier run. */
  startedAt?: number;
  endedAt?: number;
  /** The session a prompt was seen in: when its conversation is not found, it is lost, and not one that never began. */
  prompted?: string;
  /** Its worktree was not prepared yet, or not to the end: the commands of the project run before it starts. */
  setupDue?: true;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const accountId = /^(claude|codex|gemini):[a-f0-9-]{36}$/;
const goodModel = (value: unknown): value is string => typeof value === 'string' && value.length <= limits.model && modelName.test(value);
const flags = ['worktree', 'leader', 'bypass'] as const;

const providerOf = (agent: Agent) => agent.account.slice(0, agent.account.indexOf(':')) as TerminalProvider;
const isClaude = (agent: Agent) => providerOf(agent) === 'claude';

function keptAgent(value: unknown): Kept | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { id, name, account, project, folder, worktree, leader, bypass, model, sessionId, terminal, createdAt, startedAt, endedAt, prompted, setupDue } = value as Record<string, unknown>;
  const text = (item: unknown) => typeof item === 'string' && item !== '';
  const optional = (item: unknown, type: string) => item === undefined || typeof item === type;
  const tree = worktree as Record<string, unknown> | null | undefined;
  const good = typeof id === 'string' && uuid.test(id) && validTerminalProfileName(name) && typeof account === 'string' && accountId.test(account)
    && [project, folder].every(path => typeof path === 'string' && isAbsolute(path)) && typeof leader === 'boolean' && typeof bypass === 'boolean'
    && (tree === undefined || (!!tree && typeof tree === 'object' && [tree.repo, tree.path, tree.branch, tree.base].every(text)))
    && (sessionId === undefined || (typeof sessionId === 'string' && uuid.test(sessionId))) && optional(terminal, 'string') && optional(prompted, 'string')
    && (model === undefined || goodModel(model)) && typeof createdAt === 'number' && optional(startedAt, 'number') && optional(endedAt, 'number') && (setupDue === undefined || setupDue === true);
  return good ? value as Kept : undefined;
}

/** The agents of the file. `bad`: there is something in it that cannot be read, so writing the file would lose it. */
function readAgents(file: string): { agents: Map<string, Kept>; bad: boolean } {
  const agents = new Map<string, Kept>();
  let list: unknown;
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown; agents?: unknown } | null;
    list = value?.version === 1 ? value.agents : undefined;
  } catch (error) {
    return { agents, bad: (error as NodeJS.ErrnoException).code !== 'ENOENT' };
  }
  if (!Array.isArray(list)) return { agents, bad: true };
  for (const item of list) {
    const agent = keptAgent(item);
    if (agent) agents.set(agent.id, agent);
  }
  return { agents, bad: agents.size !== list.length };
}

/** When the quota that ran out is there again: the last reset of the windows that are used up. */
function resetOf(quota: AccountUsage | undefined): number | undefined {
  const resets = quota?.windows.filter(window => window.used >= 100).map(window => window.resetsAt) ?? [];
  return resets.length && resets.every(reset => reset !== undefined) ? Math.max(...resets as number[]) : undefined;
}

export class DaemonAgents implements AgentsApi {
  /** What the page hears; the daemon sets it. */
  onChange: ((event: AgentsEvent) => void) | undefined;

  private readonly file: string;
  private readonly now: () => number;
  private agents: Map<string, Kept>;
  private bad: boolean;
  private disposed = false;
  /** Whether the terminals in the file were compared with those that run. */
  private settled = false;
  /** The agents that are being made: their names are taken while the worktree is. */
  private readonly adding = new Map<string, { id: string; name: string; project: string }>();
  private readonly turns = new Map<string, Promise<void>>();
  private readonly starting = new Map<string, Promise<void>>();
  /** The set-ups that wait or run: whether the agent starts when its one passed, and the end of what is done then. */
  private readonly preparing = new Map<string, { start: boolean; over?: Promise<void> }>();
  /** The agents whose terminal is being opened, and what was heard of terminals before the answer with their id was here. */
  private readonly opening = new Set<string>();
  private readonly early = new Map<string, { exit?: TerminalExit; outputAt?: number }>();
  /** The accounts that are being removed. */
  private readonly going = new Set<string>();
  private readonly followed = new Set<string>();
  /** When a terminal was opened by this daemon: until the first event of the run, `AgentEvents` still calls the agent stopped. */
  private readonly openedAt = new Map<string, number>();
  private readonly pids = new Map<string, number>();
  private readonly outputs = new Map<string, number>();
  /** One line on the last start or end, where the events have none. */
  private readonly notes = new Map<string, string>();
  /** The last quota that was read, by account. */
  private readonly quotas = new Map<string, AccountUsage>();
  private readonly telling = new Map<string, { again: boolean }>();
  private readonly quiet = new Map<string, { again: boolean; timer: NodeJS.Timeout }>();

  constructor(private readonly options: DaemonAgentsOptions) {
    this.file = join(options.dataFolder, agentsFile);
    this.now = options.now ?? Date.now;
    ({ agents: this.agents, bad: this.bad } = readAgents(this.file));
    if (this.bad) options.log(`agents: ${agentsFile} cannot be read in full; no agent is changed until it is repaired`);
  }

  // ---- The API

  async list(): Promise<{ agents: PublicAgent[] }> {
    const agents = [...this.agents.values()];
    const accounts = new Map(await Promise.all([...new Set(agents.map(agent => agent.account))].map(async id => [id, await this.account(id)] as const)));
    return { agents: agents.map(agent => this.shown(agent, accounts.get(agent.account))) };
  }

  add(body: Record<string, unknown>): Promise<{ agent: PublicAgent; note?: string }> {
    return this.answer(async () => {
      const { accounts, projects, worktrees, dataFolder } = this.options;
      const name = checkedName(body.name);
      for (const flag of flags) if (body[flag] !== undefined && typeof body[flag] !== 'boolean') throw new AgentsError(400, `${flag} must be true or false.`);
      const leader = body.leader === true, bypass = body.bypass === true;
      const project = projects.known(body.project);
      const profile = await accounts.find(body.account);
      if (leader) checkLeader(profile.provider);
      const model = body.model === undefined ? undefined : checkedModel(body.model, profile.provider);
      if (bypass && !isTrusted(dataFolder, project)) throw new AgentsError(403, 'Trust this project before an agent in it gets the bypass mode.');
      // Git runs programs that the repository names (filters) while it writes the files of a worktree.
      if (body.worktree !== false && !isTrusted(dataFolder, project)) throw new AgentsError(403, 'Trust this project before an agent in it gets a worktree.');
      if (await accounts.look(project) !== 'folder') throw new AgentsError(409, `The folder of this project is not there: ${project}`);
      await this.writable();
      // From here to `adding` nothing waits, so two adds cannot take one name or the last place.
      this.checkFree(name, project);
      if (this.agents.size + this.adding.size >= limits.agents) throw new AgentsError(409, `At most ${limits.agents} agents.`);
      const id = randomUUID();
      this.adding.set(id, { id, name, project });
      let made: Awaited<ReturnType<Worktrees['create']>>;
      let agent: Kept;
      try {
        if (body.worktree !== false) made = await worktrees.create({ agent: id, name, project });
        agent = {
          id, name, account: terminalProfileId(profile), project, folder: made?.folder ?? project, ...(made ? { worktree: made.worktree } : {}),
          leader, bypass, ...(model === undefined ? {} : { model }), ...(made ? { setupDue: true as const } : {}), createdAt: this.now()
        };
        this.agents.set(id, agent);
        this.save();
      } catch (error) {
        this.agents.delete(id);
        if (made) await worktrees.remove(made.worktree).catch((problem: unknown) => this.options.log(`agents: a worktree without an agent stays at ${made!.worktree.path}: ${messageOf(problem)}`));
        throw error;
      } finally {
        this.adding.delete(id);
      }
      this.changed(id);
      return { ...await this.view(agent), ...(made?.note ? { note: made.note } : {}) };
    });
  }

  start(body: Record<string, unknown>): Promise<{ agent: PublicAgent }> {
    return this.answer(async () => {
      const agent = this.need(body.agent), { id } = agent;
      if (body.anyway !== undefined && typeof body.anyway !== 'boolean') throw new AgentsError(400, 'anyway must be true or false.');
      if (this.going.has(agent.account)) throw new AgentsError(409, 'The account of this agent is being removed.');
      // Two starts at the same time are one.
      await (this.starting.get(id) ?? this.launch(id, () => this.begin(id, body.anyway === true)));
      return this.view(agent);
    });
  }

  setUp(body: Record<string, unknown>): Promise<{ agent: PublicAgent }> {
    return this.answer(async () => {
      const { id } = this.need(body.agent);
      return this.inTurn(id, async () => {
        if (this.preparing.has(id)) throw new AgentsError(409, 'The set-up of this agent runs already.');
        const agent = await this.ready(id, 'one of its agents is set up');
        if (!agent.worktree) throw new AgentsError(409, `${agent.name} works in the folder of the project, which is yours to set up.`);
        const commands = this.options.projects.commandsOf(agent.project).setup;
        if (!commands.length) throw new AgentsError(409, 'No set-up commands are set for this project.');
        this.prepare(agent, commands, false);
        return this.view(agent);
      });
    });
  }

  output(body: Record<string, unknown>): Promise<{ run?: CommandRun; output: RunOutput[] }> {
    return this.answer(async () => {
      const { id } = this.need(body.agent), { kind } = body;
      if (kind !== 'setup' && kind !== 'checks') throw new AgentsError(400, 'kind must be setup or checks.');
      const run = this.options.runs.last(id, kind);
      return { ...(run ? { run } : {}), output: this.options.runs.output(id, kind) };
    });
  }

  /** Ends the set-up or closes the terminal; an agent that does not run stays as it is. */
  stop(body: Record<string, unknown>): Promise<{ agent: PublicAgent }> {
    return this.answer(async () => {
      const { id } = this.need(body.agent);
      return this.inTurn(id, async () => {
        await this.endPreparing(id);
        const agent = await this.close(id);
        return this.view(agent);
      });
    });
  }

  change(body: Record<string, unknown>): Promise<{ agent: PublicAgent }> {
    return this.answer(async () => {
      this.need(body.agent);
      if (body.name === undefined && body.leader === undefined && body.model === undefined) throw new AgentsError(400, 'name, leader or model is required.');
      if (body.leader !== undefined && typeof body.leader !== 'boolean') throw new AgentsError(400, 'leader must be true or false.');
      await this.writable();
      const agent = this.need(body.agent), before = { name: agent.name, leader: agent.leader, model: agent.model };
      const name = body.name === undefined ? agent.name : checkedName(body.name);
      this.checkFree(name, agent.project, agent.id);
      if (body.leader) checkLeader(providerOf(agent));
      const model = body.model === undefined ? agent.model : body.model === null ? undefined : checkedModel(body.model, providerOf(agent));
      // An undefined one is not in the file, as in an agent that never had one.
      Object.assign(agent, { name, leader: body.leader ?? agent.leader, model });
      try {
        this.save();
      } catch (error) {
        Object.assign(agent, before);
        throw error;
      }
      this.changed(agent.id);
      return this.view(agent);
    });
  }

  remove(body: Record<string, unknown>): Promise<{ removed: true; kept?: { path: string; branch: string } }> {
    return this.answer(async () => {
      const { id } = this.need(body.agent);
      return this.inTurn(id, async () => {
        await this.writable();
        await this.endPreparing(id);
        // The checks run in the worktree too.
        await this.options.runs.stop(id);
        const agent = await this.close(id), { worktree } = agent;
        await this.programEnded(agent);
        // The worktree first: when this fails the agent is still there, and the person can try again.
        const kept = worktree !== undefined && (await this.options.worktrees.remove(worktree)).kept;
        this.agents.delete(id);
        try {
          this.save();
        } catch (error) {
          this.agents.set(id, agent);
          throw error;
        }
        clearTimeout(this.quiet.get(id)?.timer);
        for (const known of [this.quiet, this.followed, this.openedAt, this.pids, this.outputs, this.notes]) known.delete(id);
        this.options.events.forget(id);
        await this.options.runs.forget(id);
        this.options.tools?.revoke(id);
        this.options.sender?.forget(id);
        if (!this.disposed) this.onChange?.({ type: 'agent.removed', agent: id });
        return { removed: true as const, ...(kept ? { kept: { path: worktree.path, branch: worktree.branch } } : {}) };
      });
    });
  }

  find(id: string): Agent | undefined {
    const agent = this.agents.get(id);
    return agent && { ...agent };
  }

  all(project?: string): Agent[] {
    return [...this.agents.values()].filter(agent => project === undefined || agent.project === project).map(agent => ({ ...agent }));
  }

  /** `stopped` for an agent that is not there: nothing is sent to it. */
  status(id: string): AgentStatus {
    const agent = this.agents.get(id), note = this.notes.get(id);
    if (!agent?.terminal) return { state: 'stopped', since: agent?.endedAt ?? agent?.createdAt ?? 0, ...(note ? { detail: note } : {}) };
    const outputAt = this.outputs.get(id), startedAt = agent.startedAt ?? agent.createdAt;
    const seen = isClaude(agent) ? this.options.events.observed(id) : undefined;
    const ofThisRun = seen && seen.since >= startedAt && !(seen.state === 'stopped' && seen.since <= (this.openedAt.get(id) ?? 0));
    const silent = ofThisRun && seen.state !== 'stopped' && this.options.sender?.silent(id);
    const { state, since, detail = note } = silent ? { state: 'unknown' as const, since: seen.since, detail: 'It says nothing since the last message was sent. Look at its terminal.' }
      : ofThisRun ? seen : { state: 'unknown' as const, since: startedAt };
    const resetsAt = state === 'limit' ? resetOf(this.quotas.get(agent.account)) : undefined;
    return { state, since, ...(detail ? { detail } : {}), ...(outputAt ? { outputAt } : {}), ...(resetsAt ? { resetsAt } : {}) };
  }

  // ---- What the daemon tells

  /** The agent that runs in this terminal. */
  inTerminal(terminal: string): string | undefined {
    for (const agent of this.agents.values()) if (agent.terminal === terminal) return agent.id;
    return undefined;
  }

  /** Every event of the terminals. */
  terminalEvent(event: TerminalsEvent): void {
    if (event.type !== 'terminal.closed' && event.type !== 'terminal.activity') return;
    const heard = event.type === 'terminal.closed' ? { exit: event.exit } : { outputAt: this.now() };
    const agent = this.agents.get(this.inTerminal(event.terminal) ?? '');
    if (!agent) {
      if (this.opening.size) this.early.set(event.terminal, { ...this.early.get(event.terminal), ...heard });
    } else if (event.type === 'terminal.closed') {
      this.ended(agent, event.exit);
    } else {
      this.outputs.set(agent.id, this.now());
      // The page shows the last output only where no state is known.
      if (this.status(agent.id).state === 'unknown') this.often(agent.id);
    }
  }

  /**
   * The connection to the terminal host was made: an agent whose terminal still runs goes on, with the events that were written meanwhile;
   * the others have stopped.
   */
  async connected(): Promise<void> {
    const { terminals, events } = this.options;
    if (!terminals) return;
    const before = [...this.agents.values()].filter(agent => !this.opening.has(agent.id)).map(agent => [agent, agent.terminal] as const);
    const { terminals: open } = await terminals.list();
    this.settled = true;
    const pids = new Map(open.map(terminal => [terminal.id, terminal.pid]));
    // The daemon may have ended, or lost the terminal host, after a terminal opened and before that was written down. Its environment names the agent.
    const found = new Map(open.map(terminal => [terminals.envOf(terminal.id)?.[variables.terminalId], terminal.id]));
    for (const [agent, was] of before) {
      const { id } = agent;
      if (this.agents.get(id) !== agent || agent.terminal !== was || this.opening.has(id)) continue;
      const terminal = was !== undefined && pids.has(was) ? was : found.get(id);
      if (terminal === undefined && was === undefined) continue;
      const { sessionId } = agent;
      if (isClaude(agent)) {
        const first = this.follow(id);
        this.takeSession(agent, events.observed(id), first);
      }
      if (terminal === undefined) {
        this.ended(agent);
        continue;
      }
      agent.terminal = terminal;
      this.pids.set(id, pids.get(terminal)!);
      if (terminal !== was || agent.sessionId !== sessionId) this.write();
      this.options.signIns?.look(agent.account);
      this.changed(id);
    }
  }

  /** Every event of the hooks, as `AgentEvents.onEvent` gives it. */
  seen(id: string, event: AgentEvent, observed: Observed): void {
    const agent = this.agents.get(id);
    if (!agent?.terminal) return;
    const { sessionId, prompted } = agent;
    this.takeSession(agent, observed);
    if (event.event === 'UserPromptSubmit') {
      agent.prompted = agent.sessionId;
      this.notes.delete(id);
    }
    if (agent.sessionId !== sessionId || agent.prompted !== prompted) this.write();
    this.often(id);
  }

  /** Tells the page of an agent of which something changed that another part knows: its state, its hold, its tools. */
  changed(id: string): void {
    if (this.disposed || !this.agents.has(id)) return;
    const telling = this.telling.get(id);
    if (telling) telling.again = true;
    else void this.tell(id);
  }

  /** The name or the quota of an account changed. */
  accountChanged(account: string): void {
    for (const agent of this.agents.values()) if (agent.account === account) this.changed(agent.id);
  }

  /** Runs the removal of an account, which closes its terminals: no agent of it starts before the account is gone. */
  async whileAccountGoes<T>(account: unknown, remove: () => Promise<T>): Promise<T> {
    if (typeof account !== 'string') return remove();
    this.going.add(account);
    try {
      await Promise.allSettled([...this.agents.values()].filter(agent => agent.account === account).map(agent => this.starting.get(agent.id)));
      return await remove();
    } finally {
      this.going.delete(account);
      this.accountChanged(account);
    }
  }

  /** The daemon stops; the agents go on in the terminal host. */
  dispose(): void {
    this.disposed = true;
    for (const { timer } of this.quiet.values()) clearTimeout(timer);
    this.quiet.clear();
  }

  // ---- A run

  /** One start of an agent at a time, in its turn. */
  private launch(id: string, work: () => Promise<void>): Promise<void> {
    const starting = this.inTurn(id, work).finally(() => this.starting.delete(id));
    this.starting.set(id, starting);
    return starting;
  }

  /** The start that a person asked for: the set-up first, where one is due. */
  private async begin(id: string, anyway: boolean): Promise<void> {
    const preparing = this.preparing.get(id);
    if (preparing) {
      preparing.start = true;
      return;
    }
    if (this.need(id).setupDue && !anyway) {
      const agent = await this.ready(id), commands = this.options.projects.commandsOf(agent.project).setup;
      if (commands.length) {
        // Or the set-up would run for an agent that cannot start.
        await this.profile(agent);
        this.prepare(agent, commands, true);
        return;
      }
    }
    await this.run(id);
  }

  /** Begins the set-up of an agent that is `ready`. It goes on after the turn, so that a stop can end it. */
  private prepare(agent: Kept, commands: readonly string[], start: boolean): void {
    const { id, name, folder, project } = agent, { runs, dataFolder } = this.options;
    if (runs.active(id)) throw new AgentsError(409, `The checks of ${name} run now. Stop them, or wait until they end.`);
    if (!agent.setupDue) {
      agent.setupDue = true;
      this.save();
    }
    const entry: { start: boolean; over?: Promise<void> } = { start };
    this.preparing.set(id, entry);
    this.notes.delete(id);
    entry.over = runs.run({
      agent: id, kind: 'setup', folder, project, commands,
      begin: () => { if (!isTrusted(dataFolder, project)) throw new AgentsError(403, 'This project is not trusted any more.'); }
    }).then(({ state }) => this.prepared(id, entry, state === 'passed'), (error: unknown) => {
      this.options.log(`agents: the set-up of ${name} did not begin: ${messageOf(error)}`);
      this.prepared(id, entry, false);
    });
  }

  private prepared(id: string, entry: { start: boolean }, passed: boolean): void {
    this.preparing.delete(id);
    const agent = this.agents.get(id);
    if (this.disposed || !agent) return;
    if (passed) {
      delete agent.setupDue;
      this.write();
    }
    this.changed(id);
    if (!passed || !entry.start) return;
    // Nobody waits for the answer of this start, so the page gets the reason from the agent.
    this.launch(id, async () => {
      if (this.going.has(agent.account)) throw new AgentsError(409, 'Its account is being removed.');
      await this.run(id);
    }).catch((error: unknown) => {
      if (!this.agents.has(id) || this.disposed) return;
      this.notes.set(id, `It did not start: ${messageOf(error)}`);
      this.changed(id);
    });
  }

  /** Ends the set-up of an agent, if one waits or runs, and what would come after it. */
  private async endPreparing(id: string): Promise<void> {
    const entry = this.preparing.get(id);
    if (!entry) return;
    entry.start = false;
    await this.options.runs.stop(id, 'setup');
    await entry.over;
  }

  private profile(agent: Kept): Promise<TerminalProfile> {
    return gone(() => this.options.accounts.find(agent.account), `The account of ${agent.name} was removed.`);
  }

  /** The agent, when a program may run in its folder: it does not run, and the project and the folder are there and trusted. */
  private async ready(id: string, before = 'one of its agents is started'): Promise<Kept> {
    await this.writable();
    if (!this.settled) await this.connected();
    const agent = this.need(id), { accounts, projects, dataFolder } = this.options;
    if (agent.terminal) throw new AgentsError(409, `${agent.name} runs already.`);
    await gone(async () => projects.known(agent.project), `The project of ${agent.name} is not in the list any more: ${agent.project}`);
    if (!isTrusted(dataFolder, agent.project)) throw new AgentsError(403, `Trust this project before ${before}.`);
    if (await accounts.look(agent.folder) !== 'folder') throw new AgentsError(409, `The folder of ${agent.name} is not there: ${agent.folder}`);
    await this.programEnded(agent);
    return agent;
  }

  private async run(id: string): Promise<void> {
    const agent = await this.ready(id), profile = await this.profile(agent), { accounts, events, tools, launchFiles } = this.options;

    const session = await this.session(agent, profile), claude = isClaude(agent), cli = terminalProviders[profile.provider].name;
    const before = { sessionId: agent.sessionId, startedAt: agent.startedAt };
    let opened: Awaited<ReturnType<DaemonAccounts['launch']>>['terminal'], without = false;
    if (!this.opening.size) this.early.clear();
    this.opening.add(id);
    try {
      Object.assign(agent, { sessionId: session.id, startedAt: this.now() });
      // Before the terminal opens: when the daemon ends in between, the next one knows which conversation runs in it.
      this.save();
      if (claude) {
        // Each run has a file of its own: a daemon that starts later must not take the last state of an earlier run for one of this.
        events.forget(id);
        this.followed.delete(id);
        this.follow(id);
      }
      ({ terminal: opened } = await accounts.launch(profile, {
        // The folder may be a worktree outside of the project, whose trust was looked at above.
        action: agent.bypass ? 'bypass' : 'open', cwd: agent.folder, trusted: true,
        extras: async capture => {
          const files = claude ? await launchFiles?.({ ...agent }, capture) : undefined;
          let config: string | undefined;
          try {
            if (claude) config = tools?.configFor(id);
          } catch (error) {
            // No port could be taken for them. An agent without tools is better than none.
            if (statusOf(error) !== 503) throw error;
            without = true;
          }
          return {
            name: [agent.name, cli, profile.name].join(' · '), settingsFile: files?.settingsFile, env: files?.env,
            args: [...files?.args ?? [], ...(claude && agent.model ? ['--model', agent.model] : []), ...(config ? ['--mcp-config', config] : [])],
            session: { args: session.args, terminalId: id }
          };
        }
      }));
    } catch (error) {
      Object.assign(agent, before);
      tools?.revoke(id);
      this.write();
      // The answer may be all that was lost: the next look at the terminals finds one that opened.
      this.settled = false;
      throw error;
    } finally {
      this.opening.delete(id);
    }
    const { exit, outputAt } = this.early.get(opened.id) ?? {};
    if (outputAt) this.outputs.set(id, outputAt);
    agent.terminal = opened.id;
    delete agent.endedAt;
    // It passed, there was none, or the person did not want it.
    delete agent.setupDue;
    this.pids.set(id, opened.pid);
    this.notes.delete(id);
    if (without) this.notes.set(id, 'It has no tools, so it cannot report on its tasks: they could not be started with the daemon. The log has the reason.');
    if (session.lost) this.notes.set(id, 'The earlier conversation was not found, so a new one began.');
    if (claude) {
      events.started(id);
      this.openedAt.set(id, this.now());
      this.takeSession(agent, events.observed(id));
    }
    if (exit) {
      this.ended(agent, exit);
      throw new AgentsError(409, `${cli} ended right after the start${exit.code === undefined ? '' : ` with code ${exit.code}`}.`);
    }
    this.write();
    this.options.signIns?.look(agent.account);
    this.changed(id);
  }

  /**
   * What the start goes on with. Claude Code writes the file of a conversation with its first message and resumes nothing without one, so
   * the file decides; otherwise a new session begins, under a new id, so it cannot meet what is left of the old one. `lost` when a prompt
   * was seen in the session: its conversation was deleted. Codex goes on with the last session of its folder, where the folder is its own.
   */
  private async session(agent: Kept, profile: TerminalProfile): Promise<{ args: readonly string[]; id?: string; lost?: boolean }> {
    if (!isClaude(agent)) return { args: await sessionArguments(profile, undefined, agent.startedAt !== undefined, agent.worktree !== undefined) };
    const known = agent.sessionId;
    if (known && await hasClaudeConversation(profile.configDir, known)) return { args: ['--resume', known], id: known };
    const id = randomUUID();
    return { args: ['--session-id', id], id, lost: known !== undefined && agent.prompted === known };
  }

  /**
   * The session of the events, when they are of this run: it changes with `/clear`. An agent that is `stopped` can still have the session
   * of the run before, except when the file was `justRead`. The file is the agent's to write, so the shape is checked.
   */
  private takeSession(agent: Kept, { session, state, since }: Observed, justRead = false): void {
    const known = state !== 'unknown' && (state !== 'stopped' || justRead) && since >= (agent.startedAt ?? agent.createdAt);
    if (known && session && uuid.test(session)) agent.sessionId = session;
  }

  /** True when the file was read now, and not before. */
  private follow(id: string): boolean {
    if (this.followed.has(id)) return false;
    this.followed.add(id);
    this.options.events.follow(id);
    return true;
  }

  /** Closes the terminal of an agent, if it runs in one. */
  private async close(id: string): Promise<Kept> {
    const unsettled = this.settled ? undefined : await this.connected().catch((error: unknown) => ({ error }));
    const agent = this.need(id), { terminal } = agent;
    if (terminal === undefined) return agent;
    if (unsettled) throw unsettled.error;
    try {
      await this.options.terminals?.close(terminal);
    } catch (error) {
      if (statusOf(error) !== 404) throw error;
    }
    // Its event has usually come by now.
    if (agent.terminal === terminal) this.ended(agent);
    return agent;
  }

  private ended(agent: Kept, exit?: TerminalExit): void {
    const { id } = agent, { events, tools } = this.options, claude = isClaude(agent);
    if (claude) this.takeSession(agent, events.refresh(id));
    delete agent.terminal;
    this.openedAt.delete(id);
    agent.endedAt = this.now();
    this.outputs.delete(id);
    this.notes.delete(id);
    if (exit?.reason === 'process' && exit.code) this.notes.set(id, `${terminalProviders[providerOf(agent)].name} ended with code ${exit.code}.`);
    this.write();
    if (claude) events.ended(id);
    tools?.revoke(id);
    this.changed(id);
  }

  /** Waits for the program of a closed terminal: it is only told to end, and until it has, it may write in its folder and in its conversation. */
  private async programEnded({ id, name }: Kept): Promise<void> {
    const pid = this.pids.get(id), alive = this.options.alive ?? processAlive;
    if (pid === undefined) return;
    for (const until = Date.now() + (this.options.endMs ?? 5_000); alive(pid); await new Promise(resolve => setTimeout(resolve, 25))) {
      if (Date.now() < until) continue;
      this.options.log(`agents: the program of ${name} (process ${pid}) did not end in time`);
      break;
    }
    this.pids.delete(id);
  }

  // ---- What the page sees

  private async account(id: string): Promise<{ name: string; quota?: AccountUsage } | undefined> {
    let profile: TerminalProfile;
    try {
      profile = await this.options.accounts.find(id);
    } catch (error) {
      if (statusOf(error) === undefined) throw error;
      return undefined;
    }
    if (profile.provider !== 'claude') return { name: profile.name };
    const quota = await readClaudeQuota(profile.folder);
    this.quotas.set(id, quota);
    return { name: profile.name, quota };
  }

  private async view(agent: Kept): Promise<{ agent: PublicAgent }> {
    return { agent: this.shown(agent, await this.account(agent.account)) };
  }

  /** Each field by name, so that nothing of the session goes out. */
  private shown(agent: Kept, of: { name: string; quota?: AccountUsage } | undefined): PublicAgent {
    const { id, name, account, project, folder, worktree, leader, bypass, model, terminal, createdAt, setupDue } = agent, { sender, tools, events, runs } = this.options;
    const hold = terminal ? sender?.hold(id) : undefined, modelUsed = isClaude(agent) ? events.observed(id).model : undefined;
    const setup = runs.last(id, 'setup'), checks = runs.last(id, 'checks');
    return {
      id, name, account, project, folder, ...(worktree ? { worktree: { ...worktree } } : {}), leader, bypass, ...(model ? { model } : {}), ...(terminal ? { terminal } : {}), createdAt,
      status: this.status(id), provider: providerOf(agent), ...(of ? { accountName: of.name } : {}), ...(of?.quota ? { quota: of.quota } : {}),
      ...(hold ? { hold } : {}), ...(terminal && isClaude(agent) && tools?.lost(id) ? { toolsLost: true } : {}),
      ...(this.signedOut(agent) ? { signedOut: true } : {}), ...(modelUsed ? { modelUsed } : {}),
      ...(setup ? { setup: { ...setup, ...(setupDue ? { due: true as const } : {}) } } : {}), ...(checks ? { checks } : {})
    };
  }

  /** What the agent does in this run counts more than the word of its CLI: a project can have another kind of sign-in in its settings. */
  private signedOut(agent: Kept): boolean {
    if (!agent.terminal || !this.options.signIns?.signedOut(agent.account)) return false;
    const { state } = this.status(agent.id);
    return state === 'unknown' || (state === 'idle' && this.options.events.observed(agent.id).ended !== 'answer');
  }

  /** One view at a time for an agent, so an older one never comes after a newer one. */
  private async tell(id: string): Promise<void> {
    const telling = { again: true };
    this.telling.set(id, telling);
    try {
      while (telling.again) {
        telling.again = false;
        const agent = this.agents.get(id);
        if (!agent) break;
        const of = await this.account(agent.account);
        if (!this.disposed && this.agents.get(id) === agent) this.onChange?.({ type: 'agent.changed', agent: this.shown(agent, of) });
      }
    } catch (error) {
      this.options.log(`agents: the page could not be told of a change: ${messageOf(error)}`);
    } finally {
      this.telling.delete(id);
    }
  }

  /** For what can come many times a second: the page hears of the first at once, and of the rest together when `quietMs` have passed. */
  private often(id: string): void {
    const waiting = this.quiet.get(id);
    if (waiting) {
      waiting.again = true;
      return;
    }
    if (this.disposed) return;
    const entry = {
      again: false,
      timer: setTimeout(() => {
        this.quiet.delete(id);
        if (entry.again) this.often(id);
      }, this.options.quietMs ?? 250).unref()
    };
    this.quiet.set(id, entry);
    this.changed(id);
  }

  // ---- The file

  private need(id: unknown): Kept {
    if (typeof id !== 'string' || !id) throw new AgentsError(400, 'agent must be the id of an agent.');
    const agent = this.agents.get(id);
    if (!agent) throw new AgentsError(404, 'No such agent.');
    return agent;
  }

  private checkFree(name: string, project: string, but?: string): void {
    const key = (value: string) => value.normalize('NFC').toLowerCase();
    const others = [...this.agents.values(), ...this.adding.values()];
    if (others.some(other => other.id !== but && other.project === project && key(other.name) === key(name))) {
      throw new AgentsError(409, `This project has an agent named ${name} already.`);
    }
  }

  /** Refuses a change while the file cannot be read in full: the write would replace what is in it. The person may have repaired it, so it is read again. */
  private async writable(): Promise<void> {
    if (!this.bad) return;
    const { agents, bad } = readAgents(this.file);
    if (bad) throw new AgentsError(409, `${this.file} cannot be read in full; fix or delete it before an agent is changed.`);
    this.agents = agents;
    this.bad = false;
    this.settled = false;
    for (const id of agents.keys()) this.changed(id);
    await this.connected().catch((error: unknown) => this.options.log(`agents: ${messageOf(error)}`));
  }

  private save(): void {
    if (this.disposed) throw new AgentsError(503, 'The daemon is stopping.');
    mkdirSync(dirname(this.file), { recursive: true });
    writePrivateFile(this.file, JSON.stringify({ version: 1, agents: [...this.agents.values()] }, null, 2));
  }

  /** For what has happened and cannot be refused. The next daemon looks at the terminals anyway. */
  private write(): void {
    if (this.bad || this.disposed) return;
    try {
      this.save();
    } catch (error) {
      this.options.log(`agents: could not save ${agentsFile}: ${messageOf(error)}`);
    }
  }

  /** Starts, stops and removals of one agent come one after the other. */
  private inTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.turns.get(id) ?? Promise.resolve()).then(work);
    const over = turn.then(() => undefined, () => undefined).then(() => { if (this.turns.get(id) === over) this.turns.delete(id); });
    this.turns.set(id, over);
    return turn;
  }

  /** The refusals of the accounts, the projects and the terminals as refusals of the agents: a caller has one class to know. */
  private async answer<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const status = statusOf(error);
      throw status === undefined || error instanceof AgentsError ? error : new AgentsError(status, messageOf(error));
    }
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The HTTP status of a refusal; undefined for any other error. */
function statusOf(error: unknown): number | undefined {
  const status = error instanceof Error ? (error as { status?: unknown }).status : undefined;
  return typeof status === 'number' && status >= 400 && status < 600 ? status : undefined;
}

/** Something an agent was made with is not there any more: that is no fault of the request. */
async function gone<T>(look: () => Promise<T>, message: string): Promise<T> {
  try {
    return await look();
  } catch (error) {
    throw statusOf(error) === 404 ? new AgentsError(409, message) : error;
  }
}

function checkedName(value: unknown): string {
  if (typeof value !== 'string' || !validTerminalProfileName(value.trim())) throw new AgentsError(400, 'name must be 1 to 80 characters on one line.');
  return value.trim();
}

function checkedModel(value: unknown, provider: TerminalProvider): string {
  if (!goodModel(value)) throw new AgentsError(400, `model must begin with a letter or a digit and have at most ${limits.model} characters, without spaces and quotes.`);
  if (provider !== 'claude') throw new AgentsError(400, `Only a Claude Code agent can have a model here, not one of ${terminalProviders[provider].name}.`);
  return value;
}

function checkLeader(provider: TerminalProvider): void {
  if (provider !== 'claude') throw new AgentsError(400, `Only a Claude Code agent can be the leader, not one of ${terminalProviders[provider].name}.`);
}
