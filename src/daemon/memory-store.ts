/**
 * The files of the shared memory: `<data>/knowledge/everyone/memory/*.md`, and for each project a folder `projects/<id>` with `project.json`,
 * `memory/*.md` and `proposals/*.json`. The daemon is the only writer. All of it is also kept in memory: a change is one write of one file
 * that nothing gets in between, and its commit follows in a queue.
 */
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { RunGit } from './git';
import { readMemory, slug, writeMemory } from './memory-file';
import { MemoryHistory } from './memory-history';
import { memoryLimits, memoryTypes, type Memory, type MemorySettings, type Proposal } from './memory-types';
import { writePrivateFile } from './private-file';

export type KeptProposal = Proposal & { agentId: string };

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const failed = (path: string, error: unknown) => `${path} cannot be read: ${reasonOf(error)}`;

/** The names in a folder, none when it is not there. A link is no folder: nothing here leads out of the data folder. */
export function entries(folder: string): string[] {
  const found = lstatSync(folder, { throwIfNoEntry: false });
  if (!found) return [];
  if (!found.isDirectory()) throw new Error('it is no folder.');
  return readdirSync(folder);
}
const isFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

/** A folder with `memory/` and its history. */
export class MemoryFolder {
  readonly memories = new Map<string, Memory>();
  /** Files that are no memories. They are left alone, and their names are taken. */
  readonly broken = new Set<string>();
  readonly history: MemoryHistory;
  /** Why it cannot be used. */
  problem: string | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly folder: string, run: RunGit, private readonly log: (line: string) => void) {
    this.history = new MemoryHistory(run, folder);
    try {
      for (const file of entries(this.place)) {
        const path = join(this.place, file);
        // What is left of a write that did not come to its end.
        if (/^\..*\.tmp$/.test(file)) rmSync(path, { force: true });
        if (file.startsWith('.') || !file.endsWith('.md') || !isFile(path)) continue;
        const name = file.slice(0, -3), memory = slug(name) === name ? readMemory(readFileSync(path, 'utf8'), name) : undefined;
        if (memory) this.memories.set(name, memory); else this.broken.add(name);
      }
    } catch (error) {
      this.problem = failed(this.place, error);
    }
  }

  get problems(): string[] {
    return [...(this.problem ? [this.problem] : []), ...[...this.broken].map(name => `${join(this.place, `${name}.md`)} is not a memory, so it is left alone and given to nobody.`)];
  }

  get full(): boolean { return this.memories.size >= memoryLimits.memories; }

  put(memory: Memory): void {
    mkdirSync(this.place, { recursive: true, mode: 0o700 });
    writePrivateFile(this.fileOf(memory.name), writeMemory(memory));
    this.memories.set(memory.name, memory);
  }

  drop(name: string): void {
    rmSync(this.fileOf(name), { force: true });
    this.memories.delete(name);
  }

  /** This name, or the next one with a number that nothing has. */
  free(name: string): string {
    for (let i = 1; ; i++) {
      const next = i === 1 ? name : `${name.slice(0, memoryLimits.name - 5)}-${i}`;
      if (!this.memories.has(next) && !this.broken.has(next)) return next;
    }
  }

  /** Runs after everything of the history that was begun before. */
  inTurn<T>(action: (history: MemoryHistory) => Promise<T>): Promise<T> {
    const turn = this.queue.then(() => action(this.history));
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  /** Puts the change into the history. The memory itself is kept already, so a failure is only a note. */
  async keep(what: string, by: string): Promise<string | undefined> {
    try {
      await this.inTurn(history => history.keep(what, by));
      return undefined;
    } catch (error) {
      this.log(`memory: no history in ${this.folder}: ${reasonOf(error)}`);
      return `It is saved, but the earlier texts are not kept: ${reasonOf(error)}`;
    }
  }

  private get place(): string { return join(this.folder, 'memory'); }
  private fileOf(name: string): string { return join(this.place, `${name}.md`); }
}

const isText = (value: unknown): value is string => typeof value === 'string';

function readProposal(path: string, id: string): KeptProposal | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as KeptProposal;
    const { kind, name, description, type, text, by, agentId, from, reason } = value;
    const good = ['new', 'change', 'retire'].includes(kind) && isText(name) && slug(name) === name && [description, text, agentId, by?.agent, by?.account, by?.at].every(isText)
      && memoryTypes.includes(type) && [from, reason, by.task].every(item => item === undefined || isText(item));
    return good ? { ...value, id } : undefined;
  } catch {
    return undefined;
  }
}

/** The memory of one project, with what waits for the person and who takes part. */
export class ProjectFolder extends MemoryFolder {
  readonly proposals = new Map<string, KeptProposal>();

  private constructor(readonly id: string, folder: string, public path: string, public settings: MemorySettings, run: RunGit, log: (line: string) => void) {
    super(folder, run, log);
    try {
      for (const file of entries(this.waiting)) {
        const id = file.slice(0, -5), one = /^[0-9a-f]+\.json$/.test(file) && isFile(join(this.waiting, file)) ? readProposal(join(this.waiting, file), id) : undefined;
        if (one) this.proposals.set(id, one);
      }
    } catch (error) {
      this.problem ??= failed(this.waiting, error);
    }
  }

  static make(root: string, path: string, run: RunGit, log: (line: string) => void): ProjectFolder {
    const id = randomBytes(6).toString('hex');
    return new ProjectFolder(id, join(root, id), path, { on: false, accounts: [], atOnce: false }, run, log);
  }

  /** Throws when `project.json` cannot be read; undefined for a folder that has none. */
  static read(root: string, id: string, run: RunGit, log: (line: string) => void): ProjectFolder | undefined {
    const file = join(root, id, 'project.json');
    if (!/^[0-9a-f]{12}$/.test(id) || !isFile(file)) return undefined;
    const { path, on, accounts, atOnce } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (!isText(path)) throw new Error('it has no path.');
    return new ProjectFolder(id, join(root, id), path, { on: on === true, accounts: Array.isArray(accounts) ? accounts.filter(isText) : [], atOnce: atOnce === true }, run, log);
  }

  /** Nothing is lost with it. What could not be read may be there. */
  get empty(): boolean { return !this.problem && !this.memories.size && !this.proposals.size && !this.broken.size; }

  save(): void {
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    writePrivateFile(join(this.folder, 'project.json'), `${JSON.stringify({ path: this.path, ...this.settings }, null, 2)}\n`);
  }

  propose(proposal: KeptProposal): void {
    mkdirSync(this.waiting, { recursive: true, mode: 0o700 });
    writePrivateFile(join(this.waiting, `${proposal.id}.json`), `${JSON.stringify(proposal, null, 2)}\n`);
    this.proposals.set(proposal.id, proposal);
  }

  settle(proposal: string): void {
    rmSync(join(this.waiting, `${proposal}.json`), { force: true });
    this.proposals.delete(proposal);
  }

  private get waiting(): string { return join(this.folder, 'proposals'); }
}
