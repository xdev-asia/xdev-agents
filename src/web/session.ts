/**
 * The page's part of the sign-in: trade the one-time code for the session secret and drop `#code=` from the address at once, keep the
 * secret in sessionStorage (per origin, not a cookie), prove the daemon before the secret is sent again, send it as a bearer header on
 * HTTP and in a subprotocol on `/ws`. While the daemon is away the secret is only in the memory of the page: whatever program takes the
 * port then is the same origin for the browser, and a page of it could read the storage of this tab.
 *
 * Everything the browser provides comes in through `SessionEnv`, so the tests drive this with a jsdom window and a fake socket.
 */
import { appName, commandName, desktopMarker, protocols, storageKeys } from '../names';

const open = `${commandName} open`;
const silent = 'The daemon did not answer. Is it still running?';
const unproven = `The program on this port could not prove it is your ${appName} daemon. The session was not sent.`;

/** Every text of the page that names the way back in. */
export interface SessionTexts {
  /** Not signed in (no code, no stored session). */
  signedOut: string;
  /** The program on the port could not prove it is the daemon. */
  unproven: string;
  /** The one-time code was refused. */
  refusedCode: string;
  /** The daemon refused the secret while the page was open (a 401, or `/ws` closed with 4401): the session expired or was ended. */
  sessionEnded: string;
  /** After the page's own Sign out. */
  signedOutByUser: string;
  /** The sign-in screen's title. */
  signInTitle: string;
  /** The sign-in screen's hint. */
  signInHint: string;
  /** The sentence the Sign out and Sign out everywhere descriptions end with. */
  signInAgain: string;
}

const browserTexts: SessionTexts = {
  signedOut: `Not signed in. Run ${open}.`,
  unproven: `${unproven} Run ${open}.`,
  refusedCode: `The code was not accepted. Run ${open} again.`,
  sessionEnded: `Your session ended. Run ${open}.`,
  signedOutByUser: `Signed out. Run ${open} to sign in again.`,
  signInTitle: `Sign in with ${open}`,
  signInHint: `Run ${open} in a terminal. It opens this page with a one-time code.`,
  signInAgain: `Run ${open} to sign in again.`
};

const desktopTexts: SessionTexts = {
  signedOut: 'Not signed in. Choose Sign in again in the app menu.',
  unproven: `${unproven} Choose Sign in again in the app menu.`,
  refusedCode: 'The code was not accepted. Choose Sign in again in the app menu.',
  sessionEnded: 'Your session ended. Choose Sign in again in the app menu.',
  signedOutByUser: 'Signed out. Choose Sign in again in the app menu to sign in again.',
  signInTitle: 'Sign in from the app menu',
  signInHint: 'Choose Sign in again in the app menu. It opens this page with a one-time code.',
  signInAgain: 'Choose Sign in again in the app menu to sign in again.'
};

/**
 * The texts that name the way back in: the command in a browser, the app menu in the desktop app (its user agent has the marker).
 * Every such text of the page comes from here.
 */
export function sessionTexts(userAgent?: string): SessionTexts {
  return userAgent?.includes(desktopMarker) ? desktopTexts : browserTexts;
}

export interface StoredSession {
  id: string;
  secret: string;
}

