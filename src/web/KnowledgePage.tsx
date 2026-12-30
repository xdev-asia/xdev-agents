import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Badge, Banner, Button, Disclosure, EmptyState, List, MenuButton, PageHeader, SearchInput, Select, Tag } from '@xdev-asia/ui';
import { NewTaskDialog } from './AgentDialogs';
import { useAgents } from './agents-data';
import { projectName } from './agents-view';
import { limits } from '../daemon/agent-types';
import type { AccountsAnswer, KnowledgeAnswer, KnowledgeOverview, ProjectKnowledge, ProjectsAnswer, PublicMemory, PublicProposal } from './api-types';
import { ConfirmDialog, Loaded, messageOf, notify, ProblemBanner, useApi, useLoad, type ConfirmRequest } from './common';
import { focusItem, useKeepFocus } from './focus';
import { memories, MemoryDrawer, MemoryForm, MemorySettingsDialog, Quote, RetireDialog, TakeOverDialog, TypeTag, type SendMemory } from './KnowledgeDialogs';
import { ago, firstProject, placeKey, taskText, viewOf, writerLine, type MemoryPlace } from './knowledge-view';
import type { EventsListener } from './TerminalsPage';

const memoryTask = 'memory-task';

const kinds = { new: 'New', change: 'Change of', retire: 'Retire' } as const;

function ProposalRow({ one, now: known, busy, onAccept, onCorrect, onRefuse }: {
  one: PublicProposal; /** The accepted one with this name. */ now?: PublicMemory; busy: boolean;
  onAccept: (more?: Record<string, unknown>) => void; onCorrect: () => void; onRefuse: () => void;
}): ReactNode {
  const said = `“${one.description || known?.description || one.name}”`, beside = known && (one.kind !== 'new' || one.stale);
  return (
    <li className="app-proposal" data-focus-key={`proposal:${one.id}`}>
      <div className="app-cell">
        <span className="app-tags">
          <span className="app-strong app-path">{kinds[one.kind]}{one.kind === 'new' ? null : ` ${one.name}`}</span>
          <TypeTag memory={one} />
          {one.stale ? <Tag tone="warn">From an older text</Tag> : null}
        </span>
        <span className="app-muted app-text">{[writerLine(one.by), ago(one.by.at, Date.now())].filter(Boolean).join(' · ')}</span>
      </div>
      {one.stale ? <p>{known ? 'The memory was changed since this was proposed. Look at both.' : 'The memory it was made from is not there any more.'}</p> : null}
      {one.kind === 'retire' ? <Quote label="Why" text={one.reason} /> : null}
      {beside ? <Quote label="Now" description={known.description} text={known.text} /> : null}
      {one.kind === 'retire' ? null : <Quote label={beside ? 'Proposed' : undefined} description={one.description} text={one.text} />}
      {one.similar ? <p className="app-muted app-text">May say the same as: {one.similar.join(', ')}</p> : null}
      <div className="app-card-buttons">
        {!one.stale ? <Button size="sm" busy={busy} aria-label={`Accept ${said}`} onClick={() => onAccept()}>Accept</Button> : known ? (
          <Button size="sm" busy={busy} aria-label={one.kind === 'retire' ? `Retire anyway ${said}` : `Use this text ${said}`} onClick={() => onAccept({ from: known.version })}>{one.kind === 'retire' ? 'Retire anyway' : 'Use this text'}</Button>
        ) : null}
        {one.stale && one.kind === 'new' ? <Button size="sm" disabled={busy} aria-label={`Keep both ${said}`} onClick={() => onAccept({ separate: true })}>Keep both</Button> : null}
        {!one.stale && one.kind !== 'retire' ? <Button size="sm" disabled={busy} aria-label={`Correct ${said}`} onClick={onCorrect}>Correct…</Button> : null}
        <Button size="sm" variant="ghost" disabled={busy} aria-label={`Refuse ${said}`} onClick={onRefuse}>Refuse</Button>
      </div>
    </li>
  );
}

function MemoryRow({ memory, place, onOpen }: { memory: PublicMemory; place: MemoryPlace; onOpen: () => void }): ReactNode {
  return (
    <li data-focus-key={placeKey(place)}>
      <button type="button" className="app-memory" onClick={onOpen}>
        <span className="app-text app-memory-line">{memory.description}</span>
        <span className="app-muted app-text">{[writerLine(memory.by), ago(memory.checked ?? memory.by.at, Date.now())].filter(Boolean).join(' · ')}</span>
        {memory.type === 'project' ? null : <span className="app-tags"><TypeTag memory={memory} /></span>}
      </button>
    </li>
  );
}

