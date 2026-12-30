import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Banner, Button, DataTable, Dialog, EmptyState, Field, FormDialog, IconButton, Meter, PageHeader, Segmented, Select, StatusDot, Tag } from '@xdev-asia/ui';
import { providers, type LaunchAction, type OpenAnswer, type Provider, type ProjectsAnswer, type PublicAccount, type PublicProject } from './api-types';
import { quotaBars } from './quota';
import { ConfirmDialog, Loaded, messageOf, notify, useApi, useLoad, type ConfirmRequest } from './common';
import { useAgents } from './agents-data';
import { someNames } from './agents-view';
import { useDialogFocus, useReturnFocus } from './focus';
import { FolderField } from './FolderField';
import { SignInButton, useAccounts } from './SignIn';
import { ownSignIn } from './start';
import type { EventsListener } from './TerminalsPage';

/** `linked`: its sign-in folder is one of this computer, used in place, and stays when the account is removed. */
type Account = PublicAccount & { linked?: true };

const providerName = (id: string): string => providers.find(provider => provider.id === id)?.name ?? id;

function Quota({ account }: { account: PublicAccount }): ReactNode {
  if (account.provider !== 'claude') return <span className="app-muted">Quota is shown for Claude Code accounts.</span>;
  const bars = quotaBars(account.quota, Date.now());
  if (!bars.length) return <span className="app-muted">No quota reading yet.</span>;
  return (
    <div className="app-meters">
      {bars.map(bar => (
        <div key={bar.label} className="app-meter">
          <Meter label={bar.label} value={bar.used} tone={bar.tone} fill valueText={bar.valueText} />
          {bar.reset ? <span className="app-muted app-small">{bar.reset}</span> : null}
        </div>
      ))}
    </div>
  );
}

function AddAccountDialog({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }): ReactNode {
  const api = useApi();
  const [provider, setProvider] = useState<Provider>('claude');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function add(): Promise<void> {
    if (!name.trim()) { setError('Give the account a name of 1 to 80 characters.'); return; }
    setBusy(true);
    setError('');
    try {
      await api.post('/api/accounts/add', { provider, name: name.trim() });
      notify('Account added. Use Sign in to log in with it.');
      onAdded();
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      setBusy(false);
    }
  }
  return (
    <Dialog modal title="Add an account" confirmLabel="Add account" busy={busy} onConfirm={() => { void add(); }} onCancel={onClose}>
      <form className="app-stack" onSubmit={event => { event.preventDefault(); void add(); }}>
        <Select label="Provider" value={provider} onChange={event => setProvider(event.target.value as Provider)} options={providers.map(item => ({ value: item.id, label: item.name }))} />
        <Field label="Name" autoFocus maxLength={80} value={name} onChange={event => setName(event.target.value)} error={error || undefined} hint="For example Work or Personal." />
      </form>
    </Dialog>
  );
}

const signInFolders: Record<Provider, string> = { claude: '~/.claude', codex: '~/.codex', gemini: '~/.gemini' };

/** An account on a sign-in folder that exists on this computer, so nobody has to sign in twice. */
function LinkAccountDialog({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }): ReactNode {
  const api = useApi();
  const [provider, setProvider] = useState<Provider>('claude');
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [tried, setTried] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  useReturnFocus();
  useDialogFocus(content);
  async function link(): Promise<void> {
    setTried(true);
    if (!name.trim() || !path.trim()) return;
    setBusy(true);
    setError('');
    try {
      await api.post('/api/accounts/link', { provider, name: name.trim(), path: path.trim() });
      notify('Account added with the sign-in of this computer.');
      onAdded();
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      setBusy(false);
    }
  }
  return (
    <FormDialog
      title="Use a sign-in of this computer" description="For a CLI you are already signed in with. The folder is used where it is: nothing in it is copied, and it stays when you remove the account."
      submitLabel="Use this sign-in" labels={{ saving: 'Adding…' }} busy={busy} onSubmit={() => { void link(); }} onCancel={onClose} error={error ? `The account was not added. ${error}` : undefined}
    >
      <div className="app-stack" ref={content}>
        <Select label="Provider" value={provider} onChange={event => setProvider(event.target.value as Provider)} options={providers.map(item => ({ value: item.id, label: item.name }))} />
        <Field label="Name" autoFocus autoComplete="off" maxLength={80} value={name} onChange={event => setName(event.target.value)} error={tried && !name.trim() ? 'Give the account a name of 1 to 80 characters.' : undefined} hint="For example Work or Personal." />
        <FolderField
          label="Folder with the sign-in" hidden value={path} onChange={setPath} placeholder={signInFolders[provider]} disabled={busy}
          error={tried && !path.trim() ? 'Choose the folder, or enter its path.' : undefined} hint={`Browse to it, or type an absolute path, or one that begins with ~/. ${providerName(provider)} uses ${signInFolders[provider]} unless you changed that.`}
        />
      </div>
    </FormDialog>
  );
}

