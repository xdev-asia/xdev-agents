import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Banner, Button, Card, EmptyState, Meter, PageHeader, Tag } from '@xdev-asia/ui';
import { useAgents, useNow } from './agents-data';
import { agentState, holdText, messageRequest, messageTarget, needing, noTasksReason, projectName, sendHint, shortName, startProblem } from './agents-view';
import { AgentMenu, AgentStateText, type AgentActions } from './AgentParts';
import type { PublicAgent, PublicProject, TerminalsAnswer } from './api-types';
import { Boundary, Loaded, notify, useApi, useLoad } from './common';
import { quotaBars } from './quota';
import { AgentTasks, MessageField, type TaskActions } from './TasksTab';
import type { EventsListener } from './TerminalsPage';
import { TerminalView } from './TerminalView';

/** The terminal the agent runs in; one whose program just ended stays until it is closed, because it may say why. */
function AgentTerminal({ agent, projects, actions, subscribe }: { agent: PublicAgent; projects: PublicProject[] | undefined; actions: AgentActions; subscribe: (listener: EventsListener) => () => void }): ReactNode {
  const api = useApi();
  const last = useRef(agent.terminal);
  if (agent.terminal !== undefined) last.current = agent.terminal;
  const id = last.current;
  const { state, reload } = useLoad(() => api.get<TerminalsAnswer>('/api/terminals'), [id]);
  useEffect(() => subscribe(event => {
    if (event.type === 'terminal.closed' || event.type === 'terminal.exited' || event.type === 'terminal.opened') reload();
  }), [subscribe, reload]);

  const stopped = agentState(agent) === 'stopped', problem = startProblem(agent, projects);
  const empty = (
    <EmptyState
      size="center" icon="terminal" title={stopped ? `${agent.name} is stopped` : `The terminal of ${agent.name} is not there`}
      hint={!stopped ? 'It may have been closed just now. Stop the agent and start it again.' : problem?.text ?? 'A start goes on with the same conversation.'}
      actions={stopped && problem?.kind !== 'other' ? <Button variant="primary" icon="play" busy={actions.busy(agent)} onClick={() => actions.start(agent)}>{problem ? 'Trust and start…' : `Start ${shortName(agent.name)}`}</Button> : undefined}
    />
  );
  if (id === undefined) return empty;
  return (
    <Loaded state={state} reload={reload} what="terminal">
      {({ terminals }) => {
        const terminal = terminals.find(item => item.id === id);
        return terminal ? <Boundary key={id} what="terminal view"><TerminalView terminal={terminal} /></Boundary> : empty;
      }}
    </Loaded>
  );
}

function MessageCard({ agent }: { agent: PublicAgent }): ReactNode {
  const { tasks, send } = useAgents();
  const [releasing, setReleasing] = useState(false);
  const reason = noTasksReason(agent.provider), target = messageTarget(agent, tasks), hint = sendHint(agent);
  if (reason) return <Card title="Messages and tasks" headingLevel={2}><p className="app-muted">{reason}</p></Card>;
  async function release(): Promise<void> {
    setReleasing(true);
    try { await send('/api/agents/send-now', { agent: agent.id }); } catch (failure) { notify('The messages still wait.', 'danger', String((failure as Error).message)); } finally { setReleasing(false); }
  }
  return (
    <Card title={`Message to ${agent.name}`} subtitle={target ? <span className="app-text" title={target.title}>{`Replies on “${target.title}”`}</span> : 'Makes a new task'} headingLevel={2} flush>
      <MessageField
        draft={agent.id} label={`Message to ${agent.name}`} placeholder={target ? 'Write a reply…' : 'Say what it should do…'}
        onSend={async text => {
          const { path, body } = messageRequest(agent, tasks, text);
          await send(path, body);
        }}
      />
      {hint ? <p className="app-muted app-message-hint">{hint}</p> : null}
      {agent.hold ? (
        <div className="app-message-hint">
          <Banner tone="warn" title="Messages wait" action={<Button size="sm" busy={releasing} onClick={() => { void release(); }}>Send now</Button>}>{holdText(agent.hold, agent.name)}</Banner>
        </div>
      ) : null}
    </Card>
  );
}

/** One agent: its terminal, a field for messages and its tasks, side by side where there is room. Another agent needs another `key`. */
export function AgentView({ agent, projects, actions, taskActions, subscribe, onBack, onOpen }: {
  agent: PublicAgent; projects: PublicProject[] | undefined; actions: AgentActions; taskActions: TaskActions;
  subscribe: (listener: EventsListener) => () => void; onBack: () => void; onOpen: (agent: string) => void;
}): ReactNode {
  const { agents } = useAgents();
  const now = useNow();
  const heading = useRef<HTMLSpanElement>(null);
  // Not the terminal: the Enter that opened this page must not answer a question in it.
  useEffect(() => { heading.current?.focus(); }, []);
  const others = needing(agents).filter(other => other.id !== agent.id);
  const stopped = agentState(agent) === 'stopped', problem = startProblem(agent, projects), claude = !noTasksReason(agent.provider);
  return (
    <div className="app-agent">
      <PageHeader
        breadcrumb={(
          <span className="app-tags">
            <Button size="sm" variant="ghost" icon="arrow-left" onClick={onBack}>All agents</Button>
            {others.length ? <Button size="sm" onClick={() => onOpen(others[0].id)}>{others.length === 1 ? `${shortName(others[0].name)} needs you` : `${others.length} others need you`}</Button> : null}
          </span>
        )}
        title={<span ref={heading} tabIndex={-1} data-focus-home="">{agent.name}</span>}
        meta={<AgentStateText agent={agent} />}
        description={(
          <span className="app-facts">
            <span>{agent.accountName ?? 'Account removed'}</span>
            {quotaBars(agent.quota, now).map(bar => <Meter key={bar.label} label={bar.label} value={bar.used} tone={bar.tone} />)}
            <span className="app-path" title={agent.folder}>{projectName(agent.project, projects)}</span>
            {agent.worktree ? <span className="app-mono app-small app-path" title={agent.worktree.path}>{agent.worktree.branch}</span> : <span>project folder</span>}
            {agent.leader ? <Tag>Leader</Tag> : null}
            {agent.bypass ? <Tag tone="warn">Bypasses permissions</Tag> : null}
          </span>
        )}
        actions={(
          <>
            {stopped
              ? <Button icon="play" busy={actions.busy(agent)} disabled={problem?.kind === 'other'} onClick={() => actions.start(agent)}>Start</Button>
              : <Button icon="stop" busy={actions.busy(agent)} onClick={() => actions.stop(agent)}>Stop</Button>}
            <AgentMenu agent={agent} actions={actions} />
          </>
        )}
      />
      {agent.toolsLost && !stopped ? (
        <Banner tone="warn" title={`Stop ${agent.name} and start it once`}>
          It lost the connection to its tools, so it cannot report on its task{agent.leader ? ' or give tasks to others' : ''}. After a stop and a start it has them again, in the same conversation.
        </Banner>
      ) : null}
      <div className="app-agent-panes">
        <section className="app-agent-terminal" aria-label="Terminal"><AgentTerminal agent={agent} projects={projects} actions={actions} subscribe={subscribe} /></section>
        <div className="app-agent-side">
          <MessageCard agent={agent} />
          {claude ? (
            <Card title="Tasks" headingLevel={2} actions={<Button size="sm" icon="plus" onClick={() => actions.newTask(agent)}>New task</Button>}>
              <AgentTasks agent={agent} projects={projects ?? []} actions={taskActions} />
            </Card>
          ) : null}
        </div>
      </div>
    </div>
  );
}
