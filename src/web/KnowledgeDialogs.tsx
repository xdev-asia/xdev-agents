import { useId, useRef, useState, type ReactNode } from 'react';
import { Banner, Button, Checkbox, DescriptionList, Drawer, Field, FormDialog, Select, Spinner, Tag, Textarea } from '@xdev-asia/ui';
import { memoryLimits, memoryTypes } from '../daemon/memory-types';
import { useRequest } from './AgentDialogs';
import { count } from './agents-view';
import type { FoundMemory, KnowledgeAnswer, Memory, MemorySettings, MemoryType, PublicAccount, PublicMemory, Revision } from './api-types';
import { LoadProblem, useApi, useLoad } from './common';
import { useDialogFocus, useReturnFocus } from './focus';
import { ago, earlierTexts, typeNames, writerLine, writerWords } from './knowledge-view';

/** Posts to `/api/memory/…` for the project of the page, which then shows what the answer says. */
export type SendMemory = (path: string, body: Record<string, unknown>) => Promise<KnowledgeAnswer>;

/** A text of an agent or a person in a frame of its own, so that it cannot pass for a text of the app. A long one begins short. */
export function Quote({ label, description, text }: { label?: string; description?: string; text?: string }): ReactNode {
  const [all, setAll] = useState(false);
  const long = !!text && (text.length > 600 || text.split('\n').length > 8);
  return (
    <figure className="app-quote">
      {label ? <figcaption className="app-muted">{label}</figcaption> : null}
      <blockquote className="app-box">
        {description ? <p className="app-text app-strong">{description}</p> : null}
        {text ? <p className={`app-text${long && !all ? ' app-quote-short' : ''}`}>{text}</p> : null}
      </blockquote>
      {long ? <Button size="sm" variant="ghost" aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Show less' : `Show all ${text.length.toLocaleString()} characters`}</Button> : null}
    </figure>
  );
}

export function MemorySettingsDialog({ name, settings, accounts, send, onClose }: {
  name: string; settings: MemorySettings; /** Those of Claude Code. */ accounts: readonly PublicAccount[]; send: SendMemory; onClose: () => void;
}): ReactNode {
  const [on, setOn] = useState(true);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set(settings.accounts));
  const [atOnce, setAtOnce] = useState(settings.atOnce);
  const [tried, setTried] = useState(false);
  const { busy, error, run } = useRequest();
  const content = useRef<HTMLDivElement>(null), group = useId();
  useDialogFocus(content);
  const chosen = accounts.filter(({ id }) => ticked.has(id)).map(({ id }) => id), nobody = on && !chosen.length;
  return (
    <FormDialog
      title={`Shared memory of ${name}`} submitLabel={settings.on ? 'Save' : 'Turn on'} busy={busy} onCancel={onClose} error={error || undefined}
      onSubmit={() => {
        setTried(true);
        if (nobody) return;
        void run(async () => { await send('settings', { on, accounts: chosen, atOnce }); onClose(); });
      }}
    >
      <div className="app-stack" ref={content}>
        {settings.on ? <Checkbox label="Agents share memory in this project" checked={on} onChange={event => setOn(event.target.checked)} hint="Without it nobody gets the memories. They stay here." /> : null}
        <fieldset className="app-fieldset" aria-describedby={`${group}-means`} disabled={!on}>
          <legend className="app-strong">Accounts that take part</legend>
          {accounts.length ? accounts.map(({ id, name: account }) => (
            <Checkbox
              key={id} label={<span className="app-path">{account}</span>} checked={ticked.has(id)}
              onChange={event => { const next = new Set(ticked); if (event.target.checked) next.add(id); else next.delete(id); setTicked(next); }}
            />
          )) : <p className="app-muted">There is no account of Claude Code yet. Add one under Accounts.</p>}
          {tried && nobody ? <p className="app-error" role="alert">Tick at least one account.</p> : null}
        </fieldset>
        <p className="app-muted" id={`${group}-means`}>
          What an agent of one account writes down is sent to the providers of all the others that you tick. For their agents the own memory of Claude Code is off in this project, so that there are not two; what is in it stays.
          Agents of Codex and Gemini take no part yet.
        </p>
        <Checkbox
          label="Give new memories to the others before I check them" checked={atOnce} disabled={!on} onChange={event => setAtOnce(event.target.checked)}
          hint="They are marked “not checked”. A wrong one then reaches every agent at once."
        />
        <p className="app-muted">Agents that run now follow this from their next start.</p>
      </div>
    </FormDialog>
  );
}

export interface MemoryWords { description: string; text: string; type: MemoryType }

