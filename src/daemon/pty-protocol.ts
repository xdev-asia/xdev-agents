/**
 * The pure part of the pty host: the control channel's handshake and its mutual HMAC, terminal stream tickets, paste rules, the
 * environment of a terminal, the byte log the frames and the mirror share, and the memory rules. No node-pty, no sockets.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { protocols } from '../names';

/** A `null` value removes the variable from what the terminal inherits. */
export type TerminalEnv = Readonly<Record<string, string | null | undefined>>;

/**
 * Why a terminal ended: a person closed it (`user`), its program ended (`process`), the app closed it (`host`), or the pty host
 * stopped (`shutdown`).
 */
export type TerminalExitReason = 'user' | 'process' | 'host' | 'shutdown';

export interface TerminalExit {
  code?: number;
  reason: TerminalExitReason;
}

/** An open terminal, as the daemon knows it. */
export interface TerminalHandle {
  readonly id: string;
  readonly name: string;
  /** The environment it was opened with. */
  readonly env?: TerminalEnv;
}

export interface TerminalClosed {
  handle: TerminalHandle;
  exit: TerminalExit;
}

/** Sent in the first message of each side; a mismatch ends the control connection. */
export const ptyProtocolVersion = 1;
export const controlPath = '/control';
export const controlSubprotocol = protocols.control;
export const terminalPathPrefix = '/term/';
/** The subprotocol a terminal stream must offer, with its ticket in another one beside it (a browser cannot add headers to a WebSocket). */
export const streamSubprotocol = protocols.page;
export const ticketSubprotocolPrefix = protocols.ticket;

/** Files in the data folder. */
export const daemonKeyFile = 'daemon.key';
export const ptyHostFile = 'ptyhost.json';

export const frameBytes = 64 * 1024;
export const frameIntervalMs = 16;
/** Above this many unsent bytes on a tab's socket, live frames to that tab are dropped. */
export const sendHighWater = 1024 * 1024;
/** Below this, a tab that dropped frames gets the mirror's screen again. */
export const sendLowWater = 256 * 1024;
/** The mirror's queue (bytes given to `write`, not yet parsed): the pty is paused above the first and resumed below the second. */
export const mirrorPauseBytes = 8 * 1024 * 1024;
export const mirrorResumeBytes = 2 * 1024 * 1024;
export const maxPasteBytes = 1024 * 1024;
export const ticketLifetimeMs = 30_000;
/** Estimated bytes per cell of xterm.js's buffer (an estimate, not measured). */
export const cellBytes = 12;
export const residentLimitBytes = 1024 * 1024 * 1024;
export const residentCheckMs = 10_000;
/** The repeated halving above `residentLimitBytes` stops here: 100 lines of scrollback per terminal. The screen is never cut. */
export const halvingFloorLines = 100;
export const activityIntervalMs = 1_000;
/** The daemon hears at most this often that a person types in a terminal. */
export const typedIntervalMs = 1_000;
/** When there were more keys than this since the last report, only the last one is told. */
export const maxToldKeys = 100;

/**
 * What a pty host can do that an older one of the same protocol cannot; it says so in its hello. The protocol number stays, because
 * another one ends the open terminals at an update. `typed`: it tells the daemon that a person typed, refuses input of the daemon that
 * does not know of it yet, and keeps for the next daemon what may stand in the input field, as far as this one has `judged` it.
 */
export const hostFeatures: readonly string[] = ['typed'];

export const defaultPtySettings = { scrollbackLines: 5_000, terminalMemoryMb: 256, maxTerminals: 32 };
export type PtySettings = typeof defaultPtySettings;

