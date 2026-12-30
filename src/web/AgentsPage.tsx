import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Badge, Banner, Button, EmptyState, List, Meter, PageHeader, Spinner, Tabs, Tag } from '@xdev-asia/ui';
import { AgentMenu, AgentStateText, type AgentActions } from './AgentParts';
import { AgentView } from './AgentView';
import { useAgents, useNow } from './agents-data';
import { agentDetail, agentState, fullestWindow, groupAgents, needing, noTasksReason, projectName, startProblem, stopQuestion, type ShownAgent } from './agents-view';
import { AssignDialog, DropTaskDialog, NewAgentDialog, NewTaskDialog, newTask, RemoveAgentDialog, RenameAgentDialog, TrustDialog } from './AgentDialogs';
import type { AgentTask, ProjectsAnswer, PublicAccount, PublicAgent, PublicProject, RunKind } from './api-types';
import { ConfirmDialog, Loaded, LoadProblem, messageOf, notify, ProblemBanner, useApi, useLoad, type ConfirmRequest } from './common';
import { focusItem, useKeepFocus } from './focus';
import { ModelDialog } from './ModelParts';
import { NotifyMe } from './NotifyMe';
import { OutputDialog } from './RunParts';
import { setupState } from './runs-view';
import { useAccounts } from './SignIn';
import { StartForm, startProblemTitle, useStart } from './StartForm';
import { TaskDrawer, TasksTab, type TaskActions } from './TasksTab';
import type { EventsListener } from './TerminalsPage';

/** What the page shows; it is kept while the person looks at another page. */
export interface AgentsPlace {
  tab: 'agents' | 'tasks';
  /** The agent that is open. */
  agent?: string;
  /** The project the tasks are shown for; empty for all. */
  project: string;
  /** Set by a notification that was clicked, once: its task opens over the agent, and what was open there closes. */
  show?: { task?: string };
}

export interface AgentsPageProps {
  place: AgentsPlace;
  onPlace: (place: AgentsPlace) => void;
  /** The daemon's `events` channel; returns the function that stops listening. */
  subscribe: (listener: EventsListener) => () => void;
  onOpenPage: (page: 'accounts' | 'projects') => void;
  onOpenTerminal: (terminal: string) => void;
}

