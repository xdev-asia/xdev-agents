import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Banner, Button, Checkbox, CopyButton, DescriptionList, Dialog, Field, FormDialog, Select, Textarea } from '@xdev-asia/ui';
import { limits } from '../daemon/agent-types';
import { useAgents, useDraft, useNow } from './agents-data';
import { agentsFor, count, noTasksReason, projectName, stateLine, textProblem } from './agents-view';
import { providers, type AgentAddedAnswer, type AgentRemovedAnswer, type AgentTask, type PublicAccount, type PublicAgent, type PublicProject, type TaskAnswer } from './api-types';
import { messageOf, notify, useApi } from './common';
import { useDialogFocus, useReturnFocus } from './focus';
import { ModelField } from './ModelParts';
import { chosenModel, modelChoice, modelProblem } from './runs-view';
import { trustBody } from './ProjectsPage';

const providerName = (id: string): string => providers.find(provider => provider.id === id)?.name ?? id;

/** Runs the request of a dialog: `busy` while it runs, and its error stays in the dialog. `run` answers false when it failed. */
export function useRequest(): { busy: boolean; error: string; run: (request: () => Promise<void>) => Promise<boolean> } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run(request: () => Promise<void>): Promise<boolean> {
    setBusy(true);
    setError('');
    try { await request(); return true; } catch (failure) { setError(messageOf(failure)); return false; } finally { setBusy(false); }
  }
  return { busy, error, run };
}

/** What a person agrees to when an agent starts for the first time in a project. */
export function TrustDialog({ project, confirmLabel = 'Trust project', cancelLabel, onTrusted, onClose }: {
  project: PublicProject; confirmLabel?: string; cancelLabel?: string; onTrusted: (project: PublicProject) => Promise<void> | void; onClose: () => void;
}): ReactNode {
  const api = useApi();
  const content = useRef<HTMLDivElement>(null);
  const { busy, error, run } = useRequest();
  useDialogFocus(content);
  return (
    <Dialog
      modal alert tone="danger" title={`Trust ${project.name}?`} confirmLabel={confirmLabel} cancelLabel={cancelLabel} busy={busy} onCancel={onClose}
      onConfirm={() => {
        void run(async () => {
          const { project: now } = await api.post<{ project: PublicProject }>('/api/projects/trust', { path: project.path, trusted: true });
          notify('Project trusted.');
          await onTrusted(now);
        });
      }}
    >
      <div className="app-stack" ref={content}>
        <p className="app-muted app-mono app-path">{project.path}</p>
        {trustBody(project)}
        {error ? <Banner tone="danger" title="The project was not trusted">{error}</Banner> : null}
      </div>
    </Dialog>
  );
}

export interface NewAgentProps {
  accounts: PublicAccount[];
  projects: PublicProject[];
  onClose: () => void;
  onTrusted: (project: PublicProject) => void;
  /** The agent is there. `worktree`: one was asked for. `note`: what the daemon says about it. */
  onMade: (agent: PublicAgent, worktree: boolean, note?: string) => void;
  /** It did not start. */
  onNotStarted: (agent: PublicAgent, reason: string) => void;
  onOpenPage: (page: 'accounts' | 'projects') => void;
}

