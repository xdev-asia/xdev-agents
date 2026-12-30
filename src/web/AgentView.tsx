import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Banner, Button, Card, EmptyState, Meter, PageHeader, Tabs, Tag } from '@xdev-asia/ui';
import { useAgents, useDraft, useNow } from './agents-data';
import {
  agentNote, agentState, draftTarget, setupWords, holdNotice, messageRequest, messageTarget, needing, noMessagesReason, noTasksReason, projectName, sendHint, shortName, startProblem, startWords,
  typedDraft, waitingMessages, type ShownAgent
} from './agents-view';
import { AgentMenu, AgentStateText, type AgentActions } from './AgentParts';
import type { AgentTask, PublicAgent, PublicProject, TerminalsAnswer } from './api-types';
import { ChangesPane } from './ChangesPane';
import { withMention } from './changes-view';
import { Boundary, Loaded, notify, useApi, useLoad } from './common';
import { quotaBars } from './quota';
import { SetupBanner } from './RunParts';
import { setupState, shownModel } from './runs-view';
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

  const stopped = agentState(agent) === 'stopped', problem = startProblem(agent, projects), setup = stopped ? setupState(agent) : undefined;
  // What is above the panes says what became of the set-up, and what can be done.
  const empty = setup === 'runs' || setup === 'failed' ? (
    <EmptyState size="center" icon="terminal" title={`${agent.name} is not started yet`} hint="Its terminal opens after the set-up of its worktree." />
  ) : (
    <EmptyState
      size="center" icon="terminal" title={stopped ? `${agent.name} is stopped` : `The terminal of ${agent.name} is not there`}
      hint={!stopped ? 'It may have been closed just now. Stop the agent and start it again.' : problem?.text ?? startWords(agent)}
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

function MessageCard({ agent }: { agent: ShownAgent }): ReactNode {
  const { tasks, send, drafts } = useAgents();
  const draft = useDraft(agent.id);
  const [releasing, setReleasing] = useState(false);
  const reason = noMessagesReason(agent), hint = sendHint(agent), hold = holdNotice(agent, waitingMessages(agent, tasks));
  // A message that was begun stays with its task, also when the agent has another one by now.
  const { target, lost, title, note, instead } = draftTarget(draft, agent, tasks);
  if (reason) return <Card title="Messages and tasks" headingLevel={2}><p className="app-muted">{reason}</p></Card>;
  async function release(): Promise<void> {
    setReleasing(true);
    try { await send('/api/agents/send-now', { agent: agent.id }); } catch (failure) { notify('Nothing was sent.', 'danger', String((failure as Error).message)); } finally { setReleasing(false); }
  }
  return (
    <Card title={`Message to ${agent.name}`} subtitle={lost ? 'Has no task to go to' : target ? <span className="app-text" title={target.title}>{`Replies on “${target.title}”`}</span> : 'Makes a new task'} headingLevel={2} flush>
      <MessageField
        draft={agent.id} label={`Message to ${agent.name}`} placeholder={target ? 'Write a reply…' : 'Say what it should do…'}
        target={messageTarget(agent, tasks)?.id ?? null}
        onSend={async text => {
          if (lost) throw new Error('Choose where this message goes first.');
          const { path, body } = messageRequest(agent, target, text);
          const { task } = await send<{ task: AgentTask }>(path, body);
          // One that waits in To do takes no reply yet: what was typed after it is a task of its own.
          return task.column === 'todo' ? null : task.id;
        }}
      />
      {title ? (
        <div className="app-message-hint">
          <Banner
            tone={lost ? 'warn' : 'info'} title={<span className="app-text">{title}</span>}
            action={<Button size="sm" onClick={() => drafts.set(agent.id, { ...draft, target: instead?.id ?? null })}>{instead ? 'Reply on that one instead' : 'Make a new task instead'}</Button>}
          >
            <span className="app-text">{note}</span>
          </Banner>
        </div>
      ) : null}
      {hint ? <p className="app-muted app-message-hint">{hint}</p> : null}
      {hold ? (
        <div className="app-message-hint">
          <Banner tone="warn" title={hold.title} action={hold.release ? <Button size="sm" busy={releasing} onClick={() => { void release(); }}>Send now</Button> : undefined}>{hold.text}</Banner>
        </div>
      ) : null}
    </Card>
  );
}

/** The terminal and, for an agent with a worktree, what it changed there: one of the two at a time, and both stay as they are. */
function AgentPanes({ agent, onMention, onCommands, children }: { agent: PublicAgent; onMention: (words: string) => void; onCommands: () => void; children: ReactNode }): ReactNode {
  const [pane, setPane] = useState<'terminal' | 'changes'>('terminal');
  const [files, setFiles] = useState<number>();
  const looked = useRef(false);
  const state = agentState(agent), changes = pane === 'changes';
  if (changes) looked.current = true;
  // The number is of the last look, and nobody looks while the terminal is shown.
  const mayChange = !changes && (state === 'working' || state === 'unknown');
  useEffect(() => { if (mayChange) setFiles(undefined); }, [mayChange]);
  if (!agent.worktree) return <section className="app-agent-terminal" aria-label="Terminal"><div className="app-agent-pane">{children}</div></section>;
  const panel = (id: typeof pane) => ({ role: 'tabpanel', id: `agent-pane-panel-${id}`, 'aria-labelledby': `agent-pane-tab-${id}`, hidden: pane !== id });
  return (
    <section className="app-agent-terminal" aria-label="Terminal and changes">
      <Tabs
        size="sm" label={`Terminal and changes of ${agent.name}`} idPrefix="agent-pane" value={pane} onChange={id => setPane(id as typeof pane)}
        items={[{ id: 'terminal', label: 'Terminal', ...(changes && state === 'needs' ? { badge: 'asks' } : {}) }, { id: 'changes', label: 'Changes', ...(files ? { badge: files.toLocaleString('en') } : {}) }]}
      />
      <div className="app-agent-pane" {...panel('terminal')}>{children}</div>
      <div className="app-agent-pane app-agent-changes" {...panel('changes')}>
        {looked.current ? <Boundary what="list of changes"><ChangesPane agent={agent} shown={changes} onFiles={setFiles} onMention={onMention} onCommands={onCommands} /></Boundary> : null}
      </div>
    </section>
  );
}

/** One agent: its terminal, a field for messages and its tasks, side by side where there is room. Another agent needs another `key`. */
export function AgentView({ agent, projects, actions, taskActions, subscribe, onBack, onOpen }: {
  agent: ShownAgent; projects: PublicProject[] | undefined; actions: AgentActions; taskActions: TaskActions;
  subscribe: (listener: EventsListener) => () => void; onBack: () => void; onOpen: (agent: string) => void;
}): ReactNode {
  const { agents, tasks, drafts } = useAgents();
  const now = useNow();
  const side = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLSpanElement>(null);
  // Not the terminal: the Enter that opened this page must not answer a question in it.
  useEffect(() => { heading.current?.focus(); }, []);
  const target = useRef<string | null>(null);
  target.current = messageTarget(agent, tasks)?.id ?? null;
  /** Puts words at the end of the message to the agent, where the person goes on. */
  const onMention = useCallback((words: string) => {
    const begun = drafts.get(agent.id);
    drafts.set(agent.id, typedDraft(begun, withMention(begun.text, words), target.current));
    // After the field has the text, and after the key that chose the line: Enter would send the message.
    requestAnimationFrame(() => {
      const field = side.current?.querySelector('textarea');
      field?.focus();
      field?.setSelectionRange(field.value.length, field.value.length);
    });
  }, [drafts, agent.id]);
  const others = needing(agents).filter(other => other.id !== agent.id);
  const stopped = agentState(agent) === 'stopped', problem = startProblem(agent, projects), claude = !noTasksReason(agent.provider);
  const setup = stopped ? setupState(agent) : undefined, note = agentNote(agent) || (setup === 'stopped' ? setupWords(agent) : ''), model = shownModel(agent);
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
            {model ? <span className="app-path" title="Model">{model}</span> : null}
            {quotaBars(agent.quota, now).map(bar => <Meter key={bar.label} label={bar.label} value={bar.used} tone={bar.tone} />)}
            <span className="app-path" title={agent.folder}>{projectName(agent.project, projects)}</span>
            {agent.worktree ? <span className="app-mono app-small app-path" title={agent.worktree.path}>{agent.worktree.branch}</span> : <span>project folder</span>}
            {agent.leader ? <Tag>Leader</Tag> : null}
            {agent.bypass ? <Tag tone="warn">Bypasses permissions</Tag> : null}
          </span>
        )}
        actions={(
          <>
            {stopped && setup !== 'runs'
              ? <Button icon="play" busy={actions.busy(agent)} disabled={problem?.kind === 'other'} onClick={() => actions.start(agent)}>{setup === 'failed' ? 'Try again' : 'Start'}</Button>
              : <Button icon="stop" busy={actions.busy(agent)} onClick={() => actions.stop(agent)}>Stop</Button>}
            <AgentMenu agent={agent} actions={actions} />
          </>
        )}
      />
      {note ? <p className="app-text app-note">{note}</p> : null}
      <SetupBanner agent={agent} busy={actions.busy(agent)} onOutput={() => actions.output(agent, 'setup')} onAnyway={() => actions.start(agent, true)} />
      {agent.toolsLost && !stopped ? (
        <Banner tone="warn" title={`Stop ${agent.name} and start it once`}>
          It lost the connection to its tools, so it cannot report on its task{agent.leader ? ' or give tasks to others' : ''}. After a stop and a start it has them again, in the same conversation.
        </Banner>
      ) : null}
      <div className="app-agent-panes">
        <AgentPanes agent={agent} onMention={onMention} onCommands={actions.projectsChanged}><AgentTerminal agent={agent} projects={projects} actions={actions} subscribe={subscribe} /></AgentPanes>
        <div className="app-agent-side" ref={side}>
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
