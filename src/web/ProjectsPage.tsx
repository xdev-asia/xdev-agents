import { useState, type ReactNode } from 'react';
import { Banner, Button, DataTable, Dialog, EmptyState, Field, IconButton, PageHeader, StatusDot, Switch, Tag } from '@xdev-asia/ui';
import { appName } from '../names';
import { useAgents } from './agents-data';
import { someNames } from './agents-view';
import type { ProjectsAnswer, PublicProject } from './api-types';
import { ConfirmDialog, Loaded, messageOf, notify, useApi, useLoad, type ConfirmRequest } from './common';

function AddProjectDialog({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }): ReactNode {
  const api = useApi();
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function add(): Promise<void> {
    if (!path.trim()) { setError('Enter the absolute path of a folder.'); return; }
    setBusy(true);
    setError('');
    try {
      await api.post('/api/projects/add', { path: path.trim() });
      notify('Project added.');
      onAdded();
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      setBusy(false);
    }
  }
  return (
    <Dialog modal title="Add a project" confirmLabel="Add project" busy={busy} onConfirm={() => { void add(); }} onCancel={onClose}>
      <form onSubmit={event => { event.preventDefault(); void add(); }}>
        <Field
          label="Path" mono autoFocus value={path} onChange={event => setPath(event.target.value)} error={error || undefined}
          hint="The absolute path of a folder." placeholder="C:\work\app or /home/me/app"
        />
      </form>
    </Dialog>
  );
}

/** What a person agrees to with the trust of a project, or gives up; also shown where an agent needs it. */
export function trustBody(project: PublicProject): ReactNode {
  return project.trusted ? (
    <p>{project.name} goes back to untrusted. Agents can no longer start there, and a terminal can no longer open there with bypass permissions. What runs now goes on.</p>
  ) : (
    <>
      <p>
        Trusting {project.name} lets agents start in this folder, lets {appName} add its hooks and the status line that reads the quota to Claude Code
        there, and lets terminals open with bypass permissions, where a CLI changes files and runs commands without asking first.
      </p>
      <p>Trust a folder only when you know what is in it, as you would before running its scripts.</p>
    </>
  );
}

export function ProjectsPage(): ReactNode {
  const api = useApi();
  const { agents, status } = useAgents();
  const { state, reload } = useLoad(() => api.get<ProjectsAnswer>('/api/projects'), []);
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  function askTrust(project: PublicProject): void {
    const trust = !project.trusted;
    setConfirm({
      title: trust ? `Trust ${project.name}?` : `Stop trusting ${project.name}?`,
      body: trustBody(project),
      confirmLabel: trust ? 'Trust project' : 'Stop trusting',
      danger: trust,
      async run() {
        await api.post('/api/projects/trust', { path: project.path, trusted: trust });
        notify(trust ? 'Project trusted.' : 'Project is untrusted again.');
        reload();
      }
    });
  }

  function askRemove(project: PublicProject): void {
    const names = agents.filter(agent => agent.project === project.path).map(agent => agent.name);
    const back = 'cannot be started again until you add the project and trust it again. What runs now goes on.';
    setConfirm({
      title: `Remove ${project.name}?`,
      body: (
        <>
          <p>
            {appName} forgets {project.name}. Its folder and files are not touched. The trust given to this folder is withdrawn too, so a project added again later starts untrusted; a parent folder trusted on its own stays trusted.
          </p>
          {names.length ? <p className="app-text">{`${someNames(names)} ${names.length === 1 ? 'works' : 'work'} in it and ${back}`}</p> : status === 'ready' ? null : <p>Agents that work in it {back}</p>}
        </>
      ),
      confirmLabel: 'Remove project',
      danger: true,
      async run() {
        await api.post('/api/projects/remove', { path: project.path });
        notify('Project removed.');
        reload();
      }
    });
  }

  return (
    <>
      <PageHeader
        title="Projects"
        description="The folders your agents work in. A project is untrusted until you trust it, and agents start only in a trusted one."
        actions={<Button variant="primary" icon="plus" onClick={() => setAdding(true)}>Add project</Button>}
      />
      <Loaded state={state} reload={reload} what="projects">
        {({ projects, warnings }) => (
          <div className="app-stack">
            {warnings.map(warning => (
              <Banner key={warning.paths.join('|')} tone="warn" title="Two projects lead to the same folder">
                {warning.message}
              </Banner>
            ))}
            <DataTable<PublicProject>
              caption="Projects"
              rows={projects}
              rowKey={project => project.path}
              empty={(
                <EmptyState
                  size="center" icon="folder" title="No projects yet"
                  hint="Add the folder of one to let agents work in it."
                  actions={<Button variant="primary" icon="plus" onClick={() => setAdding(true)}>Add project</Button>}
                />
              )}
              columns={[
                {
                  key: 'name', header: 'Project', label: 'Project',
                  cell: project => (
                    <div className="app-cell">
                      <span className="app-tags">
                        <span className="app-strong">{project.name}</span>
                        {project.missing ? <Tag tone="warn">Missing</Tag> : null}
                      </span>
                      <span className="app-muted app-mono app-path">{project.path}</span>
                    </div>
                  )
                },
                {
                  key: 'trust', header: 'Trust', label: 'Trust', width: 'min',
                  cell: project => (
                    <span className="app-tags">
                      <Switch hideLabel label={`Trust ${project.name}`} checked={project.trusted} disabled={project.missing} onChange={() => askTrust(project)} />
                      <StatusDot tone={project.trusted ? 'ok' : 'neutral'} label={project.trusted ? 'Trusted' : 'Not trusted'} />
                    </span>
                  )
                },
                {
                  key: 'actions', header: <span className="x-sr-only">Actions</span>, label: 'Actions', width: 'min', align: 'end', sticky: 'end',
                  cell: project => <IconButton icon="trash" tone="danger" label={`Remove ${project.name}`} onClick={() => askRemove(project)} />
                }
              ]}
            />
          </div>
        )}
      </Loaded>
      {adding ? <AddProjectDialog onClose={() => setAdding(false)} onAdded={reload} /> : null}
      {confirm ? <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} /> : null}
    </>
  );
}
