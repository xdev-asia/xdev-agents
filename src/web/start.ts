/**
 * The start with one form: what was typed in it, and the steps from there to an agent that has its first task. It lives as long as the
 * person is signed in, so nothing is lost while they look at another page. No React and no browser, so it is tested without a page.
 */
import { agentState, messageRequest } from './agents-view';
import type { AgentAddedAnswer, AgentAnswer, AgentRemovedAnswer, AgentTask, PublicAccount, PublicAgent, PublicProject } from './api-types';
import { ApiError, type Api } from './session';

/** In this order; `again` removes the agent made before, when the folder or the account is another one now. */
export type StartStep = 'account' | 'project' | 'trust' | 'again' | 'agent' | 'start' | 'task';

export interface StartInput {
  /** The path of a project of the list; empty: the typed folder; undefined: the one that is offered first. */
  project?: string;
  typed: string;
  text: string;
  /** The id of an account; undefined: the one that is offered first. */
  account?: string;
  /** The folder that the person trusts, so that the tick is never one for another folder. */
  trust?: string;
}

export interface StartState extends StartInput {
  /** What is being done now. */
  step?: StartStep;
  /** The step that failed last, with the answer of the daemon. */
  problem?: { step: StartStep; text: string };
  /** The agent the form asked for. Without an id its answer never came, and the agent may be there all the same. */
  made?: { id?: string; name: string; project: string; account: string };
}

export interface StartWorld {
  api: Api;
  send: <T>(path: string, body: Record<string, unknown>) => Promise<T>;
  /** What the page knows when Start is pressed. */
  agents: readonly PublicAgent[];
  tasks: readonly AgentTask[];
  projects: readonly PublicProject[];
  /** The folder and the account that were chosen; without an account the sign-in of this computer is added first. */
  path: string;
  account?: string;
  /** What is there from now on, whatever becomes of the next step. */
  onAccount: (account: PublicAccount) => void;
  onProject: (project: PublicProject) => void;
  onMade: (agent: PublicAgent, note?: string) => void;
  onKept: (agent: PublicAgent, kept: { path: string; branch: string }) => void;
}

/** The sign-in the form can add by itself. */
export const ownSignIn = { provider: 'claude', name: 'This computer', path: '~/.claude' } as const;

/** `shop-agent`, or `shop-agent-2` when the project has one of that name: a name the daemon takes, whatever the folder is called. */
export function startName(project: Pick<PublicProject, 'path' | 'name'>, agents: readonly PublicAgent[]): string {
  const folder = [...project.name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\/:]/gu, '').trim()].slice(0, 30).join('').trim();
  const first = /[\p{L}\p{N}]/u.test(folder) ? `${folder}-agent` : 'agent';
  const key = (name: string): string => name.normalize('NFC').toLowerCase();
  const taken = new Set(agents.filter(agent => agent.project === project.path).map(agent => key(agent.name)));
  for (let number = 1; ; number++) {
    const name = number === 1 ? first : `${first}-${number}`;
    if (!taken.has(key(name))) return name;
  }
}

const nothing: StartState = { typed: '', text: '' };

export class FirstStart {
  private now = nothing;
  private readonly listeners = new Set<() => void>();

  get state(): StartState { return this.now; }

  subscribe = (changed: () => void): (() => void) => {
    this.listeners.add(changed);
    return () => { this.listeners.delete(changed); };
  };

  change(input: Partial<StartInput>): void {
    // The trust was given to the folder that stood there.
    this.set({ ...('project' in input || 'typed' in input ? { trust: undefined } : {}), ...input });
  }

  forget(): void {
    this.now = nothing;
    this.set({});
  }

  /** The agent the form made, which waits for the rest of the steps. */
  own<T extends PublicAgent>(agents: readonly T[]): T | undefined {
    const { made } = this.now;
    return made && agents.find(agent => (made.id === undefined ? agent.name === made.name && agent.project === made.project && agent.account === made.account : agent.id === made.id));
  }

  /**
   * Does what is still to be done, and gives the agent when it has its task. After a failure `problem` names the step; the next run finds
   * what is there already in what the page knows, and makes nothing twice.
   */
  async run({ api, send, agents, tasks, projects, path, account, onAccount, onProject, onMade, onKept }: StartWorld): Promise<PublicAgent | undefined> {
    if (this.now.step) return undefined;
    const { text } = this.now;
    const next = (step: StartStep): void => this.set({ step, problem: undefined });
    try {
      if (account === undefined) {
        next('account');
        const added = await api.post<PublicAccount>('/api/accounts/link', ownSignIn);
        account = added.id;
        this.set({ account });
        onAccount(added);
      }

      let project = projects.find(item => item.path === path && !item.missing);
      if (!project) {
        next('project');
        ({ project } = await api.post<{ project: PublicProject }>('/api/projects/add', { path }));
        this.set({ project: project.path });
        onProject(project);
      }
      if (!project.trusted) {
        next('trust');
        ({ project } = await api.post<{ project: PublicProject }>('/api/projects/trust', { path: project.path, trusted: true }));
        onProject(project);
      }

      let agent = this.own(agents);
      if (agent && (agent.project !== project.path || agent.account !== account)) {
        next('again');
        const { kept } = await send<AgentRemovedAnswer>('/api/agents/remove', { agent: agent.id });
        this.set({ made: undefined });
        if (kept) onKept(agent, kept);
        // Its name is free again, which the list of the page does not know yet.
        const { id } = agent;
        agents = agents.filter(other => other.id !== id);
        agent = undefined;
      }
      if (!agent) {
        const name = startName(project, agents), asked = { name, project: project.path, account };
        this.set({ made: asked });
        next('agent');
        const answer = await send<AgentAddedAnswer>('/api/agents/add', { ...asked, worktree: true });
        ({ agent } = answer);
        this.set({ made: { ...asked, id: agent.id } });
        onMade(agent, answer.note);
      }
      if (agentState(agent) === 'stopped') {
        next('start');
        ({ agent } = await send<AgentAnswer>('/api/agents/start', { agent: agent.id }));
      }
      const { id } = agent;
      if (!tasks.some(task => task.agent === id && task.text === text.trim())) {
        next('task');
        const { path: to, body } = messageRequest(agent, undefined, text);
        await send(to, body);
      }
      this.forget();
      return agent;
    } catch (failure) {
      this.failed(failure);
      return undefined;
    }
  }

  private failed(failure: unknown): void {
    const { step = 'account' } = this.now, text = failure instanceof Error ? failure.message : String(failure);
    // When the daemon said no, there is no agent of this name to look for. Status 0 is no answer at all, and then there may be one.
    this.set({ step: undefined, problem: { step, text }, ...(step === 'agent' && failure instanceof ApiError && failure.status ? { made: undefined } : {}) });
  }

  private set(change: Partial<StartState>): void {
    this.now = { ...this.now, ...change };
    for (const changed of [...this.listeners]) changed();
  }
}
