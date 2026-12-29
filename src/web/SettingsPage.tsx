import { useState, type ReactNode } from 'react';
import { Button, Field, PageHeader, SettingRow, Tag } from '@xdev-asia/ui';
import { appName } from '../names';
import type { SettingView, SettingsAnswer } from './api-types';
import { ConfirmDialog, Loaded, messageOf, notify, useApi, useLoad, type ConfirmRequest } from './common';
import { displayValue, inputText, parseSettingInput } from './settings-form';

function SettingEditor({ view, onChange }: { view: SettingView; onChange: (view: SettingView, value: unknown) => Promise<void> }): ReactNode {
  const initial = inputText(view.value);
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const dirty = draft !== initial;

  async function run(value: unknown): Promise<void> {
    setBusy(true);
    setError('');
    try { await onChange(view, value); } catch (failure) { setError(messageOf(failure)); } finally { setBusy(false); }
  }
  async function save(): Promise<void> {
    const parsed = parseSettingInput(view, draft);
    if (!parsed.ok) { setError(parsed.error); return; }
    await run(parsed.value);
  }

  return (
    <div className="app-setting-control">
      <Field
        id={`setting-${view.key}`} label={view.key} hideLabel mono={view.type === 'string'} value={draft} onChange={event => setDraft(event.target.value)} disabled={busy}
        type={view.type === 'string' ? 'text' : 'number'} {...(view.minimum !== undefined ? { min: view.minimum } : {})} {...(view.maximum !== undefined ? { max: view.maximum } : {})}
        placeholder={inputText(view.default)} error={error || undefined}
        onKeyDown={event => { if (event.key === 'Enter' && dirty) { event.preventDefault(); void save(); } }}
      />
      <span className="app-tags">
        <Button size="sm" variant="secondary" disabled={!dirty || busy || (!draft.trim() && view.type !== 'string')} busy={busy} onClick={() => { void save(); }}>Save</Button>
        {view.value !== undefined ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void run(null); }}>Use default</Button> : null}
      </span>
    </div>
  );
}

/** `signInAgain` is `sessionTexts(userAgent).signInAgain`: the command in a browser, the app menu in the desktop app. */
export function SettingsPage({ onSignOut, signInAgain }: { onSignOut: (everywhere: boolean) => Promise<void>; signInAgain: string }): ReactNode {
  const api = useApi();
  const { state, reload, set } = useLoad(() => api.get<SettingsAnswer>('/api/settings'), []);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  async function write(view: SettingView, value: unknown): Promise<void> {
    const answer = await api.post<{ setting: SettingView }>('/api/settings/set', { key: view.key, value });
    if (state.status === 'ready') set({ settings: state.data.settings.map(item => (item.key === view.key ? answer.setting : item)) });
    notify(value === null ? 'Setting reset to its default.' : 'Setting saved.');
  }

  /** A locked setting names a program to run: the page asks first. */
  async function change(view: SettingView, value: unknown): Promise<void> {
    if (!view.locked) return write(view, value);
    setConfirm({
      title: `Change ${view.key}?`,
      body: (
        <>
          <p>This setting decides which program {appName} starts. Change it only to a program you trust.</p>
          <p>
            Now: <code>{displayValue(view.value)}</code><br />
            New: <code>{value === null ? 'the default' : displayValue(value)}</code>
          </p>
        </>
      ),
      confirmLabel: 'Change setting',
      danger: true,
      run: () => write(view, value)
    });
  }

  return (
    <>
      <PageHeader title="Settings" description="They are kept in settings.json of the data folder and hold for every project." />
      <Loaded state={state} reload={reload} what="settings">
        {({ settings }) => (
          <div className="app-stack">
            {settings.map(view => (
              <SettingRow
                key={view.key} id={`row-${view.key}`}
                label={<span className="app-mono">{view.key}</span>}
                description={(
                  <>
                    {view.description}{' '}
                    <span className="app-tags">
                      {view.locked ? <Tag tone="warn">Locked: asks before it changes</Tag> : null}
                      {view.default !== undefined ? <Tag>{`Default: ${displayValue(view.default)}`}</Tag> : null}
                    </span>
                  </>
                )}
                // The editor starts again (draft and error) when the stored value changes.
                control={<SettingEditor key={JSON.stringify(view.value) ?? ''} view={view} onChange={change} />}
              />
            ))}
          </div>
        )}
      </Loaded>
      <section className="app-stack" aria-labelledby="settings-session">
        <h2 id="settings-session" className="app-section">Session</h2>
        <SettingRow
          label="Sign out" description={`Ends this page's session. ${signInAgain}`}
          control={<Button onClick={() => { void onSignOut(false); }}>Sign out</Button>}
        />
        <SettingRow
          label="Sign out everywhere" description="Ends every session of this daemon, in every browser tab, and closes their terminal streams."
          control={(
            <Button
              variant="danger"
              onClick={() => setConfirm({
                title: 'Sign out everywhere?',
                body: <p>Every page signed in to this daemon is signed out and its terminal streams close. {signInAgain}</p>,
                confirmLabel: 'Sign out everywhere', danger: true,
                run: () => onSignOut(true)
              })}
            >Sign out everywhere</Button>
          )}
        />
      </section>
      {confirm ? <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} /> : null}
    </>
  );
}