export function NewAgentDialog({ accounts, projects, onClose, onTrusted, onMade, onNotStarted, onOpenPage }: NewAgentProps): ReactNode {
  const { send } = useAgents();
  const usable = projects.filter(project => !project.missing);
  const [step, setStep] = useState<'form' | 'trust' | 'bypass'>('form');
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState('');
  const [path, setPath] = useState((usable.find(project => project.trusted) ?? usable[0])?.path ?? '');
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? '');
  const [worktree, setWorktree] = useState(true);
  const [leader, setLeader] = useState(false);
  const [bypass, setBypass] = useState(false);
  const [model, setModel] = useState(() => modelChoice(undefined));
  const [tries, setTries] = useState(0);
  const { busy, error, run } = useRequest();
  const content = useRef<HTMLDivElement>(null);
  useReturnFocus();
  useDialogFocus(content);

  const project = usable.find(item => item.path === path), account = accounts.find(item => item.id === accountId);
  const trusted = !!project?.trusted, claude = account?.provider === 'claude';
  const cli = account ? providerName(account.provider) : 'The CLI';
  const wrongModel = claude ? modelProblem(model) : undefined;
  useEffect(() => { if (tries) content.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(); }, [tries]);

  async function create(): Promise<void> {
    const made = await run(async () => {
      const { agent, note } = await send<AgentAddedAnswer>('/api/agents/add', { name: name.trim(), account: accountId, project: path, worktree: worktree && trusted, leader: leader && claude, bypass: bypass && trusted, ...(claude ? { model: chosenModel(model) } : {}) });
      onMade(agent, worktree && trusted, note);
      if (trusted) await send('/api/agents/start', { agent: agent.id }).catch(failure => onNotStarted(agent, messageOf(failure)));
      onClose();
    });
    if (!made) setStep('form');
  }

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (!name.trim()) setNameError('Give the agent a name.');
    if (!name.trim() || wrongModel) { setTries(tries + 1); return; }
    if (bypass && trusted) setStep('bypass');
    else void create();
  }

  if (!accounts.length || !usable.length) {
    const page = accounts.length ? 'projects' : 'accounts';
    return (
      <Dialog modal title="New agent" confirmLabel={accounts.length ? 'Go to Projects' : 'Go to Accounts'} onConfirm={() => { onClose(); onOpenPage(page); }} onCancel={onClose}>
        {accounts.length ? 'An agent works in a project, and there is none yet. Add the folder of one first.' : 'An agent works with an account of a CLI, and there is none yet. Add one first.'}
      </Dialog>
    );
  }

  if (step === 'trust' && project) {
    return <TrustDialog project={project} cancelLabel="Back" onClose={() => setStep('form')} onTrusted={now => { onTrusted(now); setStep('form'); }} />;
  }

  if (step === 'bypass') {
    return (
      <Dialog
        modal alert tone="danger" title={`Let ${name.trim()} act without asking?`} confirmLabel="Create bypass agent" cancelLabel="Back"
        busy={busy} onConfirm={() => { void create(); }} onCancel={() => setStep('form')}
      >
        <div className="app-stack" ref={content}>
          <p>{cli} then changes files and runs commands in {project?.name} as {account?.name} without asking you first, for as long as this agent exists.</p>
          <p>A worktree does not limit this: its commands can reach everything on this computer that you can.</p>
        </div>
      </Dialog>
    );
  }

  return (
    <FormDialog
      title="New agent" submitLabel={trusted ? 'Create and start' : 'Create agent'} labels={{ saving: 'Creating…' }} busy={busy} onSubmit={submit} onCancel={onClose}
      error={error ? `The agent was not made. ${error}` : undefined}
    >
      <div className="app-stack" ref={content}>
        <Field
          label="Name" autoFocus autoComplete="off" maxLength={limits.name} value={name} placeholder="backend" error={nameError || undefined}
          onChange={event => { setName(event.target.value); setNameError(''); }} hint="What it works on, such as backend or docs."
        />
        <Select label="Project" value={path} onChange={event => setPath(event.target.value)} options={usable.map(item => ({ value: item.path, label: item.trusted ? item.name : `${item.name} (not trusted)` }))} />
        {project && !trusted ? (
          <Banner tone="warn" title={`${project.name} is not trusted yet`} action={<Button variant="secondary" disabled={busy} onClick={() => setStep('trust')}>Trust it…</Button>}>
            You can make the agent now. It then works in the folder of the project, without a worktree, and it starts only when the project is trusted.
          </Banner>
        ) : null}
        <Select label="Account" value={accountId} onChange={event => setAccountId(event.target.value)} hint={account ? noTasksReason(account.provider) : undefined}>
          {providers.map(provider => {
            const own = accounts.filter(item => item.provider === provider.id);
            return own.length ? <optgroup key={provider.id} label={provider.name}>{own.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</optgroup> : null;
          })}
        </Select>
        {claude ? <ModelField value={model} error={tries ? wrongModel : undefined} onChange={setModel} /> : null}
        <Checkbox
          label="A worktree of its own" checked={worktree && trusted} disabled={!trusted} onChange={event => setWorktree(event.target.checked)}
          hint={!trusted ? 'Only in a trusted project.' : worktree ? `In a git repository it works on a branch of its own, so agents do not overwrite each other. ${project?.commands?.setup.length ? 'The set-up commands of the project run there first.' : 'Dependencies are installed there again.'} Files that git ignores, such as .env, come along when a .worktreeinclude in the project names them.` : 'It works in the folder of the project, where other agents may write too.'}
        />
        <Checkbox
          label="Leader" checked={leader && claude} disabled={!claude} onChange={event => setLeader(event.target.checked)}
          hint={claude ? 'It may give tasks to the other agents of this project and close them.' : 'Only a Claude Code agent can lead.'}
        />
        <Checkbox
          label="Bypass permissions" checked={bypass && trusted} disabled={!trusted} onChange={event => setBypass(event.target.checked)}
          hint={trusted ? 'It acts without asking you first. You are asked once more.' : 'Only in a trusted project.'}
        />
      </div>
    </FormDialog>
  );
}

