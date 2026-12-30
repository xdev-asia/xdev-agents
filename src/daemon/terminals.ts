/**
 * The daemon's terminals: at daemon start it finds or starts the detached pty host of the data folder (pty-client.ts
 * `ensurePtyHost`), proves itself with daemon.key, and serves the terminals API of http.ts: open, list, ticket, close, resize.
 * Terminal output never passes here; the page attaches to the pty host's own port with a single-use ticket. The pty host's events
 * go to the `events` channel of the page on /ws.
 *
 * Terminal records: a record is kept in `state/terminals.json` while its terminal is open, removed when the terminal ends with
 * `user`, `process`, or `host`, and kept when it ends with `shutdown` (the pty host stopped), until the next pty host serves.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { variables } from '../names';
import { writePrivateFile } from './private-file';
import { ensurePtyHost, PtyTerminals, type PtyControlEvent, type PtyControlRequests, type PtyHostClient } from './pty-client';
import type { Judged, OpenRequest, TerminalInfo, TerminalInput, Typing } from './pty-host';
import { ptySettings, type PtySettings, type TerminalClosed, type TerminalEnv } from './pty-protocol';

export const terminalRecordsFile = join('state', 'terminals.json');

/** A terminal as the page sees it: without its environment, which can hold tokens, and without what only the daemon goes by. */
export type PublicTerminalInfo = Omit<TerminalInfo, 'env' | 'input'>;

export function publicInfo(info: TerminalInfo): PublicTerminalInfo {
  const { env: _env, input: _input, ...rest } = info;
  return rest;
}

/** What the daemon keeps of a terminal it opened. No environment values: they can hold tokens. */
export interface TerminalRecord {
  /** The pty host's id of the terminal. */
  id: string;
  /** The process id of the pty host that ran it; a record of a pty host that is gone is pruned at the next connection. */
  ptyHost?: number;
  name: string;
  shellPath: string;
  shellArgs: string[];
  cwd?: string;
  /** The id the terminal was given in its environment, when it has one: it stays the same when the terminal is opened again. */
  terminalId?: string;
  opened: string;
}

/** A record as the page sees it: the arguments name the session of an agent and the file with the token of its tools. */
export type PublicTerminalRecord = Omit<TerminalRecord, 'shellArgs'>;

/** A refusal with the HTTP status the API answers with. */
export class TerminalsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface DaemonTerminalsOptions {
  dataFolder: string;
  /** daemon.key. */
  key: Buffer;
  log(line: string): void;
  /** The pty host's program; `dist/daemon/pty-host-main.js` by default. */
  script?: string;
  args?: string[];
  /**
   * The port a pty host that is started now listens on; 0, or without it, a free one, and with `orFree` also when the port is busy.
   * One that runs keeps its port.
   */
  hostPort?(): { port: number; orFree?: boolean };
  /** What the person set for the pty host; a value that does not fit is read as the default. */
  hostSettings?(): Partial<Record<keyof PtySettings, unknown>>;
}

export type TerminalsEvent =
  | { type: 'terminal.opened'; terminal: PublicTerminalInfo }
  | { type: 'terminal.exited'; terminal: string; code: number }
  | { type: 'terminal.activity'; terminal: string }
  | { type: 'terminal.closed'; terminal: string; exit: TerminalClosed['exit'] };

function readRecords(file: string): TerminalRecord[] {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as { terminals?: unknown };
    if (!Array.isArray(value.terminals)) return [];
    return value.terminals.filter((item): item is TerminalRecord => !!item && typeof item === 'object'
      && typeof (item as TerminalRecord).id === 'string' && typeof (item as TerminalRecord).shellPath === 'string');
  } catch {
    return [];
  }
}

const isWhole = (value: unknown, min: number, max: number) => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

/** The open request of an API body; throws 400 on a field of the wrong shape. */
export function openRequest(body: Record<string, unknown>): OpenRequest {
  const bad = (message: string) => new TerminalsError(400, message);
  const { name, shellPath, shellArgs, cwd, env, cols, rows } = body;
  if (typeof shellPath !== 'string' || !shellPath || shellPath.length > 4096) throw bad('shellPath is required.');
  if (name !== undefined && (typeof name !== 'string' || name.length > 200)) throw bad('name must be text of at most 200 characters.');
  if (shellArgs !== undefined && (!Array.isArray(shellArgs) || shellArgs.some(arg => typeof arg !== 'string'))) throw bad('shellArgs must be a list of text.');
  if (cwd !== undefined && (typeof cwd !== 'string' || !cwd || cwd.length > 4096)) throw bad('cwd must be a folder path.');
  if (env !== undefined && (!env || typeof env !== 'object' || Array.isArray(env)
    || Object.values(env).some(value => typeof value !== 'string' && value !== null))) throw bad('env must map names to text or null.');
  if (cols !== undefined && !isWhole(cols, 2, 1_000)) throw bad('cols must be a whole number from 2 to 1000.');
  if (rows !== undefined && !isWhole(rows, 1, 500)) throw bad('rows must be a whole number from 1 to 500.');
  return {
    id: randomUUID(), name: (name as string | undefined) || basename(shellPath), shellPath, shellArgs: (shellArgs as string[] | undefined) ?? [],
    ...(cwd ? { cwd: cwd as string } : {}), env: (env as Record<string, string | null> | undefined) ?? {},
    cols: (cols as number | undefined) ?? 120, rows: (rows as number | undefined) ?? 30
  };
}