/** The words of a memory: a new one, one that the person changes, or a proposal they correct. */
export function MemoryForm({ title, submit, begin, live, place, project, onSave, onClose }: {
  title: string; submit: string; begin?: MemoryWords;
  /** The one that is changed, as it is now. */
  live?: PublicMemory;
  /** Whether it can be made one for all projects here. */
  place?: boolean; project: string;
  onSave: (words: MemoryWords, more: { everyone: boolean; from?: string }) => Promise<void>; onClose: () => void;
}): ReactNode {
  const [description, setDescription] = useState(begin?.description ?? '');
  const [text, setText] = useState(begin?.text ?? '');
  const [type, setType] = useState<MemoryType>(begin?.type ?? 'project');
  const [everyone, setEveryone] = useState(false);
  const [tried, setTried] = useState(false);
  const [opened] = useState(live?.version);
  const { busy, error, run } = useRequest();
  const content = useRef<HTMLDivElement>(null);
  useReturnFocus();
  useDialogFocus(content);
  const newer = live && live.version !== opened ? live : undefined;
  const long = text.trim().length > memoryLimits.text ? `At most ${memoryLimits.text.toLocaleString()} characters; it has ${text.trim().length.toLocaleString()}.` : undefined;
  return (
    <FormDialog
      title={title} submitLabel={newer ? 'Save over it' : submit} busy={busy} onCancel={onClose} error={error || undefined}
      onSubmit={() => {
        setTried(true);
        if (!description.trim() || long) return;
        // The one that was on the screen: when another came since, both are.
        void run(async () => { await onSave({ description: description.trim(), text: text.trim(), type }, { everyone, ...(live ? { from: live.version } : {}) }); onClose(); });
      }}
    >
      <div className="app-stack" ref={content}>
        {newer ? <Banner tone="warn" title="This memory was changed since you opened it"><Quote label="The text of now" description={newer.description} text={newer.text} /></Banner> : null}
        <Field
          label="In one line" autoFocus autoComplete="off" maxLength={memoryLimits.description} value={description} onChange={event => setDescription(event.target.value)} placeholder="The tests need Redis on port 6380"
          hint="Agents see this line first, and read the rest when it fits their work." error={tried && !description.trim() ? 'Say it in one line.' : undefined}
        />
        <Textarea label="Text" rows={7} value={text} onChange={event => setText(event.target.value)} error={long} hint="What they need to know, and why. No passwords or keys." />
        <Select label="Kind" value={type} onChange={event => setType(event.target.value as MemoryType)} options={memoryTypes.map(value => ({ value, label: typeNames[value] }))} />
        {place ? (
          <Select
            label="Counts for" value={everyone ? 'everyone' : 'project'} onChange={event => setEveryone(event.target.value === 'everyone')}
            options={[{ value: 'project', label: project }, { value: 'everyone', label: 'All projects that share memory' }]}
          />
        ) : null}
      </div>
    </FormDialog>
  );
}

export function RetireDialog({ memory, onRetire, onClose }: { memory: PublicMemory; onRetire: (reason: string) => Promise<void>; onClose: () => void }): ReactNode {
  const [reason, setReason] = useState('');
  const { busy, error, run } = useRequest();
  const content = useRef<HTMLDivElement>(null);
  useReturnFocus();
  useDialogFocus(content);
  return (
    <FormDialog title="Retire this memory?" submitLabel="Retire" busy={busy} onCancel={onClose} error={error || undefined} onSubmit={() => { void run(async () => { await onRetire(reason.trim()); onClose(); }); }}>
      <div className="app-stack" ref={content}>
        <Quote description={memory.description} />
        <p>No agent gets it any more. It stays under Retired, and you can bring it back.</p>
        <Field label="Why (optional)" autoFocus autoComplete="off" maxLength={memoryLimits.reason} value={reason} onChange={event => setReason(event.target.value)} />
      </div>
    </FormDialog>
  );
}

/** What Claude Code keeps for the accounts on this repository. The person sees each and chooses; the originals stay. */
export function TakeOverDialog({ project, name, send, onClose, onTaken }: { project: string; name: string; send: SendMemory; onClose: () => void; onTaken: (number: number) => void }): ReactNode {
  const api = useApi();
  const { state, reload } = useLoad(() => api.post<{ found: FoundMemory[] }>('/api/memory/found', { project }), [project]);
  const [changed, setChanged] = useState<ReadonlyMap<string, boolean>>(new Map());
  const { busy, error, run } = useRequest();
  const content = useRef<HTMLDivElement>(null);
  useDialogFocus(content);
  const key = ({ account, name: file }: FoundMemory) => `${account} ${file}`;
  const found = state.status === 'ready' ? state.data.found : [];
  const chosen = found.filter(item => !item.problem && (changed.get(key(item)) ?? !item.known)), accounts = [...new Map(found.map(item => [item.account, item.accountName]))];
  return (
    <FormDialog
      title={`Take over into ${name}`} size="wide" submitLabel={chosen.length ? `Take over ${chosen.length}` : 'Take over'} submitDisabled={!chosen.length} busy={busy} onCancel={onClose} error={error || undefined}
      description="What Claude Code noted for your accounts in this repository. You get a copy here; the originals stay."
      onSubmit={() => {
        void run(async () => {
          const { length } = chosen;
          for (const item of chosen) {
            await send('save', { description: item.description, text: item.text, type: item.type, takenFrom: item.accountName });
            // When one of them fails, those before it are not taken twice.
            setChanged(current => new Map(current).set(key(item), false));
          }
          onTaken(length);
          onClose();
        });
      }}
    >
      <div className="app-stack" ref={content}>
        {state.status === 'loading' ? <div className="app-pane"><Spinner size="md" label="Looking for memories" /></div> : <LoadProblem state={state} reload={reload} what="memories of Claude Code" />}
        {state.status === 'ready' && !found.length ? <p>Claude Code keeps no memories for your accounts in this repository.</p> : null}
        {accounts.map(([account, accountName]) => (
          <fieldset key={account} className="app-fieldset">
            <legend className="app-strong app-path">{accountName}</legend>
            {found.filter(item => item.account === account).map(item => (
              <Checkbox
                key={item.name} disabled={!!item.problem || busy} checked={!item.problem && (changed.get(key(item)) ?? !item.known)} onChange={event => setChanged(new Map(changed).set(key(item), event.target.checked))}
                label={<span className="app-text">{item.description}</span>}
                hint={item.problem ?? (item.known ? 'You have one like it already.' : <span className="app-text app-clamp">{item.text}</span>)}
              />
            ))}
          </fieldset>
        ))}
      </div>
    </FormDialog>
  );
}