export interface SessionEnv {
  location: Pick<Location, 'hash' | 'pathname' | 'search' | 'port' | 'host' | 'hostname'>;
  history: Pick<History, 'replaceState'>;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  fetch: (path: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>;
  crypto: Pick<Crypto, 'getRandomValues' | 'subtle'>;
  WebSocket: new (address: string, protocols?: string | string[]) => WebSocket;
  /** `navigator.userAgent`; picks the texts of `sessionTexts`. */
  userAgent?: string;
}

export function browserEnv(): SessionEnv {
  return {
    location, history, storage: sessionStorage, crypto, WebSocket, userAgent: navigator.userAgent,
    fetch: (path, init) => fetch(path, init)
  };
}

export function b64url(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function readSession(storage: SessionEnv['storage']): StoredSession | undefined {
  try {
    const value = JSON.parse(storage.getItem(storageKeys.session) || 'null');
    return value && typeof value.id === 'string' && value.id && typeof value.secret === 'string' && value.secret ? { id: value.id, secret: value.secret } : undefined;
  } catch { return undefined; }
}

const json = { 'Content-Type': 'application/json' };

function storeSession({ storage }: Pick<SessionEnv, 'storage'>, { id, secret }: StoredSession): void {
  storage.setItem(storageKeys.session, JSON.stringify({ id, secret }));
}

async function trade(env: SessionEnv, code: string): Promise<void> {
  const response = await env.fetch('/api/session', { method: 'POST', headers: json, body: JSON.stringify({ code }) });
  if (!response.ok) throw new Error(sessionTexts(env.userAgent).refusedCode);
  const answer = await response.json() as { id: string; secret: string };
  storeSession(env, answer);
}

/**
 * What the program on the port said: `proven`, it is the daemon and has this session; `unknown`, it knows no such session; `wrong`, it could
 * not prove itself; `silent`, nothing answered, as while the daemon starts again.
 */
export type Proof = 'proven' | 'unknown' | 'wrong' | 'silent';

/**
 * The daemon proves it holds this session before the secret is sent again, so a program that took the port after the daemon
 * stopped never receives it: the request carries a challenge and the session id, never the secret.
 */
export async function verifyDaemon(env: SessionEnv, session: StoredSession): Promise<Proof> {
  const challenge = b64url(env.crypto.getRandomValues(new Uint8Array(32)));
  let response: Awaited<ReturnType<SessionEnv['fetch']>>;
  try {
    response = await env.fetch('/api/session/verify', { method: 'POST', headers: json, body: JSON.stringify({ id: session.id, challenge }) });
  } catch { return 'silent'; }
  if (response.status === 401) return 'unknown';
  if (response.status >= 500) return 'silent';
  if (!response.ok) return 'wrong';
  try {
    const answer = await response.json() as { proof?: unknown };
    const { subtle } = env.crypto, encoder = new TextEncoder();
    const hash = await subtle.digest('SHA-256', encoder.encode(session.secret));
    const key = await subtle.importKey('raw', hash, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await subtle.sign('HMAC', key, encoder.encode(['session', env.location.port, session.id, challenge].join('|')));
    return typeof answer.proof === 'string' && answer.proof === b64url(new Uint8Array(mac)) ? 'proven' : 'wrong';
  } catch { return 'wrong'; }
}

/**
 * Takes every `code=` part out of an address hash (`#a=1&code=x&b=2`). `code` is the first well-formed one (undefined when the
 * hash has none, so nothing is rewritten; '' when it has one that is not a code); `rest` is the other parts, joined again.
 */
export function splitCode(hash: string): { code: string | undefined; rest: string } {
  const parts = hash.replace(/^#/, '').split('&');
  const codes = parts.filter(part => part.startsWith('code=')).map(part => part.slice(5));
  const rest = parts.filter(part => part && !part.startsWith('code='));
  const code = codes.length ? (codes.find(value => /^[A-Za-z0-9_-]+$/.test(value)) ?? '') : undefined;
  return { code, rest: rest.join('&') };
}

export type SessionStart =
  | { status: 'ready'; session: StoredSession }
  | { status: 'signed-out'; message: string }
  | { status: 'unproven'; message: string };

/**
 * Starts the page: trades a `#code=` in the address (once), then needs a stored session whose daemon proves itself. With a daemon that does
 * not answer just now the page starts all the same: the first call and the events socket prove it before they send the secret.
 */
export async function startSession(env: SessionEnv): Promise<SessionStart> {
  const { code, rest } = splitCode(env.location.hash);
  if (code !== undefined) {
    // Every `code=` leaves the address before the trade is sent, so it is not in the history or a copied link; other parts stay.
    env.history.replaceState(null, '', env.location.pathname + env.location.search + (rest ? `#${rest}` : ''));
  }
  if (code) {
    try { await trade(env, code); } catch (error) { return { status: 'signed-out', message: error instanceof Error ? error.message : String(error) }; }
  }
  const session = readSession(env.storage), texts = sessionTexts(env.userAgent);
  if (!session) return { status: 'signed-out', message: texts.signedOut };
  const proof = await verifyDaemon(env, session);
  if (proof !== 'proven') env.storage.removeItem(storageKeys.session);
  if (proof === 'unknown') return { status: 'signed-out', message: texts.sessionEnded };
  if (proof === 'wrong') return { status: 'unproven', message: texts.unproven };
  return { status: 'ready', session };
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface Api {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
}

/**
 * Whether the daemon on the port has proven itself since the last doubt. The API and the events socket share one: a failed call or
 * a reconnect puts the doubt back, and the next call proves the daemon before the secret is sent.
 */
export class DaemonLink {
  constructor(public unproven = false) {}
}

/**
 * HTTP to the daemon with the session secret as a bearer header; a 401 signs the page out. After a failed call, or while `/ws`
 * reconnects (`link.unproven`), the next call proves the daemon first, as `startSession` does, and sends nothing when it cannot.
 */
export function createApi(env: SessionEnv, session: StoredSession, onUnauthorized: () => void, link: DaemonLink = new DaemonLink()): Api {
  function signOut(): void {
    env.storage.removeItem(storageKeys.session);
    onUnauthorized();
  }
  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    if (link.unproven) {
      const proof = await verifyDaemon(env, session), texts = sessionTexts(env.userAgent);
      if (proof === 'unknown') signOut();
      if (proof !== 'proven') throw new ApiError(proof === 'unknown' ? 401 : 0, { unknown: texts.sessionEnded, wrong: texts.unproven, silent }[proof]);
      link.unproven = false;
    }
    let response: Awaited<ReturnType<SessionEnv['fetch']>>;
    try {
      response = await env.fetch(path, {
        method, headers: { Authorization: `Bearer ${session.secret}`, ...(method === 'POST' ? json : {}) },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {})
      });
    } catch {
      link.unproven = true;
      throw new ApiError(0, silent);
    }
    let answer: unknown;
    try { answer = await response.json(); } catch { answer = undefined; }
    if (!response.ok) link.unproven = true;
    if (response.status === 401) signOut();
    if (!response.ok) {
      const message = answer && typeof answer === 'object' && typeof (answer as { error?: unknown }).error === 'string' ? (answer as { error: string }).error : `The request failed (${response.status}).`;
      throw new ApiError(response.status, message);
    }
    return answer as T;
  }
  return { get: path => call('GET', path), post: (path, body) => call('POST', path, body) };
}

export type EventsState = 'connecting' | 'open' | 'reconnecting' | 'signed-out' | 'unproven';

export interface EventsHandlers {
  onState(state: EventsState): void;
  onMessage(message: Record<string, unknown>): void;
}

/**
 * The `/ws` socket of the page. Each connect proves the daemon first; a close with 4401 (the secret was refused) and a daemon that does not
 * know the session sign the page out. After any other close, and while nothing answers, it connects again after 0.5 s, doubling up to 10 s.
 */
export function connectEvents(env: SessionEnv, session: StoredSession, handlers: EventsHandlers, link: DaemonLink = new DaemonLink()): { close(): void } {
  let retry = 500, closed = false, socket: WebSocket | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  async function connect(): Promise<void> {
    if (closed) return;
    const proof = await verifyDaemon(env, session);
    if (closed) return;
    link.unproven = proof !== 'proven';
    // Not at the close itself: some browsers close the socket when the page is loaded again, and the session is needed then.
    if (proof === 'proven') storeSession(env, session);
    else env.storage.removeItem(storageKeys.session);
    if (proof === 'silent') return again();
    if (proof !== 'proven') return handlers.onState(proof === 'unknown' ? 'signed-out' : 'unproven');
    const opened = new env.WebSocket(`ws://${env.location.host}/ws`, [protocols.page, `${protocols.pageSecret}${session.secret}`]);
    socket = opened;
    opened.onopen = () => { retry = 500; handlers.onState('open'); };
    opened.onmessage = event => {
      try {
        const message = JSON.parse(String(event.data));
        if (message && typeof message === 'object' && !Array.isArray(message)) handlers.onMessage(message as Record<string, unknown>);
      } catch { /* not JSON: ignored */ }
    };
    opened.onclose = event => {
      if (closed) return;
      if (event.code === 4401) {
        env.storage.removeItem(storageKeys.session);
        handlers.onState('signed-out');
        return;
      }
      link.unproven = true;
      again();
    };
  }
  function again(): void {
    handlers.onState('reconnecting');
    timer = setTimeout(() => { void connect(); }, retry);
    retry = Math.min(retry * 2, 10_000);
  }
  handlers.onState('connecting');
  void connect();
  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      try { socket?.close(); } catch { /* already closed */ }
    }
  };
}