function refusal(error: unknown): TerminalsError {
  if (error instanceof TerminalsError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new TerminalsError(/^No terminal /.test(message) ? 404 : / has ended\.$/.test(message) ? 409 : 400, message);
}

export class DaemonTerminals {
  private client: PtyHostClient | undefined;
  private connecting: Promise<PtyHostClient> | undefined;
  private terminals: PtyTerminals | undefined;
  private daemonPort = 0;
  private disposed = false;
  private records: TerminalRecord[];
  private readonly file: string;
  /** Why there is no pty host: the last try to reach or start it failed, or it ended. Undefined while one is tried and once it runs. */
  problem: string | undefined;
  /** Sends a message on the page's `events` channel; the daemon sets it. */
  onEvent: ((event: TerminalsEvent) => void) | undefined;
  /**
   * A person typed in a terminal, told at once and then at most once a second, with every key since the last time. After a connection to
   * the pty host is made it comes for each terminal in which a person or a daemon typed, with the last message of the daemon.
   */
  onTyped: ((terminal: string, input: TerminalInput) => void) | undefined;
  /** The connection to the pty host was made (after the calls of `onTyped` for it) or lost: `reportsTyping` may be another now. */
  onHost: (() => void) | undefined;

  constructor(private readonly options: DaemonTerminalsOptions) {
    this.file = join(options.dataFolder, terminalRecordsFile);
    this.records = readRecords(this.file);
  }

  /** Finds or starts the pty host and lists its terminals; called once the daemon listens on `daemonPort`. */
  async start(daemonPort: number): Promise<void> {
    this.daemonPort = daemonPort;
    await this.connection();
  }

  /** The pty host's port while the daemon holds a control connection to the pty host. */
  get port(): number | undefined {
    return this.client?.connected ? this.client.port : undefined;
  }

  /** Whether `onTyped` tells everything: false without a connection, and for a pty host of an older version that is still running. */
  get reportsTyping(): boolean {
    return !!this.client?.connected && this.client.features.includes('typed');
  }

  /**
   * Types into a terminal; for the daemon only, no route leads here. It is written at once or refused, never after a new connection was
   * made: an Enter that comes later than it was meant can answer a dialog. False when nothing was typed because of `typing.after`.
   */
  async write(terminal: string, data: string, typing?: Typing): Promise<boolean> {
    if (!this.client?.connected) throw new TerminalsError(503, 'The pty host is not connected.');
    const { written } = await this.client.request('write', { terminal, data, typing }).catch((error: unknown) => { throw refusal(error); });
    return written !== false;
  }

  /** What the keys of a person mean, for a daemon that starts later. Without a connection it is lost, and that one then holds more than it must. */
  judged(terminal: string, judged: Judged): void {
    if (this.reportsTyping) this.client?.request('judged', { terminal, ...judged }).catch(() => undefined);
  }

  /** The environment an open terminal was started with. */
  envOf(terminal: string): TerminalEnv | undefined {
    return this.terminals?.envOf(terminal);
  }

  async list(): Promise<{ terminals: PublicTerminalInfo[]; records: PublicTerminalRecord[] }> {
    const { terminals } = await this.request('list', {});
    return { terminals: terminals.map(publicInfo), records: this.records.map(({ shellArgs: _shellArgs, ...rest }) => rest) };
  }

  async open(body: Record<string, unknown>): Promise<PublicTerminalInfo> {
    const request = openRequest(body);
    const client = await this.connection();
    let info: TerminalInfo;
    try {
      info = await this.terminals!.open(request);
    } catch (error) {
      throw refusal(error);
    }
    // A CLI that ended at once is closed already and leaves no record.
    if (this.terminals!.find(info.id)) {
      const terminalId = request.env?.[variables.terminalId];
      this.records.push({
        id: info.id, ptyHost: client.pid, name: info.name, shellPath: request.shellPath, shellArgs: request.shellArgs ?? [], ...(request.cwd ? { cwd: request.cwd } : {}),
        ...(typeof terminalId === 'string' ? { terminalId } : {}), opened: new Date().toISOString()
      });
      this.save();
    }
    return publicInfo(info);
  }

  /** A ticket for one tab of one session of the page to attach to `terminal` at the pty host: good once, for 30 seconds. */
  async ticket(terminal: unknown, tab: unknown, session: string): Promise<{ terminal: string; ticket: string; port: number }> {
    if (typeof terminal !== 'string' || !terminal) throw new TerminalsError(400, 'terminal is required.');
    if (typeof tab !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(tab)) throw new TerminalsError(400, 'tab must be 1 to 80 letters, digits, dots, dashes, or underscores.');
    const client = await this.connection();
    if (!this.terminals!.find(terminal)) throw new TerminalsError(404, `No terminal ${terminal}.`);
    return { terminal, ticket: client.ticket({ terminal, tab, session }), port: client.port };
  }

  async close(terminal: unknown): Promise<{ closed: boolean }> {
    if (typeof terminal !== 'string' || !terminal) throw new TerminalsError(400, 'terminal is required.');
    const result = await this.request('close', { terminal, reason: 'user' });
    if (!result.closed) throw new TerminalsError(404, `No terminal ${terminal}.`);
    return result;
  }

  /** Closes every terminal whose creation environment holds all these values (the id of an account) with reason `host`. */
  async closeWhere(env: Record<string, string>): Promise<number> {
    return (await this.request('closeWhere', { env })).closed;
  }

  /** A quota slot of the pty host's registry for a Claude account, or none when the account's terminals hold `limit` already. */
  async reserveSlot(account: string, limit: number): Promise<string | undefined> {
    return (await this.request('reserveSlot', { account, limit })).slot;
  }

  /** Gives back a slot whose terminal did not open. */
  async releaseSlot(slot: string): Promise<void> {
    await this.request('releaseSlot', { slot });
  }

  async resize(terminal: unknown, cols: unknown, rows: unknown): Promise<void> {
    if (typeof terminal !== 'string' || !terminal) throw new TerminalsError(400, 'terminal is required.');
    if (!isWhole(cols, 2, 1_000) || !isWhole(rows, 1, 500)) throw new TerminalsError(400, 'cols (2 to 1000) and rows (1 to 500) are required.');
    await this.request('resize', { terminal, cols: cols as number, rows: rows as number });
  }

  /** Ends the terminal streams of a session that ended (sign-out); the terminals keep running. */
  async closeSession(session: string): Promise<void> {
    if (!this.client?.connected) return;
    await this.client.request('closeSession', { session }).catch(() => undefined);
  }

  /** Stops the pty host: every terminal ends with reason `shutdown` and keeps its record. */
  async stopHost(): Promise<void> {
    if (!this.client?.connected) return;
    await this.client.request('shutdown').catch(() => undefined);
  }

  /**
   * The daemon stops: the control connection closes, the pty host and its terminals keep running. A connection still being made
   * gets at most `timeoutMs`; it is closed when it comes later (see `connect`).
   */
  async dispose(timeoutMs = 2_000): Promise<void> {
    this.disposed = true;
    if (this.connecting) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.connecting.catch(() => undefined), new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
      clearTimeout(timer);
    }
    await this.client?.close(timeoutMs);
    this.client = undefined;
  }

  private async request<K extends keyof PtyControlRequests>(type: K, body: PtyControlRequests[K]['body']): Promise<PtyControlRequests[K]['result']> {
    const client = await this.connection();
    try {
      return await client.request(type, body);
    } catch (error) {
      throw refusal(error);
    }
  }

  /** The control connection, made again when the pty host ended or the connection dropped (a new pty host is started then). */
  private connection(): Promise<PtyHostClient> {
    if (this.client?.connected) return Promise.resolve(this.client);
    if (this.disposed) return Promise.reject(new TerminalsError(503, 'The daemon is stopping.'));
    if (!this.daemonPort) return Promise.reject(new TerminalsError(503, 'The daemon does not listen yet.'));
    this.connecting ??= this.connect().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async connect(): Promise<PtyHostClient> {
    this.problem = undefined;
    let client: PtyHostClient;
    const { port, orFree } = this.options.hostPort?.() ?? { port: 0 };
    const args = [...(this.options.args ?? []), ...(port ? ['--port', String(port), ...(orFree ? ['--or-free'] : [])] : [])];
    try {
      client = await ensurePtyHost({ dataFolder: this.options.dataFolder, key: this.options.key, daemonPort: this.daemonPort, script: this.options.script, args });
    } catch (error) {
      this.problem = error instanceof Error ? error.message : String(error);
      throw new TerminalsError(503, `The pty host is not available: ${this.problem}`);
    }
    client.on('event', (event: PtyControlEvent) => this.forward(event));
    client.on('close', () => {
      if (this.client !== client) return;
      this.client = undefined;
      this.problem = 'the connection to the terminal host closed.';
      if (this.disposed) return;
      this.options.log('terminals: the control connection to the pty host closed');
      this.onHost?.();
    });
    let inputs: [string, TerminalInput][] = [];
    try {
      if (this.terminals) await this.terminals.sync(client);
      else {
        this.terminals = new PtyTerminals(client);
        this.terminals.onDidClose(closed => this.closed(closed));
        await this.terminals.sync();
      }
      inputs = await this.reconcile(client);
    } catch (error) {
      await client.close().catch(() => undefined);
      this.problem = `The pty host did not list its terminals: ${error instanceof Error ? error.message : String(error)}`;
      throw new TerminalsError(503, this.problem);
    }
    if (this.disposed) {
      await client.close();
      throw new TerminalsError(503, 'The daemon is stopping.');
    }
    this.client = client;
    // Not waited for: what is asked next comes after it on the same connection, and one that closes now is this one.
    void this.tellSettings(client);
    this.options.log(`terminals: connected to the pty host on port ${client.port} (process ${client.pid})`);
    for (const [terminal, input] of inputs) this.onTyped?.(terminal, input);
    this.onHost?.();
    return client;
  }

  /** The settings changed: the pty host that runs takes them at once. */
  async settingsChanged(): Promise<void> {
    if (this.client?.connected) await this.tellSettings(this.client);
  }

  /** A pty host that does not take them goes on with those it has. */
  private async tellSettings(client: PtyHostClient): Promise<void> {
    if (!this.options.hostSettings) return;
    await client.request('settings', { settings: ptySettings(this.options.hostSettings()) })
      .catch((error: unknown) => this.options.log(`terminals: the settings did not reach the pty host: ${error instanceof Error ? error.message : String(error)}`));
  }

  /**
   * After a daemon start or a reconnect. A record of this pty host whose terminal it closed meanwhile with `user`, `process`, or
   * `host` is removed; one it closed with `shutdown` stays. A record of a pty host that is gone (another process serves now) is
   * pruned: its terminal ended with `shutdown` when that pty host stopped. Returns what was typed in the terminals that run.
   */
  private async reconcile(client: PtyHostClient): Promise<[string, TerminalInput][]> {
    const { terminals, closed } = await client.request('list');
    const open = new Set(terminals.map(terminal => terminal.id));
    const before = this.records.length;
    this.records = this.records.filter(record => {
      if (record.ptyHost !== client.pid) return false;
      if (open.has(record.id)) return true;
      const ended = closed.find(item => item.id === record.id);
      return !ended || ended.exit.reason === 'shutdown';
    });
    if (this.records.length !== before) this.save();
    return terminals.flatMap(({ id, input }) => (input ? [[id, input] as [string, TerminalInput]] : []));
  }

  private forward(event: PtyControlEvent): void {
    if (event.event === 'opened') this.onEvent?.({ type: 'terminal.opened', terminal: publicInfo(event.terminal) });
    else if (event.event === 'exited') this.onEvent?.({ type: 'terminal.exited', terminal: event.terminal, code: event.code });
    else if (event.event === 'activity') this.onEvent?.({ type: 'terminal.activity', terminal: event.terminal });
    else if (event.event === 'typed') this.onTyped?.(event.terminal, { at: event.at, open: event.open, ...(event.keys ? { keys: event.keys } : {}) });
    // `closed` comes from PtyTerminals.onDidClose, which also reports the terminals of a pty host that ended without a word.
  }

  private closed({ handle, exit }: TerminalClosed): void {
    this.onEvent?.({ type: 'terminal.closed', terminal: handle.id, exit });
    if (exit.reason === 'shutdown') return;
    const before = this.records.length;
    this.records = this.records.filter(record => record.id !== handle.id);
    if (this.records.length !== before) this.save();
  }

  private save(): void {
    try {
      mkdirSync(join(this.options.dataFolder, 'state'), { recursive: true });
      // Only this user may read it (names and command lines), and a failed write leaves no temporary file.
      writePrivateFile(this.file, JSON.stringify({ version: 1, terminals: this.records }, null, 2));
    } catch (error) {
      this.options.log(`terminals: could not save ${terminalRecordsFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
