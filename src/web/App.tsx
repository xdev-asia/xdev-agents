import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AppShell, Banner, BrandMark, EmptyState, NavList, ServiceStatus, Spinner, ThemeSwitch, Toaster,
  applyTheme, resolveTheme, systemPrefersDark, watchSystemTheme, type ThemePreference
} from '@xdev-asia/ui';
import { appName, storageKeys } from '../names';
import { AccountsPage } from './AccountsPage';
import { AgentsContext, useAgentsData } from './agents-data';
import { AgentsPage, type AgentsPlace } from './AgentsPage';
import { count, needing, pageTitle } from './agents-view';
import { ApiContext, Boundary } from './common';
import { KnowledgePage } from './KnowledgePage';
import { useKnowledgeData } from './knowledge-data';
import type { Matter } from './notifications';
import { useNotices } from './NotifyMe';
import { ProjectsPage } from './ProjectsPage';
import { browserEnv, connectEvents, createApi, DaemonLink, sessionTexts, startSession, type EventsState, type SessionStart } from './session';
import { SettingsPage } from './SettingsPage';
import { TerminalsPage, type EventsListener } from './TerminalsPage';

type Page = 'agents' | 'knowledge' | 'terminals' | 'accounts' | 'projects' | 'settings';

const pages: Array<{ id: Page; label: string; icon: 'agents' | 'book' | 'terminal' | 'accounts' | 'folder' | 'settings' }> = [
  { id: 'agents', label: 'Agents', icon: 'agents' },
  { id: 'knowledge', label: 'Knowledge', icon: 'book' },
  { id: 'terminals', label: 'Terminals', icon: 'terminal' },
  { id: 'accounts', label: 'Accounts', icon: 'accounts' },
  { id: 'projects', label: 'Projects', icon: 'folder' },
  { id: 'settings', label: 'Settings', icon: 'settings' }
];

/** The theme preference, kept in localStorage (per origin); `data-theme` on the root follows it, and the system when set to `system`. */
function useTheme(): [ThemePreference, (value: ThemePreference) => void] {
  const [preference, setPreference] = useState<ThemePreference>(() => {
    try {
      const stored = localStorage.getItem(storageKeys.theme);
      return stored === 'dark' || stored === 'light' || stored === 'system' ? stored : 'dark';
    } catch { return 'dark'; }
  });
  useEffect(() => {
    const paint = (dark: boolean) => applyTheme(document.documentElement, resolveTheme(preference, dark));
    paint(systemPrefersDark(window.matchMedia.bind(window)));
    if (preference !== 'system') return;
    return watchSystemTheme(window.matchMedia.bind(window), paint);
  }, [preference]);
  const choose = useCallback((value: ThemePreference) => {
    setPreference(value);
    try { localStorage.setItem(storageKeys.theme, value); } catch { /* private mode: the choice lasts for this visit */ }
  }, []);
  return [preference, choose];
}

const connectionStatus: Record<EventsState, { tone: 'ok' | 'warn' | 'danger' | 'neutral'; label: string }> = {
  connecting: { tone: 'neutral', label: 'Connecting' },
  open: { tone: 'ok', label: 'Connected' },
  reconnecting: { tone: 'warn', label: 'Reconnecting' },
  'signed-out': { tone: 'danger', label: 'Signed out' },
  unproven: { tone: 'danger', label: 'Daemon not proven' }
};

function SignedOut({ start }: { start: Exclude<SessionStart, { status: 'ready' }> }): ReactNode {
  const texts = sessionTexts(navigator.userAgent);
  return (
    <main className="app-center">
      <EmptyState
        size="center" icon="lock" headingLevel={1}
        title={start.status === 'unproven' ? 'This port did not prove it is your daemon' : texts.signInTitle}
        hint={texts.signInHint}
      />
      {start.status === 'unproven' ? <Banner tone="danger" title="The session was not sent">{start.message}</Banner> : <p className="app-muted">{start.message}</p>}
    </main>
  );
}