export function RenameAgentDialog({ agent, onClose }: { agent: PublicAgent; onClose: () => void }): ReactNode {
  const { send } = useAgents();
  const [name, setName] = useState(agent.name);
  const { busy, error, run } = useRequest();
  const content = useRef<HTMLDivElement>(null);
  useReturnFocus();
  useDialogFocus(content);
  return (
    <FormDialog
      title={`Rename ${agent.name}`} submitLabel="Rename" labels={{ saving: 'Renaming…' }} busy={busy} submitDisabled={!name.trim() || name.trim() === agent.name} onCancel={onClose}
      onSubmit={() => {
        void run(async () => {
          await send('/api/agents/change', { agent: agent.id, name: name.trim() });
          notify('Agent renamed.');
          onClose();
        });
      }}
    >
      <div ref={content}>
        <Field
          label="Name" autoFocus autoComplete="off" maxLength={limits.name} value={name} onChange={event => setName(event.target.value)} error={error || undefined}
          hint={agent.worktree ? 'Its branch and its folder keep their names.' : undefined}
        />
      </div>
    </FormDialog>
  );
}

/** Asks, removes, and then says where a worktree is that was kept. */
export function RemoveAgentDialog({ agent, tasks, onClose }: { agent: PublicAgent; tasks: readonly AgentTask[]; onClose: () => void }): ReactNode {
  const { send } = useAgents();
  const [kept, setKept] = useState<AgentRemovedAnswer['kept']>(undefined);
  const { busy, error, run } = useRequest();
  const content = useRef<HTMLDivElement>(null);
  // The agent leaves the list while the dialog still names it, and with it the tasks it had.
  const open = useRef(tasks.filter(task => task.agent === agent.id && task.column !== 'done').length).current;
  useDialogFocus(content);

  if (kept) {
    return (
      <Dialog modal title={`The worktree of ${agent.name} is still there`} onCancel={onClose} actions={<><CopyButton value={kept.path} labels={{ copy: 'Copy folder' }} /><Button variant="primary" onClick={onClose}>Close</Button></>}>
        <div className="app-stack" ref={content}>
          <p>{agent.name} was removed. Its worktree has changes or commits of its own, so nothing in it was deleted.</p>
          <DescriptionList items={[{ term: 'Folder', value: <span className="app-path">{kept.path}</span>, mono: true }, { term: 'Branch', value: <span className="app-path">{kept.branch}</span>, mono: true }]} />
        </div>
      </Dialog>
    );
  }
  return (
    <Dialog
      modal alert tone="danger" title={`Remove ${agent.name}?`} confirmLabel="Remove agent" busy={busy} onCancel={onClose}
      onConfirm={() => {
        void run(async () => {
          const answer = await send<AgentRemovedAnswer>('/api/agents/remove', { agent: agent.id });
          if (answer.kept) { setKept(answer.kept); return; }
          notify(`${agent.name} was removed.`);
          onClose();
        });
      }}
    >
      <div className="app-stack" ref={content}>
        <p>This closes its terminal, and its conversation cannot be continued here.{open ? ` Its ${count(open, 'open task')} ${open === 1 ? 'goes' : 'go'} back to To do without an agent.` : ''}</p>
        <p>{agent.worktree
          ? 'Its worktree is deleted when it holds nothing of its own. With changes or commits it stays, and you are told where it is.'
          : 'The files of the project are not touched.'}</p>
        {agent.worktree ? <p>Files that git ignores, such as .env or node_modules, do not count as changes and are deleted with it.</p> : null}
        {error ? <Banner tone="danger" title="The agent was not removed">{error}</Banner> : null}
      </div>
    </Dialog>
  );
}

