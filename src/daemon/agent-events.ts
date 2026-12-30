/**
 * The files of the hooks: `<data>/state/agent-events/<agent>.jsonl`, one line for each event, and the full one before it as `.jsonl.old`
 * (media/agent-event.cjs writes and turns them). The daemon only reads. Agents go on while it is stopped, so the files are read from
 * their start when it follows an agent, and from where it was from then on.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, rmSync, statSync, watch, type FSWatcher } from 'node:fs';
import { basename, join } from 'node:path';
import { maxEventLine, nextObserved, observedOf, parseAgentEvent, tracked, type HookEvent, type Tracked } from './agent-state';
import type { AgentEvents, Observed } from './agent-types';

export interface AgentEventFilesOptions {
  dataFolder: string;
  log?(line: string): void;
  now?(): number;
  /** How often the files are looked at, beside the watcher (default 50 ms; 0: never). */
  pollMs?: number;
  /** Whether the folder is watched (default true). */
  watch?: boolean;
  /** How long after `forget` the files are deleted once more (default 3 s). */
  forgetMs?: number;
}

/** Without an event for this long after the start of a terminal, its hooks are taken to be off. */
export const quietStartMs = 15_000;
const quietStart = 'Nothing was heard of it since its start. It may ask for something in its terminal, such as a sign-in.';
/** A hook writes its line at most this long after the event (it ends itself after 5 s). An older time means that the clock was set back. */
const lateMs = 10_000;
/** A session that began this short before `started` is that of the terminal it is about. */
const earlyMs = 5_000;
const historyLimit = 100;
/** More than the hook lets a file grow to. */
const readLimit = 2 * 1024 * 1024;

interface Watched {
  agent: string;
  /** How far each file was read, by its number, which stays when the hook renames it. */
  read: Map<string, { offset: number; size: number }>;
  /** The state before the first event of `history`. */
  base: Tracked;
  /** The last events in the order of their times, each with the state after it, so that one that comes late can be put between them. */
  history: { event: HookEvent; after: Tracked }[];
  /** Its terminal is gone. */
  ended: boolean;
  /** Since when a file of it cannot be read: a question may stand in there. */
  blindSince?: number;
  /** When its terminal opened, until the first event. */
  startedAt?: number;
  /** What `onState` was told last. */
  told: Observed;
}

const nothing: Observed = { state: 'unknown', since: 0 };
/** A question that is told late is put behind what is known, or an end of a turn with a later time would hide it. */
const asks = ({ event }: HookEvent) => event === 'PermissionRequest' || event === 'Notification';
const isStart = ({ event, type }: HookEvent) => event === 'SessionStart' && type !== 'clear' && type !== 'compact';

export class AgentEventFiles implements AgentEvents {
  onEvent: AgentEvents['onEvent'];
  onState: AgentEvents['onState'];

  private readonly folder: string;
  private readonly now: () => number;
  private readonly watched = new Map<string, Watched>();
  /** What is still to be told, in order: a listener that asks for a refresh must not get the next event before this one is through. */
  private readonly untold: (() => void)[] = [];
  private telling = false;
  private watcher: FSWatcher | undefined;
  private watcherFailed = false;
  private poll: NodeJS.Timeout | undefined;
  private readonly unreadable = new Set<string>();
  private readonly forgotten = new Map<string, NodeJS.Timeout>();

  constructor(private readonly options: AgentEventFilesOptions) {
    this.folder = join(options.dataFolder, 'state', 'agent-events');
    this.now = options.now ?? Date.now;
  }

  file(agent: string): string {
    // Ids are made by the daemon. For anything else the name is its hash, so no id leads out of the folder or to the file of another.
    const plain = /^[a-z0-9][a-z0-9_-]{0,99}$/.test(agent) && !/^(x-.*|con|prn|aux|nul|com\d|lpt\d)$/.test(agent);
    return join(this.folder, `${plain ? agent : `x-${createHash('sha256').update(agent).digest('hex')}`}.jsonl`);
  }

  follow(agent: string): void {
    this.open(agent);
  }

  started(agent: string): void {
    const watched = this.open(agent);
    this.look(watched);
    // What the file told so far is about a terminal before this one, unless the new session was quicker than this call.
    let first = watched.history.length - 1;
    while (first >= 0 && !(isStart(watched.history[first].event) && this.now() - watched.history[first].event.at <= earlyMs)) first--;
    const events = first < 0 ? [] : watched.history.slice(first).map(({ event }) => event);
    this.stop(watched);
    watched.ended = false;
    for (const event of events) this.add(watched, event);
    watched.startedAt = events.length ? undefined : this.now();
    this.changed(watched);
    this.tell();
    this.schedule();
  }

