import type { ReactNode } from 'react';
import { MenuButton, StatusDot, type MenuEntry, type StatusDotProps } from '@xdev-asia/ui';
import { useNow } from './agents-data';
import { agentState, noTasksReason, shownState, startProblem, stateLine, type ShownAgent } from './agents-view';
import type { AgentState, PublicAgent, PublicProject, RunKind } from './api-types';
import { setupState } from './runs-view';

/** What the list and the page of an agent let the person do; the page that shows them asks first where that is needed. */
export interface AgentActions {
  projects: PublicProject[] | undefined;
  /** Something of a project was changed elsewhere. Keeps its identity. */
  projectsChanged: () => void;
  busy: (agent: PublicAgent) => boolean;
  /** `anyway`: also when its set-up did not pass. */
  start: (agent: PublicAgent, anyway?: boolean) => void;
  stop: (agent: PublicAgent) => void;
  rename: (agent: PublicAgent) => void;
  lead: (agent: PublicAgent) => void;
  model: (agent: PublicAgent) => void;
  /** Runs its set-up again, without a start after it. */
  setUp: (agent: PublicAgent) => void;
  output: (agent: PublicAgent, kind: RunKind) => void;
  remove: (agent: PublicAgent) => void;
  newTask: (agent: PublicAgent) => void;
}

const dots: Record<AgentState, StatusDotProps> = {
  needs: { state: 'waiting' }, limit: { tone: 'danger' }, working: { state: 'working', pulse: true }, unknown: { tone: 'accent' }, idle: { state: 'done' }, stopped: { state: 'exited' }
};

/** `Needs you · 2 min`, with its dot. */
export function AgentStateText({ agent }: { agent: ShownAgent }): ReactNode {
  const { word, time } = stateLine(agent, useNow());
  return (
    <span className="app-state">
      <StatusDot {...dots[shownState(agent)]} label={<span className="app-strong">{word}</span>} />
      {time ? <span className="app-state-time">{time}</span> : null}
    </span>
  );
}

export function AgentMenu({ agent, actions }: { agent: PublicAgent; actions: AgentActions }): ReactNode {
  const claude = !noTasksReason(agent.provider), stopped = agentState(agent) === 'stopped', setup = stopped ? setupState(agent) : undefined;
  const no = startProblem(agent, actions.projects), project = actions.projects?.find(item => item.path === agent.project);
  const canSetUp = stopped && setup !== 'runs' && !no && !!agent.worktree && !!project?.commands?.setup.length;
  const items: MenuEntry[] = [
    stopped && setup !== 'runs'
      ? { label: setup === 'failed' ? 'Try again' : 'Start', disabled: no?.kind === 'other', onSelect: () => actions.start(agent) }
      : { label: 'Stop', onSelect: () => actions.stop(agent) },
    ...(setup === 'failed' ? [{ label: 'Start anyway', disabled: no?.kind === 'other', onSelect: () => actions.start(agent, true) }] : []),
    ...(canSetUp ? [{ label: 'Run set-up again…', onSelect: () => actions.setUp(agent) }] : []),
    ...(agent.setup ? [{ label: 'Output of the set-up…', onSelect: () => actions.output(agent, 'setup') }] : []),
    ...(claude ? [{ label: 'New task…', onSelect: () => actions.newTask(agent) }] : []),
    { type: 'separator' },
    { label: 'Rename…', onSelect: () => actions.rename(agent) },
    ...(claude ? [{ label: 'Model…', onSelect: () => actions.model(agent) }] : []),
    ...(claude ? [{ label: 'Leader', checked: agent.leader, onSelect: () => actions.lead(agent) }] : []),
    { type: 'separator' },
    { label: 'Remove…', danger: true, onSelect: () => actions.remove(agent) }
  ];
  return <MenuButton variant="icon" align="end" label={`More for ${agent.name}`} items={items} />;
}