export interface MemoryActions {
  change: () => void;
  retire: () => void;
  /** The person looked at it and it is right; one that was retired counts again. */
  right: () => void;
  task: () => void;
  remove: () => void;
  bringBack: (revision: Revision) => void;
}

/** All of a memory, with who wrote it, the texts before, and what the person can do with it. */
export function MemoryDrawer({ memory, everyone, project, problem, busy, actions, onClose }: {
  memory: PublicMemory; everyone: boolean; project: string; problem?: ReactNode; busy: boolean; actions: MemoryActions; onClose: () => void;
}): ReactNode {
  const api = useApi(), retired = memory.state === 'retired', now = Date.now();
  const history = useLoad(() => api.post<{ revisions: Revision[] }>('/api/memory/history', { project, everyone, name: memory.name }), [project, everyone, memory.name, memory.version]);
  const earlier = history.state.status === 'ready' ? earlierTexts(history.state.data.revisions, memory) : [];
  const day = (time: string | undefined) => (Number.isNaN(Date.parse(time ?? '')) ? 'Not known' : new Date(time!).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
  const facts = [
    { term: 'State', value: retired ? 'Retired: no agent gets it' : memory.checkAgain ? 'Counts, and was not checked for 90 days' : 'Counts' },
    { term: 'For', value: everyone ? 'All projects that share memory' : 'This project' },
    { term: 'Kind', value: typeNames[memory.type] },
    { term: 'Written by', value: <span className="app-text">{writerWords(memory.by)}{memory.corrected ? ', corrected by you' : ''}</span> },
    { term: 'Written', value: day(memory.by.at) },
    { term: 'Checked by you', value: memory.checked ? day(memory.checked) : 'Never' },
    { term: 'Name', value: <span className="app-path">{memory.name}</span>, mono: true }
  ];
  return (
    <Drawer
      title={<span className="app-text">{memory.description}</span>} size="wide" onClose={onClose}
      footer={retired ? (
        <>
          <Button variant="ghost" disabled={busy} onClick={actions.remove}>Delete for good…</Button>
          <Button busy={busy} onClick={actions.right}>Use it again</Button>
        </>
      ) : (
        <>
          <Button variant="ghost" disabled={busy} onClick={actions.retire}>Retire…</Button>
          <Button disabled={busy} onClick={actions.task}>Make a task…</Button>
          {memory.checkAgain ? <Button busy={busy} onClick={actions.right}>Still right</Button> : null}
          <Button disabled={busy} onClick={actions.change}>Change…</Button>
        </>
      )}
    >
      <div className="app-stack">
        {problem}
        {memory.text ? <p className="app-text app-box">{memory.text}</p> : <p className="app-muted">It has no more text than its line.</p>}
        {memory.reason ? <Quote label="Why it was retired" text={memory.reason} /> : null}
        <DescriptionList items={facts} layout="columns" />
        <LoadProblem state={history.state} reload={history.reload} what="texts before" />
        {earlier.length ? (
          <section className="app-part" aria-labelledby="memory-earlier">
            <h3 id="memory-earlier" className="app-strong">Earlier texts</h3>
            <ol className="app-messages">
              {earlier.map(revision => (
                <li key={revision.commit} className="app-part">
                  <span className="app-muted app-text">{[writerLine(revision.memory.by), ago(revision.at, now)].filter(Boolean).join(' · ')}</span>
                  <Quote description={revision.memory.description} text={revision.memory.text} />
                  <div className="app-card-buttons"><Button size="sm" disabled={busy} onClick={() => actions.bringBack(revision)}>Bring this back</Button></div>
                </li>
              ))}
            </ol>
          </section>
        ) : null}
      </div>
    </Drawer>
  );
}

/** A tag for what is not the usual kind. */
export const TypeTag = ({ memory }: { memory: Pick<Memory, 'type'> }): ReactNode => (memory.type === 'project' ? null : <Tag>{typeNames[memory.type]}</Tag>);

export const memories = (number: number): string => count(number, 'memory', 'memories');
