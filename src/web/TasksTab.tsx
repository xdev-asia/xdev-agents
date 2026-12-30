import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Banner, Board, BoardCard, BoardColumn, Button, Composer, DescriptionList, Drawer, EmptyState, MenuButton, Select, StatusDot, Tag, type MenuEntry } from '@xdev-asia/ui';
import { useAgents, useDraft, useNow } from './agents-data';
import { asksOn, boardColumns, columnTitles, holdsBack, messageWords, projectName, reportTitle, shortName, span, stateLine, taskSince, textProblem, typedDraft, unsent, waitingHint } from './agents-view';
import type { AgentTask, PublicAgent, PublicProject } from './api-types';
import { messageOf, notify } from './common';

/** What a card or the details of a task ask for; the page that shows them opens the dialogs. */
export interface TaskActions {
  open: (task: AgentTask, reply?: boolean) => void;
  assign: (task: AgentTask) => void;
  drop: (task: AgentTask) => void;
  done: (task: AgentTask) => void;
  /** Shows the agent with its terminal, where a question is answered. Undefined where that is already on the screen. */
  openAgent?: (agent: string) => void;
}

/** What was sent once can be answered, also when it is closed: a reply opens it again. */
const canReply = (task: AgentTask, agent: PublicAgent | undefined): agent is PublicAgent => task.column !== 'todo' && !!agent;

function menuOf(task: AgentTask, agent: PublicAgent | undefined, actions: TaskActions): MenuEntry[] {
  return [
    { label: 'Show details', onSelect: () => actions.open(task) },
    ...(canReply(task, agent) ? [{ label: 'Reply…', onSelect: () => actions.open(task, true) }] : []),
    ...(task.column === 'todo' ? [{ label: task.agent ? 'Give to another agent…' : 'Assign…', onSelect: () => actions.assign(task) }] : []),
    ...(task.column === 'done' ? [] : [
      { label: 'Mark as done', onSelect: () => actions.done(task) },
      { type: 'separator' } as const,
      { label: 'Drop…', danger: true, onSelect: () => actions.drop(task) }
    ])
  ];
}

/** Buttons inside a card must not open it too. It is no control itself: it only keeps their clicks from the card. */
function CardButtons({ children }: { children: ReactNode }): ReactNode {
  return <span role="presentation" className="app-card-buttons" onClick={event => event.stopPropagation()}>{children}</span>;
}

