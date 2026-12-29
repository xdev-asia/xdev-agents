import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { Banner, Button, IconButton, Kbd, SearchInput, Switch, onThemeChange, readThemeColors } from '@xdev-asia/ui';
import { storageKeys } from '../names';
import type { PublicTerminalInfo, TerminalsAnswer, TicketAnswer } from './api-types';
import { leaveTerminal } from './focus';
import { sanitizePaste } from './paste';
import { b64url } from './session';
import { linkTarget, parseStreamMessage, sameSize, sizeMessage, sizeToApply, streamAddress, streamProtocols, usableSize, type TerminalSize } from './terminal-stream';
import { ConfirmDialog, messageOf, notify, useApi } from './common';

type Connection = 'connecting' | 'live' | 'closed' | 'exited';

/** How long a stream may take to open. The terminal host is on this computer. */
const openMs = 10_000;

const readsAloud = (): boolean => { try { return localStorage.getItem(storageKeys.screenReader) === 'on'; } catch { return false; } };

const themeTokens = ['--bg-0', '--text-1', '--accent', '--font-mono'] as const;

/** The colours of the terminal from the page's tokens, so it follows the dark and light theme. A value xterm cannot read is left out. */
function terminalTheme(root: Element): { background?: string; foreground?: string; cursor?: string; cursorAccent?: string; selectionBackground?: string } {
  const colors = readThemeColors(root, themeTokens);
  const hex = (value: string | undefined) => (value && /^#[0-9a-f]{6}$/i.test(value.trim()) ? value.trim() : undefined);
  const background = hex(colors['--bg-0']), foreground = hex(colors['--text-1']), accent = hex(colors['--accent']);
  return {
    ...(background ? { background, cursorAccent: background } : {}), ...(foreground ? { foreground } : {}),
    ...(accent ? { cursor: accent, selectionBackground: `${accent}66` } : {})
  };
}

/**
 * One terminal of the pty host shown with xterm.js: a ticket from the daemon, a WebSocket to the pty host at
 * `/term/<id>`, binary frames out, input and the size in. Only a shown terminal has a stream; closing the view closes it.
 */
export function TerminalView({ terminal, onSize }: { terminal: PublicTerminalInfo; /** Must keep its identity: it is read when the view opens. */ onSize?: (size: TerminalSize & { terminal: string }) => void }): ReactNode {
  const api = useApi();
  const host = useRef<HTMLDivElement>(null);
  const leaveId = useId();
  const [connection, setConnection] = useState<Connection>('connecting');
  const [detail, setDetail] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  // The page may not reach the port of the terminals, because it was loaded before the daemon had one: only a new page may.
  const [outdated, setOutdated] = useState(false);
  const [reader, setReader] = useState(readsAloud);
  const [link, setLink] = useState<string>();
  const tools = useRef<{ term: Terminal; search: SearchAddon } | undefined>(undefined);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    setConnection('connecting');
    setDetail('');
    setOutdated(false);
    const term = new Terminal({
      cursorBlink: true, scrollback: 5_000, allowProposedApi: false,
      cols: terminal.cols, rows: terminal.rows,
      fontFamily: readThemeColors(element, themeTokens)['--font-mono'] || 'monospace', fontSize: 13,
      theme: terminalTheme(element), screenReaderMode: readsAloud(),
      // A link whose text can be anything (OSC 8): the person sees the address before it opens. The own way of xterm.js opens an empty
      // window first, which the desktop app refuses.
      linkHandler: { activate: (_event, uri) => setLink(linkTarget(uri)) }
    });
    const fit = new FitAddon(), search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(new WebLinksAddon((_event, uri) => {
      // Program output is not trusted: only an http: or https: address is opened (not javascript:, data:, file:, and so on).
      const target = linkTarget(uri);
      if (target) window.open(target, '_blank', 'noopener,noreferrer');
    }));
    term.open(element);
    tools.current = { term, search };

    const hostname = location.hostname;
    const tab = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const encoder = new TextEncoder();
    let socket: WebSocket | undefined, dead = false, over = false, opening: ReturnType<typeof setTimeout> | undefined, proposed: TerminalSize | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined, settle: ReturnType<typeof setTimeout> | undefined;

    const local = (): TerminalSize => ({ cols: term.cols, rows: term.rows });
    const open = () => socket?.readyState === WebSocket.OPEN;

    /** Reads the terminal's size from the list: the pty host does not tell the tab that proposed it (see `sizeToApply`). */
    const follow = () => {
      clearTimeout(settle);
      settle = setTimeout(() => {
        api.get<TerminalsAnswer>('/api/terminals').then(answer => {
          const listed = answer.terminals.find(item => item.id === terminal.id);
          const next = dead ? undefined : sizeToApply(listed, local());
          if (next) term.resize(next.cols, next.rows);
        }, () => undefined);
      }, 150);
    };

    const propose = () => {
      const size = usableSize(fit.proposeDimensions());
      if (!size || !open()) return;
      if (!sameSize(size, proposed)) { socket!.send(sizeMessage(size)); proposed = size; }
      if (!sameSize(size, local())) follow();
    };

    const refit = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(propose, 100); });
    refit.observe(element);

    // Input is UTF-8 bytes. The tab that types last owns the size, so its proposal goes first.
    const send = (bytes: Uint8Array) => {
      if (!open()) return;
      propose();
      socket!.send(bytes);
    };
    const disposables = [
      term.onData(data => send(encoder.encode(data))),
      term.onBinary(data => send(Uint8Array.from(data, char => char.charCodeAt(0)))),
      term.onResize(size => onSize?.({ terminal: terminal.id, cols: size.cols, rows: size.rows }))
    ];

    // Paste: the end-of-paste mark is removed and a paste over 1 MB is refused, before xterm.js brackets and sends it.
    const onPaste = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const result = sanitizePaste(event.clipboardData?.getData('text/plain') ?? '');
      if (!result.ok) { notify('The paste was not sent.', 'danger', result.reason); return; }
      if (result.text) term.paste(result.text);
    };
    term.element?.addEventListener('paste', onPaste, true);

    const unTheme = onThemeChange(document.documentElement, () => { term.options.theme = terminalTheme(element); });

    function handleText(text: string): void {
      const message = parseStreamMessage(text);
      if (!message) return;
      if (message.type === 'screen') {
        // The mirror's screen at its size, then live frames from exactly where it ends.
        term.reset();
        term.resize(message.cols, message.rows);
        term.write(message.data);
        follow();
      } else if (message.type === 'size') {
        term.resize(message.cols, message.rows);
      } else if (message.type === 'exit') {
        setConnection('exited');
        setDetail(message.code === undefined ? 'The program ended.' : `The program ended with code ${message.code}.`);
      } else {
        notify('The terminal reported an error.', 'danger', message.message);
      }
    }

    /** The stream is gone, or never came. Only the first word about it counts: a browser may tell of an error, a close, or both. */
    const lost = (reason: string) => {
      if (dead || over) return;
      over = true;
      clearTimeout(opening);
      setConnection(current => (current === 'exited' ? current : 'closed'));
      setDetail(current => current || reason);
      try { socket?.close(); } catch { /* already closed */ }
    };
    // What the CSP of the page does not allow gives no reason and no `close`, only this event and an `error`.
    const onRefused = (event: SecurityPolicyViolationEvent) => {
      if (event.effectiveDirective === 'connect-src' && event.blockedURI.startsWith('ws:')) setOutdated(true);
    };
    document.addEventListener('securitypolicyviolation', onRefused);

    void (async () => {
      let ticket: TicketAnswer;
      try {
        ticket = await api.post<TicketAnswer>('/api/terminals/ticket', { terminal: terminal.id, tab });
      } catch (error) {
        lost(messageOf(error));
        return;
      }
      if (dead) return;
      const unreachable = 'The terminal could not be reached.';
      let opened: WebSocket;
      try { opened = new WebSocket(streamAddress(hostname, ticket.port, terminal.id), streamProtocols(ticket.ticket)); } catch { lost(unreachable); return; }
      opened.binaryType = 'arraybuffer';
      socket = opened;
      opening = setTimeout(() => lost(unreachable), openMs);
      let live = false;
      opened.onopen = () => { live = true; clearTimeout(opening); setConnection(current => (current === 'exited' ? current : 'live')); propose(); };
      opened.onmessage = event => {
        if (typeof event.data === 'string') handleText(event.data);
        else term.write(new Uint8Array(event.data as ArrayBuffer));
      };
      opened.onerror = opened.onclose = () => lost(live ? 'The connection to the terminal ended.' : unreachable);
    })();

    return () => {
      dead = true;
      clearTimeout(timer);
      clearTimeout(settle);
      clearTimeout(opening);
      document.removeEventListener('securitypolicyviolation', onRefused);
      refit.disconnect();
      unTheme();
      term.element?.removeEventListener('paste', onPaste, true);
      for (const disposable of disposables) disposable.dispose();
      try { socket?.close(); } catch { /* already closed */ }
      tools.current = undefined;
      term.dispose();
    };
  }, [terminal.id, attempt, api]);

  function readAloud(on: boolean): void {
    setReader(on);
    if (tools.current) tools.current.term.options.screenReaderMode = on;
    try { if (on) localStorage.setItem(storageKeys.screenReader, 'on'); else localStorage.removeItem(storageKeys.screenReader); } catch { /* private mode: it lasts for this terminal */ }
  }

  const find = (backwards: boolean, incremental = false) => {
    const current = tools.current;
    if (!current || !query) return;
    if (backwards) current.search.findPrevious(query);
    else current.search.findNext(query, { incremental });
  };

  return (
    <div className="app-term">
      <div className="app-term-bar">
        <SearchInput
          size="sm" value={query} placeholder="Find in the terminal" aria-label="Find in the terminal"
          onChange={event => { setQuery(event.target.value); if (event.target.value) tools.current?.search.findNext(event.target.value, { incremental: true }); }}
          onClear={() => setQuery('')}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); find(event.shiftKey); } }}
        />
        <IconButton icon="arrow-up" size="sm" label="Previous match" onClick={() => find(true)} />
        <IconButton icon="arrow-down" size="sm" label="Next match" onClick={() => find(false)} />
        <span className="app-term-reader"><Switch label="Screen reader" checked={reader} onChange={event => readAloud(event.target.checked)} /></span>
        <span className="app-muted app-term-leave" id={leaveId}><Kbd>F6</Kbd> leaves the terminal</span>
      </div>
      {connection === 'closed' ? (
        <Banner
          tone="warn" title="This terminal is not connected"
          action={outdated
            ? <Button variant="secondary" onClick={() => location.reload()}>Load the page again</Button>
            : <Button variant="secondary" onClick={() => setAttempt(value => value + 1)}>Reconnect</Button>}
        >
          {outdated ? 'This page was loaded before the terminals were ready, so it may not connect to them. A page that is loaded again may.' : detail}
        </Banner>
      ) : null}
      {connection === 'exited' ? <Banner tone="info" title="This terminal has ended">{detail} Close it when you are done reading.</Banner> : null}
      <div
        ref={host} className="app-term-host" role="region" aria-label={`Terminal ${terminal.name}`} aria-describedby={leaveId} aria-busy={connection === 'connecting'}
        // The program gets every other key, Tab too, so there has to be one that leads out. Caught before xterm.js sees it.
        onKeyDownCapture={event => {
          if (event.key !== 'F6' || event.ctrlKey || event.altKey || event.metaKey) return;
          event.preventDefault();
          event.stopPropagation();
          leaveTerminal(event.currentTarget, event.shiftKey);
        }}
      />
      {link === undefined ? null : (
        <ConfirmDialog
          onClose={() => setLink(undefined)}
          request={{
            title: 'Open this address?', confirmLabel: 'Open address', run: async () => { window.open(link, '_blank', 'noopener,noreferrer'); },
            body: <><p>The program in the terminal made this link. Its text can say something else than where it leads.</p><p className="app-box app-mono app-path">{link}</p></>
          }}
        />
      )}
    </div>
  );
}
