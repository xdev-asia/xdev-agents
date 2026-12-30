import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Banner, Button, Card, Checkbox, Select, Textarea } from '@xdev-asia/ui';
import { useAgents } from './agents-data';
import { noTasksReason, shortName, textProblem } from './agents-view';
import type { AccountsAnswer, PublicAccount, PublicAgent, PublicProject } from './api-types';
import { useApi } from './common';
import { FolderField } from './FolderField';
import { trustMeans } from './ProjectsPage';
import { SignInButton } from './SignIn';
import { ownSignIn, type StartState, type StartStep, type StartWorld } from './start';

const doing: Record<StartStep, string> = {
  account: 'Adding the sign-in of this computer…', project: 'Adding the project…', trust: 'Trusting the project…', again: 'Removing the agent that was made before…',
  agent: 'Making the agent…', start: 'Starting the agent…', task: 'Giving it the task…'
};
const failed: Record<StartStep, string> = {
  account: 'The sign-in of this computer was not added', project: 'The project was not added', trust: 'The project was not trusted', again: 'The agent that was made before was not removed',
  agent: 'The agent was not made', start: 'The agent was made but did not start', task: 'The agent runs but did not get the task'
};

export const startProblemTitle = ({ step }: NonNullable<StartState['problem']>): string => failed[step];

/** The form of the page, drawn again when it changes. */
export function useStart(): StartState {
  const { start } = useAgents();
  return useSyncExternalStore(start.subscribe, () => start.state);
}

export interface StartFormProps extends Pick<StartWorld, 'onAccount' | 'onProject' | 'onMade' | 'onKept'> {
  accounts: AccountsAnswer;
  projects: PublicProject[];
  /** The agent has its task. */
  onStarted: (agent: PublicAgent) => void;
  /** A step failed: what the page knows may be old. */
  onFailed: () => void;
  /** The person goes on in the agent that was made. */
  onOpenAgent: (agent: PublicAgent) => void;
  /** The dialog with everything an agent can have. */
  onMore: () => void;
  onOpenAccounts: () => void;
  onOpenTerminal: (terminal: string) => void;
}