/** One task: who has it, what the agent said last, what became of the last message, and the next step for the person. */
export function TaskCard({ task, projects, showProject, actions }: { task: AgentTask; projects: readonly PublicProject[]; showProject?: boolean; actions: TaskActions }): ReactNode {
  const { agents, tasks } = useAgents();
  const now = useNow();
  const agent = agents.find(item => item.id === task.agent), name = agent?.name ?? 'the agent';
  const last = task.messages[task.messages.length - 1], words = last && messageWords(last.state, name, { waits: agent && waitingHint(agent), blocks: holdsBack(task) });
  // Not the question of another task: this one may be blocked and wait for a reply.
  const asks = !!agent && asksOn(task, agent, tasks);
  const since = taskSince(task, agent, tasks), time = since === undefined ? undefined : span(now - since) + (task.column === 'todo' ? ' old' : task.column === 'done' ? ' ago' : '');
  // A message that did not arrive needs an answer in every column; the column itself is the daemon's word, whatever was clicked before.
  const answer = canReply(task, agent) && (holdsBack(task) || task.column === 'check' || (task.column === 'needs' && !asks));
  const facts = [
    actions.openAgent && (agent?.name ?? (task.column === 'todo' ? 'Nobody yet' : undefined)), showProject && projectName(task.project, projects), time
  ].filter(Boolean).join(' · ');
  return (
    <BoardCard
      title={task.title} data-focus-key={`task:${task.id}`} tone={task.column === 'needs' ? 'need' : undefined} onOpen={() => actions.open(task)}
      menu={<MenuButton variant="icon" align="end" label={`More for ${task.title}`} items={menuOf(task, agent, actions)} />}
      meta={(
        <span className="app-card">
          <span>{facts}</span>
          {asks ? <span className="app-text app-clamp app-strong">{agent.status.detail || stateLine(agent, now).word}</span> : null}
          {!asks && task.report && task.column !== 'todo' ? (
            <span className="app-card-report">
              <span className="app-strong">{reportTitle(task.report.kind, agent?.name)}</span>
              <span className="app-text app-clamp">{task.report.text}</span>
            </span>
          ) : null}
          {words && task.column !== 'todo' && task.column !== 'done' && last.state !== 'delivered' ? (
            <span className="app-card-message" data-trouble={words.trouble ? '' : undefined}>
              <StatusDot tone={words.trouble ? 'danger' : 'neutral'} label={words.label} />{words.hint ? <span className="app-small">{words.hint}</span> : null}
            </span>
          ) : null}
          {answer || (asks && actions.openAgent) || (task.column === 'todo' && !task.agent) ? (
            <CardButtons>
              {task.column === 'todo' ? <Button size="sm" aria-label={`Assign ${task.title}`} onClick={() => actions.assign(task)}>Assign</Button> : null}
              {asks && actions.openAgent ? <Button size="sm" icon="terminal" aria-label={`Open the terminal of ${name}`} onClick={() => actions.openAgent?.(agent.id)}>Open terminal</Button> : null}
              {answer ? <Button size="sm" aria-label={`Reply on ${task.title}`} onClick={() => actions.open(task, true)}>Reply</Button> : null}
              {task.column === 'check' ? <Button size="sm" aria-label={`Done: ${task.title}`} onClick={() => actions.done(task)}>Done</Button> : null}
            </CardButtons>
          ) : null}
        </span>
      )}
      tags={task.by.kind === 'agent' || task.dropped ? (
        <>
          {task.by.kind === 'agent' ? <Tag>{`from ${shortName(task.by.name)}`}</Tag> : null}
          {task.dropped ? <Tag>Dropped</Tag> : null}
        </>
      ) : undefined}
    />
  );
}

/**
 * The field for a message; the text stays when it was not sent, and while the person looks elsewhere. `target`: the task (null: a new one)
 * that a message is for when it is begun now; it is kept with the text. `onSend` answers with the task that what follows is for.
 */
export function MessageField({ draft: key, label, placeholder, focus, target, onSend }: {
  draft: string; label: string; placeholder: string; focus?: boolean; target?: string | null; onSend: (text: string) => Promise<string | null | undefined>;
}): ReactNode {
  const { drafts } = useAgents();
  const { text } = useDraft(key);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const box = useRef<HTMLDivElement>(null);
  const tooLong = text.trim() ? textProblem(text) : undefined;
  // After the panel around it has taken the focus for its first control.
  useEffect(() => { if (focus) { const frame = requestAnimationFrame(() => box.current?.querySelector('textarea')?.focus()); return () => cancelAnimationFrame(frame); } }, [focus]);
  const change = (value: string): void => drafts.set(key, typedDraft(drafts.get(key), value, target));
  async function send(): Promise<void> {
    if (busy.current || tooLong) return;
    busy.current = true;
    setError('');
    try {
      const next = await onSend(text);
      // The person may have typed on, and the field may be another one by now.
      drafts.set(key, { text: unsent(drafts.get(key).text, text), target: next });
    } catch (failure) { setError(messageOf(failure)); } finally { busy.current = false; }
  }
  return (
    <div className="app-message" ref={box}>
      <Composer value={text} onChange={change} onSend={() => { void send(); }} placeholder={placeholder} labels={{ input: label }} />
      {tooLong || error ? <div className="app-message-error"><Banner tone="danger" title={tooLong ? 'This text is too long' : 'The message was not sent'}>{tooLong ?? error}</Banner></div> : null}
    </div>
  );
}