function RenameDialog({ account, onClose, onRenamed }: { account: PublicAccount; onClose: () => void; onRenamed: () => void }): ReactNode {
  const api = useApi();
  const [name, setName] = useState(account.name);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function rename(): Promise<void> {
    if (!name.trim()) { setError('Give the account a name of 1 to 80 characters.'); return; }
    setBusy(true);
    setError('');
    try {
      await api.post('/api/accounts/rename', { account: account.id, name: name.trim() });
      notify('Account renamed.');
      onRenamed();
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      setBusy(false);
    }
  }
  return (
    <Dialog modal title={`Rename ${account.name}`} confirmLabel="Rename" confirmDisabled={name.trim() === account.name} busy={busy} onConfirm={() => { void rename(); }} onCancel={onClose}>
      <form onSubmit={event => { event.preventDefault(); void rename(); }}>
        <Field label="Name" autoFocus maxLength={80} value={name} onChange={event => setName(event.target.value)} error={error || undefined} />
      </form>
    </Dialog>
  );
}

const actionOptions: Array<{ value: LaunchAction; label: string }> = [
  { value: 'open', label: 'Open' },
  { value: 'bypass', label: 'Bypass permissions' },
  { value: 'signIn', label: 'Sign in' }
];

/** Opens a terminal of an account in a project's folder: open, bypass (asks once more), or sign in. */
function OpenTerminalDialog({ account, projects, onClose, onOpened }: { account: PublicAccount; projects: PublicProject[]; onClose: () => void; onOpened: (terminal: string) => void }): ReactNode {
  const api = useApi();
  const usable = projects.filter(project => !project.missing);
  const [action, setAction] = useState<LaunchAction>('open');
  const [projectPath, setProjectPath] = useState(usable[0]?.path ?? '');
  const project = usable.find(item => item.path === projectPath);
  const [typed, setTyped] = useState('');
  const [step, setStep] = useState<'form' | 'bypass'>('form');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const folder = project ? project.path : typed.trim();
  const needsFolder = action !== 'signIn';
  const blocked = action === 'bypass' && !!project && !project.trusted;
  const cli = providerName(account.provider);

  async function open(): Promise<void> {
    setBusy(true);
    setError('');
    try {
      const answer = await api.post<OpenAnswer>('/api/accounts/open', {
        account: account.id, action, ...(folder ? { cwd: folder } : {})
      });
      notify(action === 'signIn' ? 'Sign-in terminal opened.' : 'Terminal opened.');
      onOpened(answer.terminal.id);
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      setBusy(false);
      setStep('form');
    }
  }

  function submit(): void {
    if (needsFolder && !folder) { setError('Choose a project or a folder.'); return; }
    setError('');
    if (action === 'bypass') setStep('bypass');
    else void open();
  }

  if (step === 'bypass') {
    return (
      <Dialog
        modal alert tone="danger" title={`Open a bypass session in ${folder}?`} confirmLabel="Open bypass session"
        busy={busy} onConfirm={() => { void open(); }} onCancel={() => setStep('form')} cancelLabel="Back"
      >
        <p>
          {cli} will change files and run commands in this folder without asking you first, as {account.name}. Open it only in a folder you trust.
        </p>
      </Dialog>
    );
  }

  return (
    <Dialog
      modal title={`Open a terminal with ${account.name}`} description={cli}
      confirmLabel={action === 'signIn' ? 'Sign in' : action === 'bypass' ? 'Continue' : 'Open terminal'}
      confirmDisabled={blocked} busy={busy} onConfirm={submit} onCancel={onClose}
    >
      <form className="app-stack" onSubmit={event => { event.preventDefault(); submit(); }}>
        <Segmented label="What to start" options={actionOptions} value={action} onChange={value => { setAction(value as LaunchAction); setError(''); }} />
        {usable.length ? (
          <Select
            label="Project" value={projectPath} onChange={event => setProjectPath(event.target.value)}
            options={[...usable.map(item => ({ value: item.path, label: item.name })), { value: '', label: 'No project, choose a folder' }]}
          />
        ) : null}
        {project ? <p className="app-muted app-mono app-path">{project.path}</p> : (
          <FolderField
            label="Folder" value={typed} onChange={setTyped}
            hint={action === 'signIn' ? 'Leave empty to sign in from your home folder.' : 'Browse to it, or type its absolute path.'}
          />
        )}
        {action === 'bypass' ? (
          <Banner tone={blocked ? 'danger' : 'warn'} title={blocked ? 'This project is not trusted' : 'The CLI will not ask before it acts'}>
            {blocked ? 'Trust it on the Projects page first. A bypass session opens only in a trusted folder.' : 'You are asked once more before it opens.'}
          </Banner>
        ) : null}
        {error ? <Banner tone="danger" title="The terminal did not open">{error}</Banner> : null}
      </form>
    </Dialog>
  );
}