function AgentRow({ agent, actions, onOpen }: { agent: ShownAgent; actions: AgentActions; onOpen: () => void }): ReactNode {
  const { tasks } = useAgents();
  const bar = fullestWindow(agent.quota, useNow());
  const setup = agentState(agent) === 'stopped' ? setupState(agent) : undefined, stopped = agentState(agent) === 'stopped' && setup !== 'runs';
  const problem = stopped ? startProblem(agent, actions.projects) : undefined, start = setup === 'failed' ? 'Try again' : 'Start';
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
        {stopped ? <Button size="sm" icon="play" aria-label={setup === 'failed' ? `Try again: ${agent.name}` : `Start ${agent.name}`} busy={actions.busy(agent)} disabled={problem?.kind === 'other'} onClick={() => actions.start(agent)}>{start}</Button> : null}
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

/** The list with this item, in the place of the one it replaces. */
function put<T>(items: readonly T[], item: T, key: (item: T) => string): T[] {
  return items.some(old => key(old) === key(item)) ? items.map(old => (key(old) === key(item) ? item : old)) : [...items, item];
}

type OpenDialog =
  | { kind: 'newAgent' }
  | { kind: 'newTask'; agent?: PublicAgent }
  | { kind: 'rename' | 'remove' | 'model'; agent: PublicAgent }
  | { kind: 'output'; agent: PublicAgent; of: RunKind }
  | { kind: 'trust'; agent: PublicAgent; project: PublicProject; anyway?: boolean }
  | { kind: 'assign' | 'drop'; task: AgentTask }
  | { kind: 'confirm'; request: ConfirmRequest };

export function AgentsPage({ place, onPlace, subscribe, onOpenPage, onOpenTerminal }: AgentsPageProps): ReactNode {
  const api = useApi();
  const data = useAgents();
  const { agents, tasks, send, drafts, start: form } = data;
  const begun = useStart();
  const projects = useLoad(() => api.get<ProjectsAnswer>('/api/projects'), []);
  const accounts = useAccounts(subscribe);
  const [dialog, setDialog] = useState<OpenDialog>();
  const [shown, setShown] = useState<{ task: string; reply?: boolean }>();
  const [problem, setProblem] = useState<{ title: string; text: string }>();
  /** What the daemon says about an agent that was made. */
  const [note, setNote] = useState<{ title: string; text: string }>();
  const [working, setWorking] = useState<ReadonlySet<string>>(new Set());
  const root = useRef<HTMLDivElement>(null);
  const cameFrom = useRef<string>(undefined);
  useKeepFocus(root);

  const projectList = projects.state.status === 'ready' ? projects.state.data.projects : undefined;
  const accountList = accounts.state.status === 'ready' ? accounts.state.data.accounts : undefined;
  const opened = agents.find(agent => agent.id === place.agent);
  const shownTask = tasks.find(task => task.id === shown?.task);

  useEffect(() => {
    if (!place.show) return;
    setProblem(undefined);
    setShown(place.show.task === undefined ? undefined : { task: place.show.task });
    onPlace({ ...place, show: undefined });
  }, [place, onPlace]);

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
  const start = (agent: PublicAgent, anyway?: boolean) => attempt(`${agent.name} did not start`, async () => { await send('/api/agents/start', { agent: agent.id, ...(anyway ? { anyway } : {}) }); }, agent);
  const stop = (agent: PublicAgent) => attempt(`${agent.name} was not stopped`, async () => { await send('/api/agents/stop', { agent: agent.id }); }, agent);

  const actions: AgentActions = {
    projects: projectList, projectsChanged: projects.reload,
    busy: agent => working.has(agent.id),
    start(agent, anyway) {
      const project = projectList?.find(item => item.path === agent.project);
      if (project && startProblem(agent, projectList)?.kind === 'trust') setDialog({ kind: 'trust', agent, project, anyway });
      else void start(agent, anyway);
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
    model: agent => setDialog({ kind: 'model', agent }),
    output: (agent, of) => setDialog({ kind: 'output', agent, of }),
    setUp(agent) {
      const commands = projectList?.find(item => item.path === agent.project)?.commands?.setup ?? [];
      setDialog({
        kind: 'confirm', request: {
          title: `Run the set-up of ${agent.name} again?`, confirmLabel: 'Run set-up',
          body: (
            <>
              <p>These commands run in its worktree, one after the other. {agent.name} is not started after them.</p>
              <ul className="app-run">{commands.map((command, index) => <li key={index}><span className="app-mono app-text">{command}</span></li>)}</ul>
            </>
          ),
          run: async () => { await send('/api/agents/setup', { agent: agent.id }); }
        }
      });
    },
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

  /** What a request answered with counts at once; the list may take longer, or not come. */
  function hasProject(project: PublicProject): void {
    if (projects.state.status === 'ready') projects.set({ ...projects.state.data, projects: put(projects.state.data.projects, project, item => item.path) });
    projects.reload();
  }
  function hasAccount(account: PublicAccount): void {
    if (accounts.state.status === 'ready') accounts.set({ accounts: put(accounts.state.data.accounts, account, item => item.id) });
    accounts.reload();
  }

  function made(agent: PublicAgent, worktree: boolean, text?: string): void {
    notify(`${agent.name} was made.`, 'ok', worktree && !agent.worktree ? `${projectName(agent.project, projectList)} is not a git repository, so it works in the project's folder.` : undefined);
    if (text) setNote({ title: `${agent.name} was made`, text });
  }

  /** The person goes on with this agent and not with the form: what is to be done goes into the message field of the agent. */
  function goOn(agent: PublicAgent): void {
    if (form.state.text.trim()) drafts.set(agent.id, { text: form.state.text, target: null });
    form.forget();
    open(agent.id);
  }

  const close = () => setDialog(undefined);
  const waiting = needing(agents).length, checks = tasks.filter(task => task.column === 'needs' || task.column === 'check').length;
  // An agent of the form alone does not end it: it may still need its start, or its task.
  const own = form.own(agents), forming = data.status === 'ready' && (begun.step !== undefined || agents.every(agent => agent === own));

  return (
    <div className="app-agents" ref={root}>
      {opened ? (
        <>
          <LoadProblem state={data} reload={data.reload} what="agents" />
          <LoadProblem state={projects.state} reload={projects.reload} what="projects" />
          {problem ? <ProblemBanner problem={problem} onClose={() => setProblem(undefined)} /> : null}
          {note ? <ProblemBanner tone="warn" problem={note} onClose={() => setNote(undefined)} /> : null}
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
                {agents.length ? <NotifyMe /> : null}
                <Button icon="agents" disabled={!projectList || !accountList} onClick={() => setDialog({ kind: 'newAgent' })}>New agent</Button>
                <Button variant={forming || (place.tab === 'tasks' && !tasks.length) ? 'secondary' : 'primary'} icon="plus" disabled={!agents.length} onClick={() => setDialog({ kind: 'newTask' })}>New task</Button>
              </>
            )}
          />
          <div className="app-stack">
            {data.status === 'ready' ? <LoadProblem state={data} reload={data.reload} what="agents" /> : null}
            <LoadProblem state={projects.state} reload={projects.reload} what="projects" />
            <LoadProblem state={accounts.state} reload={accounts.reload} what="accounts" />
            {problem ? <ProblemBanner problem={problem} onClose={() => setProblem(undefined)} /> : null}
            {note ? <ProblemBanner tone="warn" problem={note} onClose={() => setNote(undefined)} /> : null}
            {/* Somebody made another agent meanwhile, so the list is shown; what was typed waits in the New task dialog. */}
            {!forming && begun.problem ? (
              <ProblemBanner problem={{ title: startProblemTitle(begun.problem), text: begun.problem.text }} onClose={() => { drafts.set(newTask, { title: '', text: begun.text }); form.forget(); }} />
            ) : null}
            <Tabs
              label="Agents and tasks" idPrefix="agents" value={place.tab} onChange={tab => onPlace({ ...place, tab: tab as AgentsPlace['tab'] })}
              items={[{ id: 'agents', label: 'Agents', ...(waiting ? { badge: waiting } : {}) }, { id: 'tasks', label: 'Tasks', ...(checks ? { badge: checks } : {}) }]}
            />
            <div role="tabpanel" id={`agents-panel-${place.tab}`} aria-labelledby={`agents-tab-${place.tab}`}>
              <Loaded state={data.status === 'ready' ? { status: 'ready', data } : data.status === 'error' ? { status: 'error', message: data.message ?? '' } : { status: 'loading' }} reload={data.reload} what="agents">
                {() => (place.tab === 'tasks' ? (
                  <TasksTab projects={projectList ?? []} project={place.project} onProject={project => onPlace({ ...place, project })} actions={taskActions} onNewTask={() => setDialog({ kind: 'newTask' })} />
                ) : !forming ? <AgentList actions={actions} onOpen={open} /> : accounts.state.status === 'ready' && projectList ? (
                  <StartForm
                    accounts={accounts.state.data} projects={projectList}
                    onAccount={hasAccount} onProject={hasProject} onMade={(agent, text) => made(agent, true, text)}
                    onKept={(agent, { path, branch }) => setNote({ title: `The worktree of ${agent.name} is still there`, text: `It has changes or commits of its own, so nothing in it was deleted: ${path}, branch ${branch}.` })}
                    onStarted={agent => open(agent.id)} onFailed={() => { accounts.reload(); projects.reload(); }} onOpenAgent={goOn}
                    onMore={() => setDialog({ kind: 'newAgent' })} onOpenAccounts={() => onOpenPage('accounts')} onOpenTerminal={onOpenTerminal}
                  />
                ) : accounts.state.status === 'loading' || projects.state.status === 'loading' ? (
                  <div className="app-pane"><Spinner size="md" label="Loading accounts and projects" /></div>
                ) : <EmptyState size="center" icon="agents" title="No agents yet" hint="An agent is a coding CLI that works in one of your projects." />)}
              </Loaded>
            </div>
          </div>
        </>
      )}
      {shown && shownTask ? <TaskDrawer key={shownTask.id} task={shownTask} reply={shown.reply} projects={projectList ?? []} actions={taskActions} onClose={() => setShown(undefined)} /> : null}
      {dialog?.kind === 'newAgent' && projectList && accountList ? (
        <NewAgentDialog
          accounts={accountList} projects={projectList} onClose={close} onTrusted={hasProject} onOpenPage={onOpenPage}
          onMade={(agent, worktree, text) => { made(agent, worktree, text); if (forming && !noTasksReason(agent.provider) && begun.text.trim()) goOn(agent); }}
          onNotStarted={(agent, reason) => setProblem({ title: `${agent.name} was made but did not start`, text: reason })}
        />
      ) : null}
      {dialog?.kind === 'newTask' ? <NewTaskDialog projects={projectList ?? []} project={dialog.agent?.project ?? (place.project || undefined)} agent={dialog.agent?.id} onClose={close} /> : null}
      {dialog?.kind === 'rename' ? <RenameAgentDialog agent={dialog.agent} onClose={close} /> : null}
      {dialog?.kind === 'model' ? <ModelDialog agent={agents.find(agent => agent.id === dialog.agent.id) ?? dialog.agent} onClose={close} /> : null}
      {dialog?.kind === 'output' ? <OutputDialog agent={dialog.agent} kind={dialog.of} onClose={close} /> : null}
      {dialog?.kind === 'remove' ? <RemoveAgentDialog agent={dialog.agent} tasks={tasks} onClose={close} /> : null}
      {dialog?.kind === 'trust' ? (
        <TrustDialog project={dialog.project} confirmLabel="Trust and start" onClose={close} onTrusted={project => { hasProject(project); close(); void start(dialog.agent, dialog.anyway); }} />
      ) : null}
      {dialog?.kind === 'assign' ? <AssignDialog task={dialog.task} onClose={close} /> : null}
      {dialog?.kind === 'drop' ? <DropTaskDialog task={dialog.task} onClose={close} /> : null}
      {dialog?.kind === 'confirm' ? <ConfirmDialog request={dialog.request} onClose={close} /> : null}
    </div>
  );
}