/** Everything of one task: its text, what the agent reported, each message with what became of it, and a reply. */
export function TaskDrawer({ task, reply, projects, actions, onClose }: { task: AgentTask; reply?: boolean; projects: readonly PublicProject[]; actions: TaskActions; onClose: () => void }): ReactNode {
  const { agents, tasks, send } = useAgents();
  const now = useNow();
  const agent = agents.find(item => item.id === task.agent), name = agent?.name ?? 'the agent';
  const column = task.dropped ? 'Dropped' : columnTitles.find(item => item.id === task.column)?.title ?? task.column;
  const since = task.column === 'todo' ? undefined : taskSince(task, agent, tasks);
  const facts = [
    { term: 'State', value: since === undefined ? column : task.column === 'done' ? `${column} ${span(now - since)} ago` : `${column} for ${span(now - since)}` },
    { term: 'Agent', value: agent ? `${agent.name} (${stateLine(agent, now).word.toLowerCase()})` : 'Nobody yet' },
    { term: 'Project', value: projectName(task.project, projects) },
    { term: 'From', value: task.by.kind === 'agent' ? `${task.by.name}, an agent` : 'You' },
    { term: 'Made', value: new Date(task.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) }
  ];
  return (
    <Drawer
      title={<span className="app-text">{task.title}</span>} size="wide" onClose={onClose}
      footer={task.column === 'done' ? undefined : (
        <>
          <Button variant="ghost" onClick={() => actions.drop(task)}>Drop…</Button>
          {task.column === 'todo' ? <Button onClick={() => actions.assign(task)}>{task.agent ? 'Give to another agent…' : 'Assign…'}</Button> : null}
          {agent && actions.openAgent ? <Button icon="terminal" onClick={() => actions.openAgent?.(agent.id)}>{`Open ${shortName(agent.name)}`}</Button> : null}
          <Button onClick={() => actions.done(task)}>Mark as done</Button>
        </>
      )}
    >
      <div className="app-stack">
        <DescriptionList items={facts} layout="columns" />
        <section className="app-part" aria-labelledby="task-text">
          <h3 id="task-text" className="app-strong">What to do</h3>
          <p className="app-text app-box">{task.text}</p>
        </section>
        {task.report ? (
          <section className="app-part" aria-labelledby="task-report">
            <h3 id="task-report" className="app-strong">{reportTitle(task.report.kind, agent?.name)}, {span(now - task.report.at)} ago</h3>
            <p className="app-text app-box">{task.report.text}</p>
          </section>
        ) : null}
        {task.messages.length ? (
          <section className="app-part" aria-labelledby="task-messages">
            <h3 id="task-messages" className="app-strong">Messages to {name}</h3>
            <ol className="app-messages">
              {task.messages.map((message, index) => {
                const words = messageWords(message.state, name, { waits: agent && waitingHint(agent), blocks: index === task.messages.length - 1 && holdsBack(task) });
                return (
                  <li key={message.id} className="app-part">
                    <p className="app-text">{index ? message.text : 'The task itself'}</p>
                    <span className="app-muted"><StatusDot tone={words.trouble ? 'danger' : message.state === 'delivered' ? 'ok' : 'neutral'} label={`${words.label}, ${span(now - message.at)} ago`} /></span>
                    {words.hint ? <span className="app-muted">{words.hint}</span> : null}
                  </li>
                );
              })}
            </ol>
          </section>
        ) : null}
        {canReply(task, agent) ? (
          <section className="app-part" aria-label="Reply">
            <MessageField
              draft={task.id} label={`Reply to ${name}`} placeholder={`Reply to ${name}…`} focus={reply}
              onSend={async text => { await send('/api/tasks/reply', { task: task.id, text: text.trim() }); notify('Reply given.'); return undefined; }}
            />
            {task.column === 'done' ? <p className="app-muted">A reply opens this task again.</p> : null}
          </section>
        ) : null}
      </div>
    </Drawer>
  );
}