/** The agents a task of the project can go to, with what each does now; the ones that get none are named below with the reason. */
function AgentSelect({ project, value, onChange, disabled }: { project: string; value: string; onChange: (agent: string) => void; disabled?: boolean }): ReactNode {
  const { agents } = useAgents();
  const now = useNow();
  const { able, unable } = agentsFor(project, agents);
  const reason = unable.length ? `Not ${unable.map(agent => agent.name).join(', ')}: Codex and Gemini agents get no tasks, because they do not tell when they are idle.` : undefined;
  return (
    <Select label="Agent" value={value} disabled={disabled} onChange={event => onChange(event.target.value)} hint={able.length ? reason : reason ?? 'This project has no agent yet. The task waits in To do.'}>
      <option value="">Nobody yet</option>
      {able.map(agent => <option key={agent.id} value={agent.id}>{`${agent.name} (${stateLine(agent, now).word.toLowerCase()})`}</option>)}
    </Select>
  );
}

/** The draft of the New task dialog. */
export const newTask = 'new-task';

/** What was written stays when the dialog is closed without a task, as a message does that was not sent. */
/** `draft`: where its words are kept, when it does not begin with those the person typed before. */
export function NewTaskDialog({ projects, project, agent, draft = newTask, onClose, onMade }: {
  projects: PublicProject[]; project?: string; agent?: string; draft?: string; onClose: () => void; onMade?: (task: AgentTask) => void;
}): ReactNode {
  const { send, agents, drafts } = useAgents();
  const { title = '', text } = useDraft(draft);
  const [kept, setKept] = useState(draft === newTask && !!(title || text));
  const [path, setPath] = useState(project ?? agents[0]?.project ?? projects[0]?.path ?? '');
  const [to, setTo] = useState(agent ?? '');
  const [tried, setTried] = useState(false);
  const { busy, error, run } = useRequest();
  const content = useRef<HTMLDivElement>(null);
  useReturnFocus();
  useDialogFocus(content);
  const paths = [...new Set([...projects.map(item => item.path), ...(path ? [path] : [])])];
  const tooLong = text.trim() ? textProblem(text) : undefined;
  return (
    <FormDialog
      title="New task" submitLabel="Create task" labels={{ saving: 'Creating…' }} busy={busy} onCancel={onClose} error={error ? `The task was not made. ${error}` : undefined}
      onSubmit={() => {
        setTried(true);
        if (!title.trim() || tooLong) return;
        void run(async () => {
          // The text is what the agent gets, so a task that is only a title sends the title.
          const answer = await send<TaskAnswer>('/api/tasks/add', { project: path, title: title.trim(), text: text.trim() || title.trim(), ...(to ? { agent: to } : {}) });
          drafts.set(draft);
          notify('Task made.');
          onMade?.(answer.task);
          onClose();
        });
      }}
    >
      <div className="app-stack" ref={content}>
        <Field
          label="Title" autoFocus autoComplete="off" maxLength={limits.title} value={title} onChange={event => drafts.set(draft, { title: event.target.value, text })} placeholder="Checkout page"
          error={tried && !title.trim() ? 'Give the task a title.' : undefined}
        />
        <Textarea
          label="What the agent should do" rows={5} value={text} onChange={event => drafts.set(draft, { title, text: event.target.value })} error={tooLong}
          hint="It gets this text as its message. Leave it empty when the title says it all."
        />
        {/* After the fields: a dialog gives the focus to its first control, and Enter there must not empty the form. */}
        {kept ? (
          <div className="app-tags">
            <span className="app-muted">This is what you began before.</span>
            <Button size="sm" disabled={busy} onClick={() => { drafts.set(draft); setKept(false); content.current?.querySelector('input')?.focus(); }}>Start empty</Button>
          </div>
        ) : null}
        <Select
          label="Project" value={path} onChange={event => { setPath(event.target.value); setTo(''); }}
          options={paths.map(item => ({ value: item, label: projectName(item, projects) }))}
        />
        <AgentSelect project={path} value={to} onChange={setTo} />
      </div>
    </FormDialog>
  );
}

