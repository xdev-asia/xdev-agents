import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Badge, Banner, Button, EmptyState, List, Meter, PageHeader, Tabs, Tag } from '@xdev-asia/ui';
import { AgentMenu, AgentStateText, type AgentActions } from './AgentParts';
import { AgentView } from './AgentView';
import { useAgents, useNow } from './agents-data';
import { agentDetail, agentState, fullestWindow, groupAgents, needing, projectName, startProblem, stopQuestion, type ShownAgent } from './agents-view';
import { AssignDialog, DropTaskDialog, NewAgentDialog, NewTaskDialog, RemoveAgentDialog, RenameAgentDialog, TrustDialog } from './AgentDialogs';
import type { AccountsAnswer, AgentTask, ProjectsAnswer, PublicAgent, PublicProject } from './api-types';
import { ConfirmDialog, Loaded, LoadProblem, messageOf, notify, useApi, useLoad, type ConfirmRequest } from './common';
import { focusItem, useKeepFocus } from './focus';
import { TaskDrawer, TasksTab, type TaskActions } from './TasksTab';
import type { EventsListener } from './TerminalsPage';

/** What the page shows; it is kept while the person looks at another page. */
export interface AgentsPlace {
  tab: 'agents' | 'tasks';
  /** The agent that is open. */
  agent?: string;
  /** The project the tasks are shown for; empty for all. */
  project: string;
}

export interface AgentsPageProps {
  place: AgentsPlace;
  onPlace: (place: AgentsPlace) => void;
  /** The daemon's `events` channel; returns the function that stops listening. */
  subscribe: (listener: EventsListener) => () => void;
  onOpenPage: (page: 'accounts' | 'projects') => void;
}

function AgentRow({ agent, actions, onOpen }: { agent: ShownAgent; actions: AgentActions; onOpen: () => void }): ReactNode {
  const { tasks } = useAgents();
  const bar = fullestWindow(agent.quota, useNow());
  const stopped = agentState(agent) === 'stopped', problem = stopped ? startProblem(agent, actions.projects) : undefined;
  const detail = problem?.text ?? agentDetail(agent, tasks);
  return (
    <li className="app-row" data-focus-key={`agent:${agent.id}`}>
      <div className="app-cell">
        <span className="app-tags">
          <span className="app-row-title app-path">{agent.name}</span>
          {agent.leader ? <Tag>Leader</Tag> : null}
          {agent.bypass ? <Tag tone="warn">Bypass</Tag> : null}
          {agent.toolsLost && !stopped ? <Tag tone="warn">Stop and start once</Tag> : null}
        </span>
        <span className="app-muted app-path">{projectName(agent.project, actions.projects)}{agent.worktree ? <> · <span className="app-mono">{agent.worktree.branch}</span></> : ' · project folder'}</span>
      </div>
      <div className="app-cell app-row-state">
        <AgentStateText agent={agent} />
        {detail ? <span className="app-text app-clamp app-row-detail">{detail}</span> : null}
      </div>
      <div className="app-cell app-row-account">
        <span className="app-path">{agent.accountName ?? 'Account removed'}</span>
        {bar ? <Meter label={bar.label} value={bar.used} tone={bar.tone} /> : null}
      </div>
      <div className="app-row-actions">
        {stopped ? <Button size="sm" icon="play" aria-label={`Start ${agent.name}`} busy={actions.busy(agent)} disabled={problem?.kind === 'other'} onClick={() => actions.start(agent)}>Start</Button> : null}
        <Button size="sm" aria-label={`Open ${agent.name}`} onClick={onOpen}>Open</Button>
        <AgentMenu agent={agent} actions={actions} />
      </div>
    </li>
  );
}