/** How many closed tasks are drawn at first: there can be a thousand. */
const doneShown = 20;

export function TasksTab({ projects, project, onProject, actions, onNewTask }: {
  projects: readonly PublicProject[]; project: string; onProject: (project: string) => void; actions: TaskActions; onNewTask: () => void;
}): ReactNode {
  const { tasks, agents } = useAgents();
  const [shown, setShown] = useState(doneShown);
  const paths = [...new Set([...projects.map(item => item.path), ...agents.map(item => item.project), ...tasks.map(item => item.project)])];
  const chosen = paths.includes(project) ? project : '';
  const columns = boardColumns(tasks, chosen || undefined);
  if (!tasks.length) {
    return (
      <EmptyState
        size="center" icon="board" title="No tasks yet" hint="Give an agent something to do. It gets the next task by itself when it is idle, and you check what it did."
        actions={<Button variant="primary" icon="plus" onClick={onNewTask}>Create a task</Button>}
      />
    );
  }
  return (
    <div className="app-stack">
      {paths.length > 1 ? (
        <div className="app-filter">
          <Select
            size="sm" label="Project" hideLabel icon="folder" value={chosen} onChange={event => onProject(event.target.value)}
            options={[{ value: '', label: 'All projects' }, ...paths.map(path => ({ value: path, label: projectName(path, projects) }))]}
          />
        </div>
      ) : null}
      <div className="app-board">
        <Board aria-label="Tasks">
          {columns.map(column => (
            <BoardColumn key={column.id} title={column.title} count={column.tasks.length} data-column={column.id}>
              {(column.id === 'done' ? column.tasks.slice(0, shown) : column.tasks).map(task => <TaskCard key={task.id} task={task} projects={projects} showProject={!chosen && paths.length > 1} actions={actions} />)}
              {column.tasks.length ? null : <p role="listitem" className="app-muted app-column-empty">{column.empty}</p>}
              {column.id === 'done' && column.tasks.length > shown ? (
                <div role="listitem"><Button size="sm" variant="ghost" onClick={() => setShown(value => value + doneShown)}>Show {Math.min(doneShown, column.tasks.length - shown)} more</Button></div>
              ) : null}
            </BoardColumn>
          ))}
        </Board>
      </div>
    </div>
  );
}

/** The tasks of one agent beside its terminal: the open ones by column, then the closed ones, folded. */
export function AgentTasks({ agent, projects, actions }: { agent: PublicAgent; projects: readonly PublicProject[]; actions: TaskActions }): ReactNode {
  const { tasks } = useAgents();
  const [closed, setClosed] = useState(false);
  const columns = boardColumns(tasks.filter(task => task.agent === agent.id)).filter(column => column.tasks.length);
  // What needs the person first, as in the list of agents.
  const order = ['needs', 'doing', 'check', 'todo', 'done'];
  columns.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  if (!columns.length) return <EmptyState title="No tasks yet" hint={`A message to ${agent.name} makes its first one.`} />;
  return (
    <div className="app-stack app-agent-tasks">
      {columns.map(column => {
        const folded = column.id === 'done' && !closed;
        return (
          <section key={column.id} className="app-part" aria-labelledby={`own-${column.id}`}>
            <h3 id={`own-${column.id}`} className="app-strong">{column.title} <span className="app-count">{column.tasks.length}</span></h3>
            {folded ? <div><Button size="sm" variant="ghost" onClick={() => setClosed(true)}>Show closed tasks</Button></div> : (
              <div role="list" aria-labelledby={`own-${column.id}`} className="app-part">
                {column.tasks.slice(0, column.id === 'done' ? doneShown : undefined).map(task => <TaskCard key={task.id} task={task} projects={projects} actions={actions} />)}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