export function AssignDialog({ task, onClose }: { task: AgentTask; onClose: () => void }): ReactNode {
  const { send, agents } = useAgents();
  const able = agentsFor(task.project, agents).able;
  const [to, setTo] = useState(task.agent ?? able.find(agent => agent.status.state === 'idle')?.id ?? able[0]?.id ?? '');
  const { busy, error, run } = useRequest();
  const content = useRef<HTMLDivElement>(null);
  useDialogFocus(content);
  return (
    <FormDialog
      title={`Assign “${task.title}”`} submitLabel={to ? 'Assign task' : 'Take it back'} labels={{ saving: 'Assigning…' }} busy={busy} submitDisabled={to === (task.agent ?? '')}
      onCancel={onClose} error={error ? `The task was not assigned. ${error}` : undefined}
      onSubmit={() => {
        void run(async () => {
          await send('/api/tasks/assign', { task: task.id, agent: to || null });
          notify(to ? 'Task assigned.' : 'Task taken back.');
          onClose();
        });
      }}
    >
      <div className="app-stack" ref={content}>
        <p className="app-muted">An idle agent begins at once. One that works takes it when its turn comes.</p>
        <AgentSelect project={task.project} value={to} onChange={setTo} />
      </div>
    </FormDialog>
  );
}

export function DropTaskDialog({ task, onClose }: { task: AgentTask; onClose: () => void }): ReactNode {
  const { send, agents } = useAgents();
  const { busy, error, run } = useRequest();
  const content = useRef<HTMLDivElement>(null);
  const agent = agents.find(item => item.id === task.agent);
  useDialogFocus(content);
  return (
    <Dialog
      modal alert tone="danger" title={`Drop “${task.title}”?`} confirmLabel="Drop task" busy={busy} onCancel={onClose}
      onConfirm={() => {
        void run(async () => {
          await send('/api/tasks/close', { task: task.id, dropped: true });
          notify('Task dropped.');
          onClose();
        });
      }}
    >
      <div className="app-stack" ref={content}>
        <p>It goes to Done, marked as dropped.{agent && task.column === 'doing' ? ` ${agent.name} is not stopped: do that in its terminal if it should not go on.` : ''}</p>
        {error ? <Banner tone="danger" title="The task was not dropped">{error}</Banner> : null}
      </div>
    </Dialog>
  );
}