function Shell({ session, onEnded }: { session: Extract<SessionStart, { status: 'ready' }>['session']; onEnded: (start: Exclude<SessionStart, { status: 'ready' }>) => void }): ReactNode {
  const env = useMemo(browserEnv, []);
  const texts = sessionTexts(env.userAgent);
  const [page, setPage] = useState<Page>('agents');
  const [place, setPlace] = useState<AgentsPlace>({ tab: 'agents', project: '' });
  /** The project whose memory is shown. */
  const [knowledgeOf, setKnowledgeOf] = useState<string>();
  const [navOpen, setNavOpen] = useState(false);
  const [terminal, setTerminal] = useState<string | undefined>(undefined);
  const [connection, setConnection] = useState<EventsState>('connecting');
  const [theme, setTheme] = useTheme();
  const [version, setVersion] = useState('');
  const listeners = useRef(new Set<EventsListener>());
  // One link for the API and the events socket: at the start, and after a reconnect or a failed call, the next call proves the daemon first.
  const link = useMemo(() => new DaemonLink(true), []);
  const api = useMemo(
    () => createApi(env, session, () => onEnded({ status: 'signed-out', message: texts.sessionEnded }), link),
    [env, session, onEnded, link, texts]
  );

  useEffect(() => {
    const connected = connectEvents(env, session, {
      onState(state) {
        setConnection(state);
        if (state === 'signed-out') onEnded({ status: 'signed-out', message: texts.sessionEnded });
        if (state === 'unproven') onEnded({ status: 'unproven', message: texts.unproven });
      },
      onMessage(message) {
        if (message.channel === 'events') for (const listener of listeners.current) listener(message);
      }
    }, link);
    return () => connected.close();
  }, [env, session, onEnded, link, texts]);

  useEffect(() => {
    let live = true;
    api.get<{ version?: string }>('/api/status').then(status => { if (live && status.version) setVersion(status.version); }, () => undefined);
    return () => { live = false; };
  }, [api]);

  const subscribe = useCallback((listener: EventsListener) => {
    listeners.current.add(listener);
    return () => { listeners.current.delete(listener); };
  }, []);

  const agents = useAgentsData(api, subscribe);
  const knowledge = useKnowledgeData(api, subscribe), toCheck = knowledge.overview?.waiting ?? 0;
  const title = pageTitle(agents.agents), waiting = needing(agents.agents).length;
  const waits = waiting ? `${waiting} ${waiting === 1 ? 'agent needs' : 'agents need'} you` : undefined;
  useEffect(() => {
    document.title = title;
    return () => { document.title = appName; };
  }, [title]);

  useNotices(agents, knowledge.news, useCallback(({ agent, task, knowledge: project }: Matter) => {
    if (project === undefined) setPlace(current => ({ ...current, agent, show: { task } })); else setKnowledgeOf(project);
    setPage(project === undefined ? 'agents' : 'knowledge');
    setNavOpen(false);
  }, []));
  const marks: Partial<Record<Page, { tone: 'warn'; toneLabel: string; count?: number }>> = {
    ...(waits ? { agents: { tone: 'warn', toneLabel: waits } } : {}),
    ...(toCheck ? { knowledge: { tone: 'warn', toneLabel: `${count(toCheck, 'memory', 'memories')} to check`, count: toCheck } } : {})
  };

  const signOut = useCallback(async (everywhere: boolean) => {
    await api.post(everywhere ? '/api/session/end-all' : '/api/session/end');
    env.storage.removeItem(storageKeys.session);
    onEnded({ status: 'signed-out', message: texts.signedOutByUser });
  }, [api, env, onEnded, texts]);

  const status = connectionStatus[connection];
  const choose = (next: Page) => {
    // From an open agent, Agents leads back to the list.
    if (next === 'agents' && page === 'agents') setPlace(current => ({ ...current, agent: undefined }));
    setPage(next);
    setNavOpen(false);
  };

  const openTerminal = (id: string) => { setTerminal(id); choose('terminals'); };

  return (
    <ApiContext.Provider value={api}>
      <AgentsContext.Provider value={agents}>
      <AppShell
        navOpen={navOpen} onNavOpenChange={setNavOpen}
        brand={<><BrandMark size={20} /><span>{appName}</span></>}
        nav={<NavList title="Pages" value={page} onSelect={id => choose(id as Page)} items={pages.map(item => ({ ...item, ...marks[item.id] }))} />}
        navFooter={<ServiceStatus tone={status.tone} label={status.label} detail={version ? `v${version}` : undefined} />}
        actions={<ThemeSwitch variant="icons" value={theme} onChange={setTheme} />}
      >
        <Boundary key={page} what={`${page} page`}>
        <p className="x-sr-only" role="status">{waits}</p>
        {page === 'agents' ? (
          <AgentsPage place={place} onPlace={setPlace} subscribe={subscribe} onOpenPage={choose} onOpenTerminal={openTerminal} />
        ) : page === 'knowledge' ? (
          <KnowledgePage project={knowledgeOf} onProject={setKnowledgeOf} overview={knowledge.overview} subscribe={subscribe} onOpenPage={choose} />
        ) : page === 'terminals' ? (
          <TerminalsPage selected={terminal} onSelect={setTerminal} subscribe={subscribe} onOpenAccounts={() => choose('accounts')} />
        ) : page === 'accounts' ? (
          <AccountsPage subscribe={subscribe} onOpened={openTerminal} />
        ) : page === 'projects' ? (
          <ProjectsPage />
        ) : (
          <SettingsPage onSignOut={signOut} signInAgain={texts.signInAgain} />
        )}
        </Boundary>
      </AppShell>
      </AgentsContext.Provider>
    </ApiContext.Provider>
  );
}

export function App(): ReactNode {
  const [start, setStart] = useState<SessionStart | undefined>(undefined);
  useTheme(); // paints the stored theme on the sign-in screen too; the shell's switch changes it
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void startSession(browserEnv()).then(setStart);
  }, []);
  // The first sign-out message wins: a second call (the socket and the API both see a refused secret) changes nothing.
  const ended = useCallback((next: Exclude<SessionStart, { status: 'ready' }>) => setStart(current => (current && current.status !== 'ready' ? current : next)), []);
  return (
    <>
      {!start ? (
        <main className="app-center"><Spinner size="md" label="Starting" /></main>
      ) : start.status === 'ready' ? (
        <Shell session={start.session} onEnded={ended} />
      ) : (
        <SignedOut start={start} />
      )}
      <Toaster />
    </>
  );
}