function AgentList({ actions, onOpen }: { actions: AgentActions; onOpen: (agent: string) => void }): ReactNode {
  const { agents } = useAgents();
  return (
    <div className="app-stack app-groups">
      {groupAgents(agents).map(group => (
        <section key={group.state} aria-labelledby={`agents-${group.state}`} data-state={group.state} className="app-part">
          <h2 id={`agents-${group.state}`} className="app-group">{group.title} <Badge tone={group.state === 'needs' ? 'warn' : 'neutral'}>{group.agents.length}</Badge></h2>
          <List className="app-rows" gap={0}>{group.agents.map(agent => <AgentRow key={agent.id} agent={agent} actions={actions} onOpen={() => onOpen(agent.id)} />)}</List>
        </section>
      ))}
    </div>
  );
}

type OpenDialog =
  | { kind: 'newAgent' }
  | { kind: 'newTask'; agent?: PublicAgent }
  | { kind: 'rename' | 'remove'; agent: PublicAgent }
  | { kind: 'trust'; agent: PublicAgent; project: PublicProject }
  | { kind: 'assign' | 'drop'; task: AgentTask }
  | { kind: 'confirm'; request: ConfirmRequest };

export function AgentsPage({ place, onPlace, subscribe, onOpenPage }: AgentsPageProps): ReactNode {
  const api = useApi();
  const data = useAgents();
  const { agents, tasks, send } = data;
  const projects = useLoad(() => api.get<ProjectsAnswer>('/api/projects'), []);
  const accounts = useLoad(() => api.get<AccountsAnswer>('/api/accounts'), []);
  const [dialog, setDialog] = useState<OpenDialog>();
  const [shown, setShown] = useState<{ task: string; reply?: boolean }>();
  const [problem, setProblem] = useState<{ title: string; text: string }>();
  const [working, setWorking] = useState<ReadonlySet<string>>(new Set());
  const root = useRef<HTMLDivElement>(null);
  const cameFrom = useRef<string>(undefined);
  useKeepFocus(root);

  const projectList = projects.state.status === 'ready' ? projects.state.data.projects : undefined;
  const accountList = accounts.state.status === 'ready' ? accounts.state.data.accounts : undefined;
  const opened = agents.find(agent => agent.id === place.agent);
  const shownTask = tasks.find(task => task.id === shown?.task);

  // Back in the list, the keyboard goes on at the agent it came from.
  useEffect(() => {
    if (opened || cameFrom.current === undefined || !root.current) return;
    focusItem(root.current, `agent:${cameFrom.current}`, `Open ${agents.find(agent => agent.id === cameFrom.current)?.name}`);
    cameFrom.current = undefined;
  }, [opened, agents]);

  async function attempt(title: string, request: () => Promise<void>, agent?: PublicAgent): Promise<void> {
    setProblem(undefined);
    if (agent) setWorking(current => new Set(current).add(agent.id));
    try { await request(); } catch (failure) { setProblem({ title, text: messageOf(failure) }); } finally {
      if (agent) setWorking(current => { const next = new Set(current); next.delete(agent.id); return next; });
    }
  }
  const start = (agent: PublicAgent) => attempt(`${agent.name} did not start`, async () => { await send('/api/agents/start', { agent: agent.id }); }, agent);
  const stop = (agent: PublicAgent) => attempt(`${agent.name} was not stopped`, async () => { await send('/api/agents/stop', { agent: agent.id }); }, agent);

  const actions: AgentActions = {
    projects: projectList,
    busy: agent => working.has(agent.id),
    start(agent) {
      const project = projectList?.find(item => item.path === agent.project);
      if (project && startProblem(agent, projectList)?.kind === 'trust') setDialog({ kind: 'trust', agent, project });
      else void start(agent);
    },
    stop(agent) {
      const question = stopQuestion(agent);
      if (!question) { void stop(agent); return; }
      setDialog({
        kind: 'confirm', request: {
          title: `Stop ${agent.name}?`, confirmLabel: 'Stop agent', danger: true,
          body: <p>{question}</p>,
          run: async () => { await send('/api/agents/stop', { agent: agent.id }); }
        }
      });
    },
    rename: agent => setDialog({ kind: 'rename', agent }),
    remove: agent => setDialog({ kind: 'remove', agent }),
    newTask: agent => setDialog({ kind: 'newTask', agent }),
    lead: agent => {
      void attempt(`${agent.name} was not changed`, async () => {
        await send('/api/agents/change', { agent: agent.id, leader: !agent.leader });
        notify(agent.leader ? `${agent.name} no longer leads.` : `${agent.name} may now give tasks to the agents of ${projectName(agent.project, projectList)}.`);
      });
    }
  };

  const open = (agent: string) => { setProblem(undefined); setShown(undefined); onPlace({ ...place, agent }); };
  const taskActions: TaskActions = {
    open: (task, reply) => setShown({ task: task.id, reply }),
    assign: task => setDialog({ kind: 'assign', task }),
    drop: task => setDialog({ kind: 'drop', task }),
    done: task => {
      void attempt(`“${task.title}” was not closed`, async () => {
        await send('/api/tasks/close', { task: task.id });
        setShown(undefined);
        notify('Task done.');
      });
    },
    ...(opened ? {} : { openAgent: open })
  };

  /** The answer of the trust counts at once; the list may take longer, or not come. */
  function trusted(project: PublicProject): void {
    if (projects.state.status === 'ready') projects.set({ ...projects.state.data, projects: projects.state.data.projects.map(item => (item.path === project.path ? project : item)) });
    projects.reload();
  }

  const close = () => setDialog(undefined);
  const waiting = needing(agents).length, checks = tasks.filter(task => task.column === 'needs' || task.column === 'check').length;
  const firstRun = data.status === 'ready' && !agents.length;

  return (
    <div className="app-agents" ref={root}>
      {opened ? (
        <>
          <LoadProblem state={data} reload={data.reload} what="agents" />
          <LoadProblem state={projects.state} reload={projects.reload} what="projects" />
          {problem ? <ProblemBanner problem={problem} onClose={() => setProblem(undefined)} /> : null}
          <AgentView
            key={opened.id} agent={opened} projects={projectList} actions={actions} taskActions={taskActions} subscribe={subscribe}
            onOpen={open} onBack={() => { cameFrom.current = opened.id; setProblem(undefined); onPlace({ ...place, agent: undefined }); }}
          />
        </>
      ) : (
        <>
          <PageHeader
            title="Agents"
            description="What every agent does now, and the tasks you give them."
            actions={(
              <>
                <Button icon="agents" disabled={!projectList || !accountList} onClick={() => setDialog({ kind: 'newAgent' })}>New agent</Button>
                <Button variant={firstRun || (place.tab === 'tasks' && !tasks.length) ? 'secondary' : 'primary'} icon="plus" disabled={!agents.length} onClick={() => setDialog({ kind: 'newTask' })}>New task</Button>
              </>
            )}
          />
          <div className="app-stack">
            {data.status === 'ready' ? <LoadProblem state={data} reload={data.reload} what="agents" /> : null}
            <LoadProblem state={projects.state} reload={projects.reload} what="projects" />
            <LoadProblem state={accounts.state} reload={accounts.reload} what="accounts" />
            {problem ? <ProblemBanner problem={problem} onClose={() => setProblem(undefined)} /> : null}
            <Tabs
              label="Agents and tasks" idPrefix="agents" value={place.tab} onChange={tab => onPlace({ ...place, tab: tab as AgentsPlace['tab'] })}
              items={[{ id: 'agents', label: 'Agents', ...(waiting ? { badge: waiting } : {}) }, { id: 'tasks', label: 'Tasks', ...(checks ? { badge: checks } : {}) }]}
            />
            <div role="tabpanel" id={`agents-panel-${place.tab}`} aria-labelledby={`agents-tab-${place.tab}`}>
              <Loaded state={data.status === 'ready' ? { status: 'ready', data } : data.status === 'error' ? { status: 'error', message: data.message ?? '' } : { status: 'loading' }} reload={data.reload} what="agents">
                {() => (place.tab === 'tasks' ? (
                  <TasksTab projects={projectList ?? []} project={place.project} onProject={project => onPlace({ ...place, project })} actions={taskActions} onNewTask={() => setDialog({ kind: 'newTask' })} />
                ) : agents.length ? <AgentList actions={actions} onOpen={open} /> : (
                  <FirstRun accounts={accountList?.length} projects={projectList?.length} onNewAgent={() => setDialog({ kind: 'newAgent' })} onOpenPage={onOpenPage} />
                ))}
              </Loaded>
            </div>
          </div>
        </>
      )}
      {shown && shownTask ? <TaskDrawer key={shownTask.id} task={shownTask} reply={shown.reply} projects={projectList ?? []} actions={taskActions} onClose={() => setShown(undefined)} /> : null}
      {dialog?.kind === 'newAgent' && projectList && accountList ? (
        <NewAgentDialog
          accounts={accountList} projects={projectList} onClose={close} onTrusted={trusted} onOpenPage={onOpenPage}
          onNotStarted={(agent, reason) => setProblem({ title: `${agent.name} was made but did not start`, text: reason })}
        />
      ) : null}
      {dialog?.kind === 'newTask' ? <NewTaskDialog projects={projectList ?? []} project={dialog.agent?.project ?? (place.project || undefined)} agent={dialog.agent?.id} onClose={close} /> : null}
      {dialog?.kind === 'rename' ? <RenameAgentDialog agent={dialog.agent} onClose={close} /> : null}
      {dialog?.kind === 'remove' ? <RemoveAgentDialog agent={dialog.agent} tasks={tasks} onClose={close} /> : null}
      {dialog?.kind === 'trust' ? (
        <TrustDialog project={dialog.project} confirmLabel="Trust and start" onClose={close} onTrusted={project => { trusted(project); close(); void start(dialog.agent); }} />
      ) : null}
      {dialog?.kind === 'assign' ? <AssignDialog task={dialog.task} onClose={close} /> : null}
      {dialog?.kind === 'drop' ? <DropTaskDialog task={dialog.task} onClose={close} /> : null}
      {dialog?.kind === 'confirm' ? <ConfirmDialog request={dialog.request} onClose={close} /> : null}
    </div>
  );
}

