/**
 * When a notification comes, and what it says: from what the page knew before to what it knows now. No React and no browser here;
 * NotifyMe.tsx has both.
 */
import { agentState, projectName, type ShownAgent } from './agents-view';
import type { AgentTask } from './api-types';
import type { KnowledgeNews } from './knowledge-view';
import { endedAt, failure, setupState } from './runs-view';

/** Something the person would want to know of. */
export interface Matter {
  /** The same for as long as it is the same matter, and never used again: there is a time in each. */
  key: string;
  agent: string;
  /** The task a click opens. */
  task?: string;
  /** The project whose memory a click opens; then `agent` is only the place of the notification. */
  knowledge?: string;
  title: string;
  body: string;
}

const bodyLength = 150;

/**
 * Text of an agent for a notification: one line without control characters and without the ones that turn the direction of the text, with
 * which it could look like another one.
 */
export function plainLine(text: string, length = bodyLength): string {
  const line = text.slice(0, 4_000).replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\s\p{Cc}]+/gu, ' ').trim(), letters = [...line];
  return letters.length <= length ? line : `${letters.slice(0, length - 1).join('').trimEnd()}…`;
}

/** What there is to know now, for each agent the most urgent first. */
export function matters(agents: readonly ShownAgent[], tasks: readonly AgentTask[]): Matter[] {
  return agents.flatMap(agent => {
    const { id, name, asks, status: { since, detail = '' } } = agent, state = agentState(agent), found: Matter[] = [];
    const add = (key: string, title: string, body: string, task?: string) => {
      found.push({ key: `${id} ${key}`, agent: id, ...(task === undefined ? {} : { task }), title: plainLine(`${name} ${title}`), body: plainLine(body) });
    };
    if (state === 'needs') add(`asks ${since} ${detail}`, 'needs you', detail || 'It asks something in its terminal.');
    if (state === 'stopped' && setupState(agent) === 'failed') add(`setup ${agent.setup!.at} ${endedAt(agent.setup!)}`, 'needs you', failure(agent.setup!));
    // A program that was stopped by the person, or ended in order, has nothing to say.
    if (state === 'stopped' && detail) add(`ended ${since}`, 'ended', detail);
    if (state === 'limit') add(`limit ${since}`, 'has reached its limit', detail || `The usage limit of ${agent.accountName ?? 'its account'}.`);
    const own = tasks.filter(task => task.agent === id), begun = (task: AgentTask) => `${task.id} ${task.report?.at ?? task.changedAt}`;
    const needs = own.find(task => task.id === asks?.task);
    if (asks && needs) add(`stuck ${begun(needs)}`, needs.report?.kind === 'blocked' ? 'is blocked' : 'needs you', asks.text);
    for (const task of own.filter(item => item.column === 'check').sort((a, b) => b.changedAt - a.changedAt)) add(`check ${begun(task)}`, 'has a task to check', task.title, task.id);
    return found;
  });
}

/** The first memory that waits in a project, and none for each that follows. */
export const memoryMatters = (news: readonly KnowledgeNews[]): Matter[] => news.map(({ key, project }) => ({
  key: `memory ${key}`, agent: `memory ${project}`, knowledge: project, title: 'A memory to check', body: plainLine(`Agents wrote down something for ${projectName(project)}. The others get it when you accept it.`)
}));

/** What is new against what was known: at most one matter of an agent. */
export function news(known: ReadonlySet<string>, now: readonly Matter[]): Matter[] {
  const told = new Set<string>();
  return now.filter(({ key, agent }) => !known.has(key) && !told.has(agent) && told.add(agent));
}

export interface NoticesOptions {
  /** Whether the person wants to be told. */
  wanted(): boolean;
  /** Whether the person looks at the page now. */
  inFront(): Promise<boolean>;
  /** Undefined when the browser cannot. */
  show(matter: Matter): { close(): void } | undefined;
  /** How long to wait for what belongs to one thing: the events of a task and of its agent come one after the other (default 400 ms). */
  settleMs?: number;
}

/** Shows what is new, one notification for each agent, and closes it when its matter is over. */
export class Notices {
  /** Undefined until the first full list: what is there when the page loads is not new. */
  private known?: Set<string>;
  private now: readonly Matter[] = [];
  private readonly shown = new Map<string, { key: string; close(): void }>();
  private telling = false;
  private ended = false;

  constructor(private readonly options: NoticesOptions) {}

  see(now: readonly Matter[]): void {
    this.now = now;
    for (const [agent, { key }] of [...this.shown]) if (!this.has(key)) this.close(agent);
    // All that was ever known stays known: an agent of a daemon that starts again is unknown for a moment, and then asks the same as before.
    if (!this.known || this.known.size > 5_000) this.known = new Set(now.map(({ key }) => key));
    if (this.telling || this.ended || !news(this.known, now).length) return;
    this.telling = true;
    setTimeout(() => { void this.tell(); }, this.options.settleMs ?? 400);
  }

  /** The person closed it, or another tab showed its own in this place. */
  gone(matter: Matter): void {
    if (this.shown.get(matter.agent)?.key === matter.key) this.shown.delete(matter.agent);
  }

  closeAll(): void { for (const agent of [...this.shown.keys()]) this.close(agent); }

  end(): void {
    this.ended = true;
    this.closeAll();
  }

  private async tell(): Promise<void> {
    const fresh = news(this.known!, this.now);
    // Also what is not shown: the person saw it on the page, or does not want to be told.
    for (const { key } of this.now) this.known!.add(key);
    if (fresh.length && this.options.wanted() && !await this.options.inFront() && !this.ended) {
      for (const matter of fresh.filter(({ key }) => this.has(key))) {
        // Closed first and not only replaced: Electron would not close the new one later.
        this.close(matter.agent);
        const notification = this.options.show(matter);
        if (notification) this.shown.set(matter.agent, { key: matter.key, close: () => notification.close() });
      }
    }
    this.telling = false;
    this.see(this.now);
  }

  private has(key: string): boolean { return this.now.some(matter => matter.key === key); }

  private close(agent: string): void {
    const notification = this.shown.get(agent);
    this.shown.delete(agent);
    notification?.close();
  }
}
