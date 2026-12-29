import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react';
import { noData, reduceAgents, type AgentsState } from './agents-view';
import type { AgentsAnswer, AgentTask, PublicAgent, TasksAnswer } from './api-types';
import { messageOf } from './common';
import type { Api } from './session';
import type { EventsListener } from './TerminalsPage';

export interface AgentsData extends AgentsState {
  reload(): void;
  /** Posts to `/api/agents/…` or `/api/tasks/…` and shows the agent or task of the answer. */
  send<T>(path: string, body: Record<string, unknown>): Promise<T>;
  /** Messages that were begun and not sent, by agent or task: they stay while the person looks at another page. */
  drafts: Map<string, string>;
}

/** The agents and tasks, read once and then kept up to date by the `events` channel; for the whole page, whichever part is shown. */
export function useAgentsData(api: Api, subscribe: (listener: EventsListener) => () => void): AgentsData {
  const [state, dispatch] = useReducer(reduceAgents, noData);
  const latest = useRef(state);
  latest.current = state;
  const reads = useRef(0);
  const drafts = useRef(new Map<string, string>()).current;

  const reload = useCallback(() => {
    const read = ++reads.current;
    dispatch({ type: 'loading' });
    Promise.all([api.get<AgentsAnswer>('/api/agents'), api.get<TasksAnswer>('/api/tasks')]).then(
      ([{ agents }, { tasks }]) => { if (read === reads.current) dispatch({ type: 'loaded', agents, tasks }); },
      error => { if (read === reads.current) dispatch({ type: 'failed', message: messageOf(error) }); }
    );
  }, [api]);

  useEffect(() => {
    const stop = subscribe(event => {
      // The daemon says hello on each connection: events were missed while there was none.
      if (event.type === 'hello') reload();
      else dispatch({ type: 'event', event, now: Date.now() });
    });
    reload();
    return () => { stop(); reads.current++; };
  }, [subscribe, reload]);

  const send = useCallback(async <T,>(path: string, body: Record<string, unknown>): Promise<T> => {
    const { agents, tasks } = latest.current;
    const before = path.startsWith('/api/tasks/') ? tasks.find(task => task.id === body.task) : agents.find(agent => agent.id === body.agent);
    const answer = await api.post<T & { agent?: PublicAgent; task?: AgentTask; removed?: true }>(path, body);
    if (answer.removed) dispatch({ type: 'event', event: { type: 'agent.removed', agent: body.agent }, now: Date.now() });
    else dispatch({ type: 'answer', agent: answer.agent, task: answer.task, before });
    return answer;
  }, [api]);

  return useMemo(() => ({ ...state, reload, send, drafts }), [state, reload, send, drafts]);
}

export const AgentsContext = createContext<AgentsData | undefined>(undefined);

export function useAgents(): AgentsData {
  const data = useContext(AgentsContext);
  if (!data) throw new Error('The agents are used before the page is signed in.');
  return data;
}

const clocks = new Set<() => void>();
let ticking: ReturnType<typeof setInterval> | undefined;
function watchClock(changed: () => void): () => void {
  clocks.add(changed);
  ticking ??= setInterval(() => { for (const clock of clocks) clock(); }, 1000);
  return () => {
    clocks.delete(changed);
    if (!clocks.size) { clearInterval(ticking); ticking = undefined; }
  };
}

/** The time, for texts such as `2 min`: one clock for the page, which draws again each second. */
export function useNow(): number {
  return useSyncExternalStore(watchClock, () => Math.floor(Date.now() / 1000) * 1000);
}