function Part({ id, title, number, warn, hint, action, children }: { id: string; title: string; number: number; warn?: boolean; hint?: ReactNode; action?: ReactNode; children: ReactNode }): ReactNode {
  return (
    <section className="app-part" aria-labelledby={`knowledge-${id}`} data-state={warn ? 'needs' : undefined}>
      <div className="app-part-head">
        <h2 id={`knowledge-${id}`} className="app-group" {...(id === 'own' ? { tabIndex: -1, 'data-focus-home': '' } : {})}>{title} <Badge tone={warn ? 'warn' : 'neutral'}>{number}</Badge></h2>
        {action}
      </div>
      {hint ? <p className="app-muted">{hint}</p> : null}
      {children}
    </section>
  );
}

type OpenDialog =
  | { kind: 'settings' | 'new' | 'found' | 'task' }
  | { kind: 'correct'; one: PublicProposal }
  | { kind: 'change' | 'retire'; place: MemoryPlace }
  | { kind: 'confirm'; request: ConfirmRequest };

export interface KnowledgePageProps {
  /** The project that was chosen; undefined for the one that fits best. */
  project?: string;
  onProject: (project: string) => void;
  overview?: KnowledgeOverview;
  subscribe: (listener: EventsListener) => () => void;
  onOpenPage: (page: 'projects') => void;
}

export function KnowledgePage({ project: chosen, onProject, overview, subscribe, onOpenPage }: KnowledgePageProps): ReactNode {
  const api = useApi();
  const { agents } = useAgents();
  const projects = useLoad(() => api.get<ProjectsAnswer>('/api/projects'), []);
  const list = projects.state.status === 'ready' ? projects.state.data.projects : [];
  // What the page began with stays, also when something comes in for another project.
  const [begun, setBegun] = useState<string>();
  const best = firstProject(list.map(({ path }) => path), overview, agents[0]?.project);
  useEffect(() => { if (begun === undefined && best !== undefined && overview) setBegun(best); }, [begun, best, overview]);
  const wanted = chosen ?? begun ?? best, project = list.some(({ path }) => path === wanted) ? wanted : best;
  return (
    <Loaded state={projects.state} reload={projects.reload} what="projects">
      {() => (project === undefined ? (
        <>
          <PageHeader title="Knowledge" />
          <EmptyState
            icon="book" title="Add a project first" hint="Agents write down what they learn about a project, and the agents of your other accounts start with it."
            actions={<Button variant="primary" onClick={() => onOpenPage('projects')}>Open Projects</Button>}
          />
        </>
      ) : <ProjectMemory key={project} project={project} projects={list} overview={overview} onProject={onProject} subscribe={subscribe} />)}
    </Loaded>
  );
}