/** From a folder and a few words to an agent that works on them, while there is no agent yet. */
export function StartForm({ accounts: { accounts, ownSignIn: own }, projects, onStarted, onFailed, onOpenAgent, onMore, onOpenAccounts, onOpenTerminal, ...news }: StartFormProps): ReactNode {
  const api = useApi();
  const { start, send, agents, tasks } = useAgents();
  const { project: chosen, typed, text, account: wanted, trust: trusted, step, problem } = useStart();
  const [tries, setTries] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  const busy = step !== undefined, tried = tries > 0;

  const usable = projects.filter(project => !project.missing);
  // A folder that was typed stays the chosen one, also when a project comes into the list meanwhile.
  const typedFolder = chosen === '' || (chosen === undefined && !!typed.trim());
  const project = typedFolder ? undefined : usable.find(item => item.path === chosen) ?? usable.find(item => item.trusted) ?? usable[0];
  const path = project?.path ?? typed.trim(), trust = !!path && trusted === path;
  const able = accounts.filter(account => !noTasksReason(account.provider));
  const account = able.find(item => item.id === wanted) ?? able[0];
  const made = start.own(agents);

  const wrong = {
    path: path ? undefined : 'Enter the folder of the project.',
    text: textProblem(text),
    trust: project?.trusted || trust ? undefined : 'An agent starts only in a folder you trust. Tick this to go on.'
  };
  const wrongs = Object.values(wrong).some(Boolean);

  useEffect(() => { if (tries) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(); }, [tries]);
  // While it ran, the button could not hold the focus.
  useEffect(() => { if (problem && document.activeElement === document.body) form.current?.querySelector<HTMLElement>('[type="submit"]')?.focus(); }, [problem]);

  async function submit(): Promise<void> {
    if (busy) return;
    if (wrongs) { setTries(tries + 1); return; }
    const agent = await start.run({ api, send, agents, tasks, projects, path, account: account?.id, ...news });
    if (agent) onStarted(agent); else onFailed();
  }

  return (
    <Card title="Start an agent" subtitle="Say where and what. It gets the task as soon as it runs." headingLevel={2} className="app-start">
      <form ref={form} className="app-stack" noValidate onSubmit={event => { event.preventDefault(); void submit(); }}>
        {usable.length ? (
          <Select
            label="Project" value={project?.path ?? ''} disabled={busy} onChange={event => start.change({ project: event.target.value })}
            hint={project ? <span className="app-mono app-path">{project.path}</span> : undefined}
            options={[...usable.map(item => ({ value: item.path, label: item.name })), { value: '', label: 'Another folder…' }]}
          />
        ) : null}
        {project ? null : (
          <FolderField
            label="Folder of the project" value={typed} disabled={busy} onChange={folder => start.change({ typed: folder })}
            hint="Browse to it, or type its absolute path." error={tried ? wrong.path : undefined}
          />
        )}
        <Textarea
          label="What is to be done" rows={5} value={text} disabled={busy} onChange={event => start.change({ text: event.target.value })}
          placeholder="Add a button that empties the cart, and a test for it." error={tried || text.trim() ? wrong.text : undefined}
        />
        <AccountPart
          able={able} account={account} own={!!own} others={accounts.length > able.length} disabled={busy}
          onAccount={id => start.change({ account: id })} onOpenAccounts={onOpenAccounts} onOpenTerminal={onOpenTerminal}
        />
        {project?.trusted ? null : (
          <div className="app-part">
            <Checkbox
              label="I trust the files in this folder" checked={trust} disabled={busy} onChange={event => start.change({ trust: event.target.checked ? path : undefined })}
              aria-invalid={tried && wrong.trust ? true : undefined} hint={`${trustMeans('That')}.`}
            />
            {tried && wrong.trust ? <p className="app-error" role="alert">{wrong.trust}</p> : null}
          </div>
        )}
        {problem ? (
          <Banner
            tone="danger" title={startProblemTitle(problem)}
            action={made ? <Button size="sm" onClick={() => onOpenAgent(made)}>{`Open ${shortName(made.name)}`}</Button> : undefined}
          >
            <span className="app-text">{problem.text}</span> Start tries this step again; what was done before it stays.
          </Banner>
        ) : null}
        <div className="app-tags">
          <Button type="submit" variant="primary" icon="play" busy={busy} disabled={!account && !own}>Start</Button>
          {accounts.length && usable.length ? <Button variant="ghost" disabled={busy} onClick={onMore}>More choices…</Button> : null}
          <span className="app-muted" role="status">{step ? doing[step] : ''}</span>
        </div>
      </form>
    </Card>
  );
}

/** The account: one of the list, the sign-in of this computer when there is none, or the way to the Accounts page. */
function AccountPart({ able, account, own, others, disabled, onAccount, onOpenAccounts, onOpenTerminal }: {
  able: PublicAccount[]; account: PublicAccount | undefined; own: boolean; others: boolean; disabled: boolean;
  onAccount: (id: string) => void; onOpenAccounts: () => void; onOpenTerminal: (terminal: string) => void;
}): ReactNode {
  if (account) {
    return (
      <>
        <Select
          label="Account" value={account.id} disabled={disabled} onChange={event => onAccount(event.target.value)}
          options={able.map(item => ({ value: item.id, label: item.signedIn === false ? `${item.name} (not signed in)` : item.name }))}
        />
        {account.signedIn === false ? (
          <Banner tone="warn" title={<span className="app-path">{`${account.name} is not signed in`}</span>} action={<SignInButton account={account} onOpened={onOpenTerminal} />}>
            The agent asks for the sign-in in its terminal, and its task waits until then.
          </Banner>
        ) : null}
      </>
    );
  }
  return own ? (
    <div className="app-part" role="group" aria-label="Account">
      <span className="app-strong">Account</span>
      <span>{`The sign-in of this computer (${ownSignIn.path})`}</span>
      <span className="app-muted">Claude Code is used as you use it in a terminal. The folder stays where it is, and nothing in it is copied.</span>
    </div>
  ) : (
    <Banner tone="info" title="An agent needs an account of Claude Code" action={<Button size="sm" onClick={onOpenAccounts}>Go to Accounts</Button>}>
      {others ? 'Codex and Gemini agents get no tasks, because they do not tell when they are idle. ' : ''}Add one there. What you wrote here stays.
    </Banner>
  );
}