  ended(agent: string): void {
    const watched = this.open(agent);
    this.look(watched);
    this.stop(watched);
    watched.ended = true;
    watched.startedAt = undefined;
    this.changed(watched);
    this.tell();
    this.schedule();
  }

  forget(agent: string): void {
    this.watched.delete(agent);
    this.schedule();
    this.erase(agent);
    // The last hooks of the agent may still run, and would begin the file again.
    clearTimeout(this.forgotten.get(agent));
    this.forgotten.set(agent, setTimeout(() => this.eraseAgain(agent), this.options.forgetMs ?? 3_000).unref());
  }

  observed(agent: string): Observed {
    const watched = this.watched.get(agent);
    return observedOf(watched ? this.current(watched) : nothing);
  }

  /** Tells what it finds before it gives the state, as every look does. */
  refresh(agent: string): Observed {
    const watched = this.watched.get(agent);
    if (watched) this.look(watched);
    return this.observed(agent);
  }

  dispose(): void {
    clearInterval(this.poll);
    this.poll = undefined;
    this.watcher?.close();
    this.watcher = undefined;
    for (const [agent, timer] of [...this.forgotten]) {
      clearTimeout(timer);
      this.eraseAgain(agent);
    }
    this.watched.clear();
    this.untold.length = 0;
  }

  // ---- When to look

  private open(agent: string): Watched {
    const known = this.watched.get(agent);
    if (known) return known;
    clearTimeout(this.forgotten.get(agent));
    this.forgotten.delete(agent);
    // The hooks do not make the folder.
    mkdirSync(join(this.options.dataFolder, 'state'), { recursive: true, mode: 0o700 });
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    this.watchFolder();
    const watched: Watched = { agent, read: new Map(), base: tracked(nothing), history: [], ended: false, told: nothing };
    this.watched.set(agent, watched);
    for (const event of this.readNew(watched)) this.add(watched, event);
    watched.told = observedOf(this.current(watched));
    this.schedule();
    return watched;
  }

  private watchFolder(): void {
    if (this.watcher || this.watcherFailed || this.options.watch === false) return;
    const failed = (error: Error) => {
      this.watcherFailed = true;
      this.watcher?.close();
      this.watcher = undefined;
      this.options.log?.(`agent events: the folder cannot be watched, only looked at: ${error.message}`);
    };
    try {
      this.watcher = watch(this.folder, { persistent: false }, (_, name) => {
        for (const watched of [...this.watched.values()]) {
          if (!name || String(name) === basename(this.file(watched.agent))) this.look(watched);
        }
      });
      this.watcher.on('error', failed);
    } catch (error) {
      failed(error as Error);
    }
  }

  /** The poll: how soon and whether a system tells of a line that was added differs. Only while an agent may write. */
  private schedule(): void {
    const { pollMs = 50 } = this.options;
    const needed = pollMs > 0 && [...this.watched.values()].some(({ ended }) => !ended);
    if (needed && !this.poll) {
      this.poll = setInterval(() => {
        for (const watched of [...this.watched.values()]) if (!watched.ended) this.look(watched);
      }, pollMs).unref();
    } else if (!needed && this.poll) {
      clearInterval(this.poll);
      this.poll = undefined;
    }
  }

  private look(watched: Watched): void {
    const wasBlind = watched.blindSince !== undefined, added = this.readNew(watched);
    for (const event of added) {
      this.add(watched, event);
      const observed = observedOf(this.current(watched));
      // A late line of the terminal before, such as its Stop, leaves the state at `stopped` and the wait as it is.
      if (observed.state !== 'stopped') watched.startedAt = undefined;
      this.untold.push(() => this.onEvent?.(watched.agent, event, observed));
      this.changed(watched);
    }
    // Not before the events: the state from before the file could not be read is no state to tell.
    if (wasBlind !== (watched.blindSince !== undefined)) this.changed(watched);
    if (watched.startedAt !== undefined && this.now() - watched.startedAt >= quietStartMs) {
      watched.startedAt = undefined;
      const { session, last } = this.current(watched);
      watched.base = tracked({ state: 'unknown', since: this.now(), detail: quietStart, session, last });
      watched.history = [];
      this.changed(watched);
    }
    this.tell();
  }

  // ---- What the events add up to