function ProjectMemory({ project, projects, overview, onProject, subscribe }: {
  project: string; projects: ProjectsAnswer['projects']; overview?: KnowledgeOverview; onProject: (project: string) => void; subscribe: KnowledgePageProps['subscribe'];
}): ReactNode {
  const api = useApi();
  const { drafts } = useAgents();
  const { state, reload, set } = useLoad(() => api.get<ProjectKnowledge>(`/api/knowledge?project=${encodeURIComponent(project)}`), [project]);
  const accounts = useLoad(() => api.get<AccountsAnswer>('/api/accounts'), []);
  const [words, setWords] = useState('');
  const [dialog, setDialog] = useState<OpenDialog>();
  const [open, setOpen] = useState<MemoryPlace>();
  const [problem, setProblem] = useState<{ title: string; text: string }>();
  const [working, setWorking] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  const next = useRef<string>(undefined);
  useKeepFocus(root);

  useEffect(() => subscribe(event => {
    if (event.type === 'hello' || (event.type === 'knowledge.changed' && (event.project === undefined || event.project === project))) reload();
  }), [subscribe, reload, project]);

  // The keyboard goes on at the next proposal when one was decided, and not at the start of the page.
  useEffect(() => {
    const key = next.current;
    if (key === undefined || working !== undefined || !root.current) return;
    next.current = undefined;
    if (document.activeElement === document.body || document.activeElement?.closest('[data-focus-home]')) focusItem(root.current, key);
  }, [working, state]);

  const name = projectName(project, projects), knowledge = state.status === 'ready' ? state.data : undefined;
  const claude = accounts.state.status === 'ready' ? accounts.state.data.accounts.filter(({ provider }) => provider === 'claude') : [];

  const send: SendMemory = async (path, body) => {
    const answer = await api.post<KnowledgeAnswer>(`/api/memory/${path}`, { project, ...body });
    set(answer.knowledge);
    if (answer.note) notify('This was saved, with a remark.', 'warn', answer.note);
    return answer;
  };
  /** For a button without a dialog: its error is shown on the page, or in the drawer when one is open. */
  async function attempt(key: string, title: string, request: () => Promise<void>): Promise<void> {
    setProblem(undefined);
    setWorking(key);
    try { await request(); } catch (failure) { setProblem({ title, text: messageOf(failure) }); } finally { setWorking(undefined); }
  }

  const memoryOf = ({ everyone, name: wanted }: MemoryPlace) => (everyone ? knowledge?.everyone : knowledge?.memories)?.find(item => item.name === wanted);
  const show = (place: MemoryPlace) => { setProblem(undefined); setOpen(place); };

  async function judge(one: PublicProposal, item: Record<string, unknown>): Promise<void> {
    const { problems = [] } = await send('judge', { items: [{ proposal: one.id, ...item }] });
    if (problems.length) throw new Error(problems[0].text);
    notify(item.accept === false ? 'Memory refused.' : one.kind === 'retire' ? 'Memory retired.' : 'Memory accepted.');
  }
  function decide(shown: readonly PublicProposal[], one: PublicProposal, item: Record<string, unknown>): void {
    const at = shown.indexOf(one), after = shown[at + 1] ?? shown[at - 1];
    next.current = after && `proposal:${after.id}`;
    void attempt(one.id, 'This was not decided', () => judge(one, item));
  }
  const acceptAll = (shown: readonly PublicProposal[]) => attempt('all', 'The memories were not accepted', async () => {
    const { problems = [] } = await send('judge', { items: shown.map(({ id }) => ({ proposal: id, accept: true })) });
    const done = shown.length - problems.length;
    if (problems.length) notify(`${memories(done)} accepted, ${problems.length} not.`, 'warn', problems[0].text); else notify(`${memories(done)} accepted.`);
  });

  /** Saved with the same words: the person says that it is right. */
  const right = (place: MemoryPlace, { description, text, type, version, state: was }: PublicMemory) => attempt(placeKey(place), 'The memory was not saved', async () => {
    await send('save', { everyone: place.everyone, name: place.name, from: version, description, text, type });
    notify(was === 'retired' ? 'Memory is used again.' : 'Memory checked.');
  });
  function askDelete(place: MemoryPlace, memory: PublicMemory): void {
    setDialog({
      kind: 'confirm', request: {
        title: 'Delete this memory for good?', confirmLabel: 'Delete for good', danger: true,
        body: <><Quote description={memory.description} /><p>Its text and all earlier texts are taken out of the history on this computer too. This cannot be undone.</p></>,
        run: async () => { await send('delete', { everyone: place.everyone, name: place.name, from: memory.version }); setOpen(undefined); notify('Memory deleted.'); }
      }
    });
  }

  const opened = open && memoryOf(open), target = dialog && 'place' in dialog ? memoryOf(dialog.place) : undefined;
  const banner = problem ? <ProblemBanner problem={problem} onClose={() => setProblem(undefined)} /> : null;
  const used = !!knowledge && (knowledge.memories.length > 0 || knowledge.proposals.length > 0);

  return (
    <div ref={root} className="app-knowledge">
      <PageHeader
        title="Knowledge" description="What agents wrote down about a project. The agents of your other accounts start with it."
        actions={knowledge ? (
          <>
            {knowledge.settings.on || used ? <Button icon="settings" disabled={accounts.state.status !== 'ready'} onClick={() => setDialog({ kind: 'settings' })}>Settings…</Button> : null}
            {knowledge.settings.on ? <Button variant="primary" icon="plus" onClick={() => setDialog({ kind: 'new' })}>New memory</Button> : null}
            {knowledge.settings.on ? <MenuButton variant="icon" align="end" label="More of Knowledge" items={[{ label: 'Take over from Claude Code…', onSelect: () => setDialog({ kind: 'found' }) }]} /> : null}
          </>
        ) : undefined}
      />
      <div className="app-stack app-groups">
        <div className="app-knowledge-bar">
          <Select
            size="sm" label="Project" hideLabel icon="folder" value={project} onChange={event => onProject(event.target.value)}
            options={projects.map(({ path }) => { const waiting = overview?.projects.find(item => item.project === path)?.waiting; return { value: path, label: `${projectName(path, projects)}${waiting ? ` (${waiting} to check)` : ''}` }; })}
          />
          {knowledge && (used || knowledge.everyone.length) ? <SearchInput size="sm" value={words} labels={{ search: 'Search memories' }} placeholder="Search memories" onChange={event => setWords(event.target.value)} onClear={() => setWords('')} /> : null}
        </div>
        {opened ? null : banner}
        <Loaded state={state} reload={reload} what="memories">
          {data => {
            const view = viewOf(data, words), ready = view.proposals.filter(({ stale }) => !stale);
            const nothing = !!words.trim() && !view.proposals.length && !view.own.length && !view.everyone.length && !view.retired.length;
            return (
              <div className="app-stack app-groups">
                {data.problems.length ? <Banner tone="warn" title="A part of the memory cannot be read"><ul className="app-conflicts">{data.problems.map(text => <li key={text} className="app-text">{text}</li>)}</ul></Banner> : null}
                {data.lost.map(({ id, path, memories: number }) => (
                  <Banner
                    key={id} tone="info" title="There is memory of a folder that is not in the list any more"
                    action={<Button disabled={working !== undefined} onClick={() => { void attempt(id, 'The memory was not connected', async () => { await send('connect', { id }); notify(`${name} has this memory now.`); }); }}>Use it here</Button>}
                  >
                    <span className="app-path"><span className="app-mono">{path}</span>, {memories(number)}. Use it here when {name} is the same project in another place.</span>
                  </Banner>
                ))}
                {!data.settings.on && !used ? (
                  <EmptyState
                    icon="book" title={`Shared memory is off for ${name}`}
                    hint="With it, agents write down what they learn, such as which port the tests need. You accept it, and the agents of all accounts that you tick start with it."
                    actions={<Button variant="primary" disabled={accounts.state.status !== 'ready'} onClick={() => setDialog({ kind: 'settings' })}>Set up shared memory</Button>}
                  />
                ) : null}
                {!data.settings.on && used ? (
                  <Banner tone="info" title={`Shared memory is off for ${name}`} action={<Button disabled={accounts.state.status !== 'ready'} onClick={() => setDialog({ kind: 'settings' })}>Set up shared memory</Button>}>
                    No agent gets what is here.
                  </Banner>
                ) : null}
                {nothing ? <EmptyState icon="search" title={`No memory has all of “${words.trim()}”`} actions={<Button onClick={() => setWords('')}>Show all</Button>} /> : null}
                {view.proposals.length ? (
                  <Part
                    id="check" title="To check" number={view.proposals.length} warn
                    hint={data.settings.atOnce ? 'The others get these already, marked “not checked”.' : 'The others get these when you accept them.'}
                    action={ready.length && view.proposals.length > 1 ? (
                      <Button size="sm" busy={working === 'all'} disabled={working !== undefined} title={ready.length < view.proposals.length ? 'Those from an older text stay here' : undefined} onClick={() => { void acceptAll(ready); }}>
                        {ready.length === view.proposals.length ? `Accept all ${ready.length}` : `Accept ${ready.length}`}
                      </Button>
                    ) : undefined}
                  >
                    <List className="app-rows" gap={0}>
                      {view.proposals.map(one => (
                        <ProposalRow
                          key={one.id} one={one} now={data.memories.find(item => item.name === one.name)} busy={working === one.id || working === 'all'}
                          onAccept={more => decide(view.proposals, one, { accept: true, ...more })} onRefuse={() => decide(view.proposals, one, { accept: false })} onCorrect={() => setDialog({ kind: 'correct', one })}
                        />
                      ))}
                    </List>
                  </Part>
                ) : null}
                {view.again.length ? (
                  <Part id="again" title="Check again" number={view.again.length} hint="Nobody said for 90 days that these are right. They count until you retire them.">
                    <List className="app-rows" gap={0}>
                      {view.again.map(memory => {
                        const place = { everyone: false, name: memory.name };
                        return (
                          <li key={memory.name} className="app-proposal" data-focus-key={`again:${memory.name}`}>
                            <Quote description={memory.description} text={memory.text} />
                            <div className="app-card-buttons">
                              <Button size="sm" busy={working === placeKey(place)} onClick={() => { void right(place, memory); }}>Still right</Button>
                              <Button size="sm" variant="ghost" onClick={() => setDialog({ kind: 'retire', place })}>Retire…</Button>
                            </div>
                          </li>
                        );
                      })}
                    </List>
                  </Part>
                ) : null}
                {view.own.length ? (
                  <Part id="own" title="Memories" number={view.own.length} hint={`Agents in ${name} get what is new at their next start, or when they look for it.`}>
                    <List className="app-rows" gap={0}>
                      {view.own.map(memory => { const place = { everyone: false, name: memory.name }; return <MemoryRow key={memory.name} memory={memory} place={place} onOpen={() => show(place)} />; })}
                    </List>
                  </Part>
                ) : data.settings.on && !words.trim() && !view.proposals.length ? (
                  <EmptyState
                    icon="book" title="Nothing is written down yet" hint={`Agents in ${name} write here what the others should know, and you check it. You can also write the first one yourself.`}
                    actions={<Button onClick={() => setDialog({ kind: 'new' })}>Write the first memory</Button>}
                  />
                ) : null}
                {view.everyone.length ? (
                  <Part id="everyone" title="For all projects" number={view.everyone.length} hint="Every project that shares memory gets these.">
                    <List className="app-rows" gap={0}>
                      {view.everyone.map(memory => { const place = { everyone: true, name: memory.name }; return <MemoryRow key={memory.name} memory={memory} place={place} onOpen={() => show(place)} />; })}
                    </List>
                  </Part>
                ) : null}
                {view.retired.length ? (
                  <section aria-labelledby="knowledge-retired">
                    <h2 id="knowledge-retired" className="x-sr-only">Retired</h2>
                    <Disclosure title="Retired" count={view.retired.length} {...(words.trim() ? { expanded: true } : {})}>
                      <List className="app-rows" gap={0}>
                        {view.retired.map(({ memory, everyone }) => { const place = { everyone, name: memory.name }; return <MemoryRow key={placeKey(place)} memory={memory} place={place} onOpen={() => show(place)} />; })}
                      </List>
                    </Disclosure>
                  </section>
                ) : null}
              </div>
            );
          }}
        </Loaded>
      </div>

      {opened && open ? (
        <MemoryDrawer
          memory={opened} everyone={open.everyone} project={project} problem={banner} busy={working !== undefined} onClose={() => { setProblem(undefined); setOpen(undefined); }}
          actions={{
            change: () => setDialog({ kind: 'change', place: open }), retire: () => setDialog({ kind: 'retire', place: open }), right: () => { void right(open, opened); }, remove: () => askDelete(open, opened),
            task: () => { drafts.set(memoryTask, { title: [...opened.description].slice(0, limits.title).join(''), text: taskText(opened) }); setDialog({ kind: 'task' }); },
            bringBack: ({ memory: { description, text, type } }) => {
              void attempt(placeKey(open), 'The text was not brought back', async () => { await send('save', { everyone: open.everyone, name: open.name, from: opened.version, description, text, type }); notify('The earlier text is back.'); });
            }
          }}
        />
      ) : null}
      {dialog?.kind === 'settings' && knowledge ? <MemorySettingsDialog name={name} settings={knowledge.settings} accounts={claude} send={send} onClose={() => setDialog(undefined)} /> : null}
      {dialog?.kind === 'new' ? (
        <MemoryForm title="New memory" submit="Save" place project={name} onClose={() => setDialog(undefined)} onSave={async (said, { everyone }) => { await send('save', { ...said, everyone }); notify('Memory saved.'); }} />
      ) : null}
      {dialog?.kind === 'correct' ? (
        <MemoryForm
          title="Correct and accept" submit="Accept" begin={dialog.one} place={dialog.one.kind === 'new'} project={name} onClose={() => setDialog(undefined)}
          onSave={(said, { everyone }) => judge(dialog.one, { accept: true, ...said, ...(everyone ? { everyone } : {}) })}
        />
      ) : null}
      {dialog?.kind === 'change' && target ? (
        <MemoryForm
          title="Change this memory" submit="Save" begin={target} live={target} project={name} onClose={() => setDialog(undefined)}
          onSave={async (said, { from }) => { await send('save', { ...said, from, everyone: dialog.place.everyone, name: dialog.place.name }); notify('Memory changed.'); }}
        />
      ) : null}
      {dialog?.kind === 'retire' && target ? (
        <RetireDialog
          memory={target} onClose={() => setDialog(undefined)}
          onRetire={async reason => { await send('retire', { everyone: dialog.place.everyone, name: dialog.place.name, from: target.version, reason }); notify('Memory retired.'); }}
        />
      ) : null}
      {dialog?.kind === 'found' ? <TakeOverDialog project={project} name={name} send={send} onClose={() => setDialog(undefined)} onTaken={number => notify(`${memories(number)} taken over.`)} /> : null}
      {dialog?.kind === 'task' ? <NewTaskDialog projects={projects} project={project} draft={memoryTask} onClose={() => setDialog(undefined)} /> : null}
      {dialog?.kind === 'confirm' ? <ConfirmDialog request={dialog.request} onClose={() => setDialog(undefined)} /> : null}
    </div>
  );
}