/** The settings of the pty host; a value out of range reads as the default. */
export function ptySettings(value: Partial<Record<keyof PtySettings, unknown>> | undefined): PtySettings {
  const whole = (raw: unknown, min: number, max: number, fallback: number) =>
    typeof raw === 'number' && Number.isInteger(raw) && raw >= min && raw <= max ? raw : fallback;
  return {
    scrollbackLines: whole(value?.scrollbackLines, 500, 50_000, defaultPtySettings.scrollbackLines),
    terminalMemoryMb: whole(value?.terminalMemoryMb, 16, 65_536, defaultPtySettings.terminalMemoryMb),
    maxTerminals: whole(value?.maxTerminals, 1, 1_000, defaultPtySettings.maxTerminals)
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// The handshake: the daemon (client) and the pty host (server) prove that each holds daemon.key, as the command and the
// daemon do on /local/hello. Each proof names its role, so one side's proof cannot be sent back as the other's.

export type ProofRole = 'ptyhost' | 'daemon';

export function challenge(): Buffer {
  return randomBytes(32);
}

/** HMAC-SHA256(key, role | port | first challenge | second challenge). The pty host puts the daemon's challenge first; the daemon puts the pty host's first. */
export function proof(key: Buffer, role: ProofRole, port: number, first: Buffer, second: Buffer): Buffer {
  return createHmac('sha256', key).update(role).update('|').update(String(port)).update('|').update(first).update('|').update(second).digest();
}

/** The key of terminal tickets for one control connection, derived on both sides from the two challenges: it is never sent. */
export function ticketKey(key: Buffer, port: number, daemonChallenge: Buffer, hostChallenge: Buffer): Buffer {
  return createHmac('sha256', key).update('tickets').update('|').update(String(port)).update('|').update(daemonChallenge).update('|').update(hostChallenge).digest();
}

export function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export function fromBase64(value: unknown): Buffer | undefined {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return undefined;
  return Buffer.from(value, 'base64');
}

// ---------------------------------------------------------------------------------------------------------------------------
// Terminal stream tickets: an HMAC of terminal id, tab, session, a 30-second expiry, and a nonce that is good once.

export interface TicketClaims {
  terminal: string;
  tab: string;
  /** The daemon's id of the shell session; `closeSession` ends every stream of it (sign-out, expiry). */
  session: string;
  /** Milliseconds since the epoch. */
  expires: number;
  nonce: string;
}

export function mintTicket(key: Buffer, claims: Omit<TicketClaims, 'nonce' | 'expires'> & { expires?: number; nonce?: string }, now = Date.now()): string {
  const full: TicketClaims = {
    terminal: claims.terminal, tab: claims.tab, session: claims.session,
    expires: claims.expires ?? now + ticketLifetimeMs, nonce: claims.nonce ?? randomBytes(16).toString('base64url')
  };
  const body = Buffer.from(JSON.stringify(full)).toString('base64url');
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
}

export type TicketCheck = { ok: true; claims: TicketClaims } | { ok: false; reason: 'malformed' | 'signature' | 'expired' | 'terminal' | 'used' };

/** Remembers used nonces until their ticket expires, so a ticket is good once. */
export class NonceBook {
  private readonly used = new Map<string, number>();

  /** False when the nonce was used before; otherwise records it. */
  use(nonce: string, expires: number, now: number): boolean {
    for (const [known, until] of this.used) if (until < now) this.used.delete(known);
    if (this.used.has(nonce)) return false;
    this.used.set(nonce, expires);
    return true;
  }

  get size(): number {
    return this.used.size;
  }
}

export function checkTicket(keys: readonly Buffer[], ticket: string, terminal: string, nonces: NonceBook, now = Date.now()): TicketCheck {
  const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(ticket);
  if (!match) return { ok: false, reason: 'malformed' };
  const signature = Buffer.from(match[2], 'base64url');
  if (!keys.some(key => sameBytes(createHmac('sha256', key).update(match[1]).digest(), signature))) return { ok: false, reason: 'signature' };
  let claims: TicketClaims;
  try {
    claims = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!claims || typeof claims.terminal !== 'string' || typeof claims.tab !== 'string' || typeof claims.session !== 'string'
    || typeof claims.expires !== 'number' || typeof claims.nonce !== 'string') return { ok: false, reason: 'malformed' };
  // A ticket lives 30 seconds; one that claims longer was not made by this rule.
  if (claims.expires <= now || claims.expires > now + ticketLifetimeMs + 1_000) return { ok: false, reason: 'expired' };
  if (claims.terminal !== terminal) return { ok: false, reason: 'terminal' };
  if (!nonces.use(claims.nonce, claims.expires, now)) return { ok: false, reason: 'used' };
  return { ok: true, claims };
}

/** The ticket from a `Sec-WebSocket-Protocol` header, when the stream subprotocol is offered beside it. */
export function ticketFromProtocols(protocols: Iterable<string>): string | undefined {
  const list = [...protocols].map(item => item.trim());
  if (!list.includes(streamSubprotocol)) return undefined;
  const tickets = list.filter(item => item.startsWith(ticketSubprotocolPrefix));
  return tickets.length === 1 ? tickets[0].slice(ticketSubprotocolPrefix.length) : undefined;
}

/** What a terminal stream may come from: `Host` must be the pty host's own address, `Origin` the page's. */
export function streamRequestCheck(headers: { host?: string; origin?: string }, hostPort: number, daemonPort: number | undefined):
  { ok: true } | { ok: false; status: 421 | 403 } {
  if (headers.host !== `127.0.0.1:${hostPort}`) return { ok: false, status: 421 };
  if (daemonPort === undefined || headers.origin !== `http://127.0.0.1:${daemonPort}`) return { ok: false, status: 403 };
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Paste: the page removes the end-of-paste mark from pasted text, and refuses a paste over 1 MB.

export const endOfPaste = '\x1b[201~';

export function pasteText(text: string): { ok: true; text: string } | { ok: false; reason: string } {
  const clean = text.split(endOfPaste).join('');
  if (Buffer.byteLength(clean, 'utf8') > maxPasteBytes) return { ok: false, reason: 'A paste over 1 MB is refused.' };
  return { ok: true, text: clean };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Input of a tab that no person typed: xterm.js answers the queries of the program itself, and reports the focus and the mouse.
// A key of a person that is written like one of them does not count either: Shift+F3 and the other modified F3 look like a cursor position.

const reports = [
  /\x1b\[[IO]/, // focus in and out
  /\x1b\[<\d+;\d+;\d+[Mm]/, // the mouse, as SGR
  /\x1b\[M[\x20-\xff]{3}/, // the mouse, in the old form of three bytes
  /\x1b\[\??\d+;\d+R/, // cursor position
  /\x1b\[\??\d+n/, // status
  /\x1b\[[?>][\d;]+c/, // device attributes
  /\x1b\[\??\d+;\d\$y/, // state of a mode
  /\x1b\[[468];\d+;\d+t/, // size of the window, of a cell, and in characters
  /\x1b\](?:4;\d+|1[012]);rgb:[\da-f/]+\x1b\\/, // colours
  /\x1bP[01]\$r[^\x1b]*\x1b\\/ // a setting (DECRQSS)
];
const onlyReports = new RegExp(`^(?:${reports.map(report => report.source).join('|')})*$`);
/** Reports are short and come one by one; longer input is a paste. */
const maxReportBytes = 1_024;

/** Whether input of a tab holds anything but reports of xterm.js. Arrow keys count, also those xterm.js makes of the mouse wheel. */
export function typedByPerson(bytes: Buffer): boolean {
  return bytes.length > maxReportBytes || !onlyReports.test(bytes.toString('latin1'));
}

/** What xterm.js sends for one key: a sequence (also with Alt in front of it), Alt and a character, or a character. A paste is one thing too. */
const keyPattern = /(\x1b\[200~[^]*?(?:\x1b\[201~|$))|\x1b?(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1bO[^])|\x1b?[^]/gu;
const oneReport = new RegExp(reports.map(report => report.source).join('|'), 'g');

const arrowKey = /^\x1b[[O][A-D]$/;

/** What is told of a key, which is never the key itself. */
export interface TypedKey {
  /** It is not an Enter, so something may stand in the input field. An Enter with Alt makes a new line there. */
  open: boolean;
  /** It is no key but a paste. */
  pasted?: true;
  /** It chooses in a dialog and does not close it. */
  arrow?: true;
}

/** The keys in input of a tab. Undefined when there are none, or more than `maxToldKeys`. */
export function keysOf(bytes: Buffer): TypedKey[] | undefined {
  const text = bytes.toString('utf8'), keys: TypedKey[] = [];
  // Within a paste anything can stand, so only input without one is freed of reports.
  for (const [key, paste] of (text.includes('\x1b[200~') ? text : text.replace(oneReport, '')).matchAll(keyPattern)) {
    if (keys.length === maxToldKeys) return undefined;
    keys.push({ open: key !== '\r', ...(paste === undefined ? {} : { pasted: true }), ...(arrowKey.test(key) ? { arrow: true } : {}) });
  }
  return keys.length ? keys : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------------
// The environment of a terminal: a copy of the pty host's, without the variables the options set to null, with the others
// set. Windows names are matched without regard to case, as Windows reads them.

export function terminalEnvironment(base: NodeJS.ProcessEnv, overrides: TerminalEnv | undefined, platform: string):
  Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) if (typeof value === 'string') result[name] = value;
  const same = (a: string, b: string) => (platform === 'win32' ? a.toUpperCase() === b.toUpperCase() : a === b);
  const set = (name: string, value: string | null) => {
    for (const key of Object.keys(result)) if (same(key, name)) delete result[key];
    if (value !== null) result[name] = value;
  };
  for (const [name, value] of Object.entries(overrides ?? {})) if (value !== undefined) set(name, value);
  set('TERM', 'xterm-256color');
  return result;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Bytes: what the mirror may be given at once so that its parse positions fall between characters and escape sequences.

/**
 * The length of the longest prefix of `bytes` that does not end inside a UTF-8 character or a short escape sequence (CSI and
 * two- or three-byte ESC sequences). String sequences (OSC, DCS, ...) are not held back: they can be long.
 */
export function mirrorSafeLength(bytes: Uint8Array): number {
  let cut = bytes.length;
  let start = cut - 1;
  while (start >= 0 && start > cut - 4 && (bytes[start] & 0xc0) === 0x80) start--;
  if (start >= 0 && bytes[start] >= 0xc0) {
    const need = bytes[start] >= 0xf0 ? 4 : bytes[start] >= 0xe0 ? 3 : 2;
    if (cut - start < need) cut = start;
  }
  for (let i = cut - 1; i >= Math.max(0, cut - 64); i--) {
    if (bytes[i] !== 0x1b) continue;
    const rest = bytes.subarray(i + 1, cut);
    if (rest.length === 0) return i;
    const kind = rest[0];
    if (kind === 0x5b) {
      // CSI: complete once a final byte (0x40-0x7e) follows the introducer.
      for (let j = 1; j < rest.length; j++) if (rest[j] >= 0x40 && rest[j] <= 0x7e) return cut;
      return i;
    }
    if (kind === 0x5d || kind === 0x50 || kind === 0x5f || kind === 0x5e || kind === 0x58) return cut;
    // ESC, intermediates (0x20-0x2f), then a final byte (0x30-0x7e).
    for (let j = 0; j < rest.length; j++) if (rest[j] >= 0x30 && rest[j] <= 0x7e) return cut;
    return i;
  }
  return cut;
}

/** The output of one terminal from `start` on, with absolute offsets: shared by the frames to the tabs and the mirror. */
export class ByteLog {
  private chunks: Buffer[] = [];
  private first = 0;
  private last = 0;

  get start(): number {
    return this.first;
  }

  get end(): number {
    return this.last;
  }

  append(bytes: Buffer): void {
    if (bytes.length === 0) return;
    this.chunks.push(bytes);
    this.last += bytes.length;
  }

  /** The bytes from `from` to `to`; both must lie between `start` and `end`. */
  slice(from: number, to: number = this.last): Buffer {
    if (from < this.first || to > this.last || from > to) throw new RangeError(`slice ${from}-${to} outside ${this.first}-${this.last}`);
    const parts: Buffer[] = [];
    let offset = this.first;
    for (const chunk of this.chunks) {
      const end = offset + chunk.length;
      if (end > from && offset < to) parts.push(chunk.subarray(Math.max(0, from - offset), Math.min(chunk.length, to - offset)));
      if (end >= to) break;
      offset = end;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }

  /** Forgets the bytes before `offset`. */
  dropBefore(offset: number): void {
    while (this.chunks.length && this.first + this.chunks[0].length <= offset) this.first += this.chunks.shift()!.length;
    if (this.chunks.length && offset > this.first) {
      this.chunks[0] = this.chunks[0].subarray(offset - this.first);
      this.first = offset;
    }
  }
}

/** Cuts bytes into frames of at most `frameBytes`, without regard to character boundaries. */
export function cutFrames(bytes: Buffer, size = frameBytes): Buffer[] {
  const frames: Buffer[] = [];
  for (let offset = 0; offset < bytes.length; offset += size) frames.push(bytes.subarray(offset, offset + size));
  return frames;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Memory.

export interface TerminalMemory {
  id: string;
  /** Lines the normal buffer holds (screen and scrollback). */
  lines: number;
  rows: number;
  cols: number;
  /** Bytes given to the mirror and not yet parsed, and bytes held back from it. */
  queued: number;
  /** When a tab showed the terminal last (0: never). */
  shownAt: number;
}

export function memoryEstimate(terminal: Pick<TerminalMemory, 'lines' | 'cols' | 'queued'>): number {
  return terminal.lines * terminal.cols * cellBytes + terminal.queued;
}

/**
 * The scrollback each terminal keeps so that the estimate of all terminals is within the budget: the terminal shown least
 * recently is cut first, oldest lines first, down to no scrollback; the screen and the queued bytes are never cut.
 * Returns the new scrollback limit of each terminal that must be cut.
 */
export function budgetCuts(terminals: readonly TerminalMemory[], budgetBytes: number): Map<string, number> {
  const cuts = new Map<string, number>();
  let total = terminals.reduce((sum, terminal) => sum + memoryEstimate(terminal), 0);
  for (const terminal of [...terminals].sort((a, b) => a.shownAt - b.shownAt)) {
    if (total <= budgetBytes) break;
    const scrollback = Math.max(0, terminal.lines - terminal.rows);
    const perLine = terminal.cols * cellBytes;
    const lines = Math.min(scrollback, Math.ceil((total - budgetBytes) / perLine));
    if (lines <= 0) continue;
    cuts.set(terminal.id, scrollback - lines);
    total -= lines * perLine;
  }
  return cuts;
}

/** The scrollback limit after one check above 1 GB of resident memory: halved, but never below `halvingFloorLines` (nor raised). */
export function halvedScrollback(limit: number): number {
  return Math.min(limit, Math.max(halvingFloorLines, Math.floor(limit / 2)));
}
