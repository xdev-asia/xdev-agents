/**
 * Puts the parts of the agents together: each of them knows the others only as the interfaces of agent-types.ts. What one part tells goes
 * to the others in a fixed order: the sender first, which knows whether a message arrived, then the agents, then the tasks, which decide
 * by both what comes next.
 */
import { join } from 'node:path';
import type { DaemonAccounts } from './accounts';
import { WorktreeChanges } from './agent-changes';
import { AgentEventFiles } from './agent-events';
import { promptHash } from './agent-prompt';
import { AgentSender } from './agent-send';
import { agentEnvironment, writeAgentSettings } from './agent-settings';
import { AgentTasks } from './agent-tasks';
import { LoopbackTools } from './agent-tools';
import { AgentsError, type AgentsEvent, type Observed, type TasksEvent } from './agent-types';
import { DaemonAgents } from './agents';
import { CommandRuns } from './command-runs';
import { git } from './git';
import type { KnowledgeEvent } from './memory-types';
import type { DaemonProjects } from './projects';
import { SharedMemory } from './shared-memory';
import type { SignIns } from './sign-ins';
import type { DaemonTerminals } from './terminals';
import { GitWorktrees } from './worktrees';

export interface AgentPartsOptions {
  dataFolder: string;
  mediaFolder: string;
  version: string;
  accounts: DaemonAccounts;
  projects: DaemonProjects;
  /** Undefined for a daemon without a pty host: agents are kept then, but none starts. */
  terminals?: DaemonTerminals;
  signIns?: SignIns;
  /** What the page hears. */
  tell(event: AgentsEvent | TasksEvent | KnowledgeEvent): void;
  log(line: string): void;
  now?: () => number;
}

export class AgentParts {
  readonly agents: DaemonAgents;
  readonly tasks: AgentTasks;
  readonly sender: AgentSender;
  readonly tools: LoopbackTools;
  readonly changes: WorktreeChanges;
  readonly events: AgentEventFiles;
  readonly memory: SharedMemory;
  readonly runs: CommandRuns;
  private tasksStarted = false;
  private settling: Promise<void> = Promise.resolve();

  constructor(private readonly options: AgentPartsOptions) {
    const { dataFolder, mediaFolder, version, accounts, projects, terminals, signIns, tell, log, now } = options;
    const events = this.events = new AgentEventFiles({ dataFolder, log, now });
    const sender = this.sender = new AgentSender({
      write: (agent, data, typing) => {
        const terminal = this.agents.find(agent)?.terminal;
        return terminal && terminals ? terminals.write(terminal, data, typing) : Promise.reject(new AgentsError(409, 'The agent does not run.'));
      },
      judged: (agent, judged) => {
        const terminal = this.agents.find(agent)?.terminal;
        if (terminal) terminals?.judged(terminal, judged);
      },
      events, hash: promptHash, reportsTyping: () => terminals?.reportsTyping ?? false, log, now
    });
    const memory = this.memory = new SharedMemory({
      dataFolder, projects, log, now, run: git({ dataFolder }), accounts: () => accounts.claudeFolders(), agents: () => this.agents.all(), task: agent => this.tasks.current(agent)?.title
    });
    const tools = this.tools = new LoopbackTools({
      dataFolder, version, log, now, memory, agents: { find: id => this.agents.find(id), all: project => this.agents.all(project), list: () => this.agents.list() },
      // Called when an agent calls a tool, long after all parts are there.
      get tasks() { return parts.tasks; }
    });
    const parts = this;
    const runs = this.runs = new CommandRuns({ dataFolder, log, now });
    runs.onChange = agent => this.agents.changed(agent);
    const agents = this.agents = new DaemonAgents({
      dataFolder, accounts, projects, terminals, worktrees: new GitWorktrees({ dataFolder }), runs, events, tools, sender, signIns, log, now,
      launchFiles: (agent, capture) => {
        const told = memory.launch(agent);
        return {
          settingsFile: writeAgentSettings({ dataFolder, mediaFolder, quota: !!capture, memory: !!told }),
          env: agentEnvironment({
            hook: join(mediaFolder, 'agent-event.cjs'), node: process.execPath, file: events.file(agent.id), ...(told ? { memory: { hook: join(mediaFolder, 'agent-memory.cjs'), file: told } } : {})
          })
        };
      }
    });
    const changes = this.changes = new WorktreeChanges({
      dataFolder, agents, projects, runs, sender, log,
      // Of an agent that does not run there is nothing new to read.
      refresh: agent => { if (agents.find(agent)?.terminal) events.refresh(agent); }
    });
    const tasks = this.tasks = new AgentTasks({ dataFolder, agents, sender, knownProject: path => projects.known(path), news: agent => memory.news(agent), log, now });

    events.onEvent = (agent, event, observed) => {
      sender.event(agent, event, observed);
      agents.seen(agent, event, observed);
      tasks.event(agent, event, observed);
      changes.event(agent, event.event);
    };
    events.onState = (agent, observed) => {
      const { state } = agents.status(agent);
      sender.state(agent, state);
      // Several events of one look: a state that is over already ends no turn; what came after it is told next.
      if (events.observed(agent).state === observed.state) tasks.state(agent, { ...observed, state });
      agents.changed(agent);
    };
    sender.onMessage = (agent, message, state) => tasks.message(agent, message, state);
    sender.onHold = sender.onSilent = agent => agents.changed(agent);
    agents.onChange = event => {
      if (event.type === 'agent.removed') {
        tasks.agentRemoved(event.agent);
        memory.forget(event.agent);
      } else changes.event(event.agent.id);
      tell(event);
    };
    tasks.onChange = tell;
    memory.onChange = project => tell({ type: 'knowledge.changed', ...(project === undefined ? {} : { project }) });
    if (signIns) {
      signIns.running = account => agents.all().some(agent => agent.account === account && agent.terminal !== undefined);
      signIns.onChange = account => agents.accountChanged(account);
    }
    if (!terminals) return;
    terminals.onTyped = (terminal, input) => {
      const agent = agents.inTerminal(terminal);
      if (agent) sender.typed(agent, input);
    };
    terminals.onHost = () => {
      sender.hostChanged();
      if (terminals.port) void this.connected();
    };
  }

  /** Before the terminals start: an agent that is started needs the address of the tools. Without them agents still run. */
  async start(): Promise<void> {
    await this.tools.start().catch((error: unknown) => this.options.log(`tools: not available: ${error instanceof Error ? error.message : String(error)}`));
    if (!this.options.terminals) this.startTasks();
  }

  /** The connection to the pty host is there: compares the agents with the terminals that run, and the first time lets the tasks go on. */
  connected(): Promise<void> {
    return this.settling = this.settling.then(async () => {
      try {
        await this.agents.connected();
      } catch (error) {
        this.options.log(`agents: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      this.startTasks();
    });
  }

  /** The agents go on in the pty host, and their hooks go on writing. */
  async dispose(): Promise<void> {
    this.agents.dispose();
    this.sender.dispose();
    this.events.dispose();
    await this.runs.dispose();
    await this.tools.dispose();
    await this.memory.dispose();
  }

  private startTasks(): void {
    if (this.tasksStarted) return;
    this.tasksStarted = true;
    this.tasks.start((agent): Observed => ({ ...this.events.observed(agent), state: this.agents.status(agent).state }));
  }
}