  private current(watched: Watched): Tracked {
    const known = watched.ended ? watched.base : watched.history.at(-1)?.after ?? watched.base;
    if (watched.blindSince === undefined || known.state === 'stopped') return known;
    return tracked({ ...observedOf(known), state: 'unknown', since: watched.blindSince, detail: 'The file with the events of this agent cannot be read.' });
  }

  /** From here on nothing before counts. The session and the last message stay. */
  private stop(watched: Watched): void {
    const { state, since, session, last } = this.current(watched);
    watched.base = tracked({ state: 'stopped', since: state === 'stopped' ? since : this.now(), session, last });
    watched.history = [];
  }

  private add(watched: Watched, event: HookEvent): void {
    const { history } = watched;
    let index = history.length;
    while (!asks(event) && index > 0 && history[index - 1].event.at > event.at && history[index - 1].event.at - event.at <= lateMs) index--;
    const events = [event, ...history.splice(index).map(later => later.event)];
    for (const next of events) history.push({ event: next, after: nextObserved(history.at(-1)?.after ?? watched.base, next) });
    while (history.length > historyLimit) watched.base = history.shift()!.after;
  }

  private changed(watched: Watched): void {
    const observed = observedOf(this.current(watched));
    const { state, since, detail } = watched.told;
    // Idle since another time: a turn was over before it was seen.
    if (observed.state === state && observed.detail === detail && (state !== 'idle' || observed.since === since)) return;
    watched.told = observed;
    this.untold.push(() => this.onState?.(watched.agent, observed));
  }

  private tell(): void {
    if (this.telling) return;
    this.telling = true;
    try {
      for (let next = this.untold.shift(); next; next = this.untold.shift()) {
        try { next(); } catch (error) { this.options.log?.(`agent events: a listener failed: ${(error as Error)?.message ?? String(error)}`); }
      }
    } finally {
      this.telling = false;
    }
  }

  // ---- The files

  private readNew(watched: Watched): HookEvent[] {
    const { agent, read } = watched, file = this.file(agent);
    const events: HookEvent[] = [];
    let blind = false;
    // Both at each look: a hook that had the file open when another one put it aside still writes to it.
    for (const path of [`${file}.old`, file]) {
      try {
        for (const line of readLines(path, read)) {
          const event = parseAgentEvent(line);
          if (event) events.push(event);
        }
        this.unreadable.delete(path);
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code === 'ENOENT') continue;
        blind = true;
        if (this.unreadable.has(path)) continue;
        this.unreadable.add(path);
        this.options.log?.(`agent events: ${basename(path)} cannot be read: ${code ?? 'error'}`);
      }
    }
    watched.blindSince = blind ? watched.blindSince ?? this.now() : undefined;
    // Both were deleted: the next file can get the number of one of them, and is read from its start. In this order, or one that a hook puts aside
    // right now would be missed in both places.
    if (read.size && !existsSync(file) && !existsSync(`${file}.old`)) read.clear();
    return events;
  }

  private erase(agent: string): void {
    const file = this.file(agent);
    for (const path of [file, `${file}.old`, `${file}.lock`]) {
      this.unreadable.delete(path);
      try { rmSync(path, { force: true }); } catch { /* A hook has it open; see `forget`. */ }
    }
  }

  private eraseAgain(agent: string): void {
    this.forgotten.delete(agent);
    if (!this.watched.has(agent)) this.erase(agent);
  }
}

/** The whole lines that were added to a file since the last time. Half a line at the end stays for the next time. */
function readLines(path: string, read: Map<string, { offset: number; size: number }>): string[] {
  const now = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!now || read.get(String(now.ino))?.size === Number(now.size)) return [];
  const fd = openSync(path, 'r');
  try {
    // Of the file that was opened: a hook may have renamed the other one since.
    const opened = fstatSync(fd, { bigint: true });
    const key = String(opened.ino), size = Number(opened.size), known = read.get(key);
    // A file that is smaller than it was has been cut, or is a new one with the number of one that was deleted.
    const offset = Math.max(known && known.size <= size ? known.offset : 0, size - readLimit);
    const buffer = Buffer.allocUnsafe(size - offset);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, offset + length);
      if (!count) break;
      length += count;
    }
    // Cut at a new line, a byte that is never a part of another character.
    const end = buffer.subarray(0, length).lastIndexOf(10) + 1;
    read.delete(key);
    read.set(key, { offset: offset + (end || length <= maxEventLine ? end : length), size });
    // The file, the one before it, and those a look in between may still ask for.
    if (read.size > 4) read.delete(read.keys().next().value!);
    return buffer.toString('utf8', 0, end).split('\n').filter(Boolean);
  } finally {
    closeSync(fd);
  }
}