export function AccountsPage({ subscribe, onOpened }: { subscribe: (listener: EventsListener) => () => void; onOpened: (terminal: string) => void }): ReactNode {
  const api = useApi();
  const { agents, status } = useAgents();
  const { state, reload } = useAccounts(subscribe);
  const projects = useLoad(() => api.get<ProjectsAnswer>('/api/projects'), []);
  const [adding, setAdding] = useState(false);
  const [linking, setLinking] = useState(false);
  const [renaming, setRenaming] = useState<PublicAccount | null>(null);
  const [opening, setOpening] = useState<PublicAccount | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const projectList = useMemo(() => (projects.state.status === 'ready' ? projects.state.data.projects : []), [projects.state]);

  function askRemove(account: Account): void {
    const names = agents.filter(agent => agent.account === account.id).map(agent => agent.name);
    const agentsToo = names.length ? <p className="app-text">{`${someNames(names)} ${names.length === 1 ? 'works' : 'work'} with this account and cannot be started any more after this: an agent keeps the account it was made with.`}</p>
      : status === 'ready' ? null : <p>Agents that work with this account cannot be started any more after this.</p>;
    setConfirm({
      title: `Remove ${account.name}?`,
      body: account.linked ? (
        <>
          <p>This closes the terminals that use {account.name}. The folder with its sign-in belongs to this computer and stays as it is.</p>
          {agentsToo}
        </>
      ) : (
        <>
          <p>
            This closes the terminals that use {account.name} and deletes its folder. The sign-in and the history the CLI keeps there are gone, and this cannot be undone.
          </p>
          {agentsToo}
        </>
      ),
      confirmLabel: 'Remove account',
      danger: true,
      async run() {
        await api.post('/api/accounts/remove', { account: account.id });
        notify('Account removed.');
        reload();
      }
    });
  }

  return (
    <>
      <PageHeader
        title="Accounts"
        description="The accounts the CLIs sign in with, and how much of each Claude quota is used."
        actions={(
          <>
            <Button icon="link" onClick={() => setLinking(true)}>Use a sign-in of this computer</Button>
            <Button variant="primary" icon="plus" onClick={() => setAdding(true)}>Add account</Button>
          </>
        )}
      />
      <Loaded state={state} reload={reload} what="accounts">
        {({ accounts }) => (
          <div className="app-stack">
            {providers.map(provider => {
              const rows = accounts.filter(account => account.provider === provider.id);
              return (
                <section key={provider.id} className="app-stack" aria-labelledby={`accounts-${provider.id}`}>
                  <h2 id={`accounts-${provider.id}`} className="app-section">{provider.name}</h2>
                  {provider.note ? <p className="app-muted">{provider.note}</p> : null}
                  <DataTable<Account>
                    caption={`${provider.name} accounts`}
                    rows={rows}
                    rowKey={account => account.id}
                    empty={<EmptyState title={`No ${provider.name} accounts yet`} hint="Add one, or use a sign-in of this computer." />}
                    columns={[
                      {
                        key: 'name', header: 'Account', label: 'Account',
                        cell: account => (
                          <div className="app-cell">
                            <span className="app-tags"><span className="app-strong app-path">{account.name}</span>{account.linked && account.name !== ownSignIn.name ? <Tag>This computer</Tag> : null}</span>
                            {account.signedIn === undefined ? null : account.signedIn ? <span><StatusDot tone="ok" label="Signed in" /></span> : (
                              <span className="app-tags"><StatusDot tone="warn" label="Not signed in" /><SignInButton account={account} onOpened={onOpened} /></span>
                            )}
                          </div>
                        )
                      },
                      { key: 'quota', header: 'Quota', label: 'Quota', cell: account => <Quota account={account} /> },
                      {
                        key: 'used', header: 'Last used', label: 'Last used', hideNarrow: true,
                        cell: account => <span className="app-muted">{account.lastUsedAt ? new Date(account.lastUsedAt).toLocaleString() : 'Never'}</span>
                      },
                      {
                        key: 'actions', header: <span className="x-sr-only">Actions</span>, label: 'Actions', width: 'min', align: 'end', sticky: 'end',
                        cell: account => (
                          <span className="app-tags">
                            <Button size="sm" icon="terminal" onClick={() => setOpening(account)}>Open terminal</Button>
                            <IconButton icon="edit" label={`Rename ${account.name}`} onClick={() => setRenaming(account)} />
                            <IconButton icon="trash" tone="danger" label={`Remove ${account.name}`} onClick={() => askRemove(account)} />
                          </span>
                        )
                      }
                    ]}
                  />
                </section>
              );
            })}
          </div>
        )}
      </Loaded>
      {adding ? <AddAccountDialog onClose={() => setAdding(false)} onAdded={reload} /> : null}
      {linking ? <LinkAccountDialog onClose={() => setLinking(false)} onAdded={reload} /> : null}
      {renaming ? <RenameDialog account={renaming} onClose={() => setRenaming(null)} onRenamed={reload} /> : null}
      {opening ? <OpenTerminalDialog account={opening} projects={projectList} onClose={() => setOpening(null)} onOpened={onOpened} /> : null}
      {confirm ? <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} /> : null}
    </>
  );
}