function ProblemBanner({ problem, onClose }: { problem: { title: string; text: string }; onClose: () => void }): ReactNode {
  return <Banner tone="danger" title={problem.title} action={<Button size="sm" onClick={onClose}>Dismiss</Button>}>{problem.text}</Banner>;
}

/** The way to the first agent; each step has its button when its turn comes. While accounts or projects are not read, nothing is said of them. */
function FirstRun({ accounts, projects, onNewAgent, onOpenPage }: { accounts?: number; projects?: number; onNewAgent: () => void; onOpenPage: (page: 'accounts' | 'projects') => void }): ReactNode {
  if (accounts === undefined || projects === undefined) return <EmptyState size="center" icon="agents" title="No agents yet" hint="An agent is a coding CLI that works in one of your projects." />;
  return (
    <EmptyState
      size="center" icon="agents" title="No agents yet" hint="An agent is a coding CLI that works in one of your projects. Three steps lead to the first one."
      steps={[{ label: 'Add an account and sign in with it', done: !!accounts }, { label: 'Add a project and trust it', done: !!projects }, { label: 'Make an agent' }]}
      actions={!accounts ? <Button variant="primary" icon="accounts" onClick={() => onOpenPage('accounts')}>Go to Accounts</Button>
        : !projects ? <Button variant="primary" icon="folder" onClick={() => onOpenPage('projects')}>Go to Projects</Button>
          : <Button variant="primary" icon="plus" onClick={onNewAgent}>Make an agent</Button>}
    />
  );
}
