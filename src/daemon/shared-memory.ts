/**
 * The memory that the agents of a project share, whatever account they have (docs/specs/2026-12-29-knowledge-srs.md, part 4.1 and 4.4):
 * who takes part, what is proposed, what the person decides, and what each agent is told. Who writes is known by the caller and never by
 * a text. Everything between a check and its write happens without a wait, so of two callers one is always the second.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { appName } from '../names';
import { AgentsError, type Agent } from './agent-types';
import type { RunGit } from './git';
import { oneLine, readMemory, slug, versionOf } from './memory-file';
import { entries, failed, MemoryFolder, ProjectFolder, type KeptProposal } from './memory-store';
import { searchMemories } from './memory-search';
import { changedText, secretIn, similar, startText, type Shown } from './memory-text';
import {
  memoryLimits, memoryTypes,
  type FoundMemory, type KnowledgeOverview, type Memory, type MemorySettings, type MemoryType, type MemoryWriter, type ProjectKnowledge, type PublicMemory, type PublicProposal, type Revision
} from './memory-types';
import { samePath } from './projects';

export interface SharedMemoryOptions {
  dataFolder: string;
  run: RunGit;
  projects: { known(path: unknown): string; all(): string[] };
  /** The Claude Code accounts, each with the folder that Claude Code keeps its things in. */
  accounts(): Promise<{ id: string; name: string; folder: string }[]>;
  /** Called when a memory changes, long after all parts are there. */
  agents(): readonly Agent[];
  /** The title of the task an agent works on. */
  task?(agent: string): string | undefined;
  log(line: string): void;
  now?(): number;
}

type Body = Record<string, unknown>;
export interface Answer { knowledge: ProjectKnowledge; note?: string }

const count = (value: number) => value.toLocaleString('en-US');
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function field(name: string, value: unknown, most: number, needed: boolean): string {
  if (value !== undefined && value !== null && typeof value !== 'string') throw new AgentsError(400, `${name} must be text.`);
  const text = (value ?? '').replaceAll('\r\n', '\n').trim();
  if (needed && !text) throw new AgentsError(400, `${name} must not be empty.`);
  if (text.length > most) throw new AgentsError(400, `${name} must have at most ${count(most)} characters; it has ${count(text.length)}.`);
  return text;
}

function content(body: Body): Pick<Memory, 'description' | 'text' | 'type'> {
  const { type = 'project' } = body;
  if (!memoryTypes.includes(type as MemoryType)) throw new AgentsError(400, `type must be one of: ${memoryTypes.join(', ')}.`);
  return { description: oneLine(field('description', body.description, memoryLimits.description, true)), text: field('text', body.text, memoryLimits.text, false), type: type as MemoryType };
}

function withoutSecret(...texts: (string | undefined)[]): void {
  const kind = secretIn(texts.filter(Boolean).join('\n'));
  if (kind) throw new AgentsError(400, `This looks like it holds ${kind}. A memory is sent to the providers of all accounts that take part, so no secret is kept in one. Say where it is found instead.`);
}

const writerOf = (by: MemoryWriter) => ('agent' in by ? `${by.agent} (${by.account})` : by.takenFrom ? `the person, from the memory of ${by.takenFrom}` : 'the person');
const dayOf = (time: string | undefined) => time?.slice(0, 10) || 'not known';
/** A name for what the person wrote, from its first words. */
function nameFrom(description: string): string {
  let name = '';
  for (const word of slug(description).split('-')) if (!name || name.length + word.length < 48) name += name ? `-${word}` : word; else break;
  return name || 'memory';
}

export class SharedMemory {
  /** What the page hears; without a project it is about those for all projects. */
  onChange: ((project?: string) => void) | undefined;

  private readonly root: string;
  private readonly told: string;
  private readonly everyone: MemoryFolder;
  private readonly stores: ProjectFolder[] = [];
  /** Folders of which nobody can say whose they are. */
  private readonly unread: string[] = [];
  /** Why the whole is not to be used. */
  private problem: string | undefined;
  private readonly now: () => number;
  /** What the message of a task named already, by agent. */
  private readonly named = new Map<string, Set<string>>();
  private refreshing: NodeJS.Timeout | undefined;

  constructor(private readonly options: SharedMemoryOptions) {
    const { dataFolder, run, log } = options;
    this.root = join(dataFolder, 'knowledge');
    this.told = join(dataFolder, 'state', 'agent-memory');
    this.now = options.now ?? Date.now;
    const projects = join(this.root, 'projects');
    this.everyone = new MemoryFolder(join(this.root, 'everyone'), run, log);
    try {
      entries(this.root);
      for (const id of entries(projects)) {
        try {
          const store = ProjectFolder.read(projects, id, run, log);
          if (store) this.stores.push(store);
        } catch (error) {
          // One project that cannot be read is not shared; the others are.
          this.unread.push(failed(join(projects, id, 'project.json'), error));
          log(`memory: ${this.unread.at(-1)}`);
        }
      }
    } catch (error) {
      this.problem = failed(this.root, error);
      log(`memory: ${this.problem}`);
    }
  }

  // ---- For the page

  overview(): KnowledgeOverview {
    const projects = this.options.projects.all().map(project => {
      const store = this.store(project);
      return { project, on: store?.settings.on ?? false, waiting: store?.proposals.size ?? 0 };
    });
    return { projects, waiting: projects.reduce((sum, { waiting }) => sum + waiting, 0) };
  }

  project(path: unknown): ProjectKnowledge {
    const project = this.options.projects.known(path), store = this.store(project), all = this.options.projects.all();
    return {
      project, settings: store ? { ...store.settings } : { on: false, accounts: [], atOnce: false },
      memories: this.sorted(store), everyone: this.sorted(this.everyone),
      proposals: [...store?.proposals.values() ?? []].sort((a, b) => a.by.at.localeCompare(b.by.at)).map(one => this.proposal(store!, one)),
      problems: this.problem ? [this.problem] : [...store?.problems ?? this.unread, ...this.everyone.problems],
      lost: store && !store.empty ? [] : this.stores.filter(other => other !== store && !other.empty && !all.some(known => samePath(known, other.path)))
        .map(({ id, path: was, memories }) => ({ id, path: was, memories: memories.size }))
    };
  }

  settings(body: Body): Answer {
    const project = this.options.projects.known(body.project), { on, accounts, atOnce } = body;
    if (typeof on !== 'boolean') throw new AgentsError(400, 'on must be true or false.');
    if (!Array.isArray(accounts) || accounts.length > 200 || !accounts.every(id => typeof id === 'string' && id.length <= 200)) throw new AgentsError(400, 'accounts must be the ids of accounts.');
    const store = this.writable(project, true);
    store.settings = { on, accounts: [...new Set(accounts as string[])], atOnce: atOnce === true };
    store.save();
    return this.changed(project);
  }

  /** The person writes one, changes one, says again that it is right, or brings a text back. */
  async save(body: Body): Promise<Answer & { memory: PublicMemory }> {
    const { project, folder } = this.place(body, true), next = content(body);
    withoutSecret(next.description, next.text);
    const takenFrom = oneLine(field('takenFrom', body.takenFrom, 200, false));
    const at = new Date(this.now()).toISOString();
    let memory: Memory;
    if (body.name === undefined || body.name === null) {
      if (folder.full) throw this.full();
      memory = { name: folder.free(nameFrom(next.description)), ...next, state: 'accepted', by: { person: true, at, ...(takenFrom ? { takenFrom } : {}) }, checked: at };
    } else {
      const before = this.need(folder, body);
      const { reason: _reason, ...rest } = before;
      const same = (['description', 'text', 'type'] as const).every(key => before[key] === next[key]);
      // What it says is still the agent's when the person only looked at it.
      memory = same ? { ...rest, state: 'accepted', checked: at } : { name: before.name, ...next, state: 'accepted', by: { person: true, at }, checked: at };
    }
    folder.put(memory);
    const note = await folder.keep('Saved', 'The person');
    return { ...this.changed(project, folder === this.everyone, note), memory: this.view(memory) };
  }

  /** `{project, items: [{proposal, accept, from?, separate?, everyone?, description?, text?, type?}]}`. Each is decided by itself. */
  async judge(body: Body): Promise<Answer & { problems: { proposal: string; text: string }[] }> {
    const project = this.options.projects.known(body.project), store = this.writable(project);
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 1_000) throw new AgentsError(400, 'items must name proposals.');
    const problems: { proposal: string; text: string }[] = [], writers = new Set<string>(), touched = new Set<MemoryFolder>();
    for (const item of body.items as Body[]) {
      const id = String(item?.proposal);
      try {
        const one = store.proposals.get(id);
        if (!one) throw new AgentsError(404, 'This proposal is not there any more.');
        if (typeof item.accept !== 'boolean') throw new AgentsError(400, 'accept must be true or false.');
        if (item.accept) {
          touched.add(this.accept(store, one, item));
          writers.add(one.by.agent);
        }
        store.settle(id);
      } catch (error) {
        // Also when the disk failed: those before it are accepted, and that has to be told.
        if (!(error instanceof AgentsError)) this.options.log(`memory: a proposal was not decided: ${reasonOf(error)}`);
        problems.push({ proposal: id, text: reasonOf(error) });
      }
    }
    const notes = await Promise.all([...touched].map(folder => folder.keep('Accepted', [...writers].slice(0, 5).join(', '))));
    return { ...this.changed(project, touched.has(this.everyone), notes.find(Boolean)), problems };
  }

  async retire(body: Body): Promise<Answer> {
    const { project, folder } = this.place(body), memory = this.need(folder, body), reason = oneLine(field('reason', body.reason, memoryLimits.reason, false));
    withoutSecret(reason);
    folder.put({ ...memory, state: 'retired', reason: reason || undefined });
    return this.changed(project, folder === this.everyone, await folder.keep('Retired', 'The person'));
  }

  /** For good: out of the history too. It is retired first, so nobody does this by one wrong click. */
  async delete(body: Body): Promise<Answer> {
    const { project, folder } = this.place(body), { name } = this.need(folder, body);
    const retired = () => {
      if (folder.memories.get(name)?.state !== 'retired') throw new AgentsError(409, 'Only a retired memory can be deleted. Retire it first.');
    };
    retired();
    await folder.inTurn(async history => {
      try {
        await history.forget(name);
      } catch (error) {
        throw new AgentsError(409, `It was not deleted, because its earlier texts could not be taken out of the history: ${reasonOf(error)}`);
      }
      // Somebody may have brought it back while git worked.
      retired();
      folder.drop(name);
    });
    if (folder instanceof ProjectFolder) for (const one of [...folder.proposals.values()]) if (one.name === name && one.kind !== 'new') folder.settle(one.id);
    return this.changed(project, folder === this.everyone, await folder.keep('Deleted', 'The person'));
  }

  async history(body: Body): Promise<{ revisions: Revision[] }> {
    const { folder } = this.place(body), { name } = this.need(folder, body);
    try {
      return { revisions: await folder.inTurn(history => history.revisions(name)) };
    } catch (error) {
      throw new AgentsError(409, `The earlier texts cannot be read: ${reasonOf(error)}`);
    }
  }

  /** What Claude Code keeps for the accounts on this repository. Nothing there is changed. */
  async found(body: Body): Promise<{ found: FoundMemory[] }> {
    const project = this.options.projects.known(body.project), store = this.store(project), roots = new Set([project]);
    // One that was taken over has a name of its own.
    const same = new Set([...store?.memories.values() ?? []].map(({ description }) => description));
    try { roots.add(realpathSync(project)); } catch { /* the folder is gone */ }
    // The memory of a repository is one for all its worktrees, by the first of them.
    const listed = await this.options.run(project, ['worktree', 'list', '--porcelain']).catch(() => '');
    const main = /^worktree (.+)$/m.exec(listed)?.[1];
    if (main) roots.add(main);
    const found: FoundMemory[] = [];
    for (const { id, name: accountName, folder } of await this.options.accounts()) {
      const seen = new Set<string>();
      for (const root of roots) {
        const place = join(folder, 'projects', root.replace(/[^A-Za-z0-9]/g, '-'), 'memory');
        let files: string[] = [];
        try { files = readdirSync(place).filter(file => file.endsWith('.md') && file !== 'MEMORY.md').slice(0, 500); } catch { /* it has none */ }
        for (const file of files) {
          const name = slug(file.slice(0, -3)), path = join(place, file);
          if (!name || seen.has(name)) continue;
          let memory: Memory | undefined;
          try { if (statSync(path).size < 256 * 1024) memory = readMemory(readFileSync(path, 'utf8'), name); } catch { continue; }
          if (!memory) continue;
          seen.add(name);
          const secret = secretIn(`${memory.description}\n${memory.text}`), { text, type } = memory, description = memory.description.slice(0, memoryLimits.description);
          const problem = secret ? `It looks like it holds ${secret}.` : text.length > memoryLimits.text ? `It has more than ${count(memoryLimits.text)} characters.` : undefined;
          found.push({
            account: id, accountName, name, description: secret && secretIn(description) ? name : description, type, text: problem ? '' : text,
            ...(problem ? { problem } : {}), ...(store?.memories.has(name) || same.has(description) ? { known: true as const } : {})
          });
        }
      }
    }
    return { found: found.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 1_000) };
  }

  /** The project was moved: it gets the memory of a folder that is in the list no more. */
  connect(body: Body): Answer {
    const { project, lost } = this.project(body.project);
    if (this.problem) throw new AgentsError(503, this.problem);
    if (!lost.some(({ id }) => id === body.id)) throw new AgentsError(404, 'No such memory of another folder.');
    const own = this.store(project), store = this.stores.find(({ id }) => id === body.id)!;
    if (own) {
      this.stores.splice(this.stores.indexOf(own), 1);
      rmSync(own.folder, { recursive: true, force: true });
    }
    store.path = project;
    store.save();
    return this.changed(project);
  }

  // ---- For the agents

  takesPart(agent: Pick<Agent, 'project' | 'account'>): boolean {
    const store = this.store(agent.project);
    return !this.problem && !!store && !store.problem && store.settings.on && store.settings.accounts.includes(agent.account);
  }

  search(agent: Agent, words: string): { found: { id: string; description: string; type: MemoryType; by: string; checked: string }[]; more?: number } {
    const all = searchMemories(Object.entries(this.given(this.part(agent))).map(([id, memory]) => ({ ...memory, id })), words);
    const found = all.slice(0, memoryLimits.found).map(({ id, description, type, by, unchecked, checked }) => ({ id, description, type, by: writerOf(by), checked: unchecked ? 'not checked' : dayOf(checked ?? by.at) }));
    return { found, ...(all.length > found.length ? { more: all.length - found.length } : {}) };
  }

  read(agent: Agent, id: string): Record<string, string> {
    const store = this.part(agent), given = this.given(store);
    const waiting = id.startsWith('proposal:') ? store.proposals.get(id.slice('proposal:'.length)) : undefined;
    const memory = Object.hasOwn(given, id) ? given[id] : waiting?.agentId === agent.id ? this.unchecked(waiting) : undefined;
    if (!memory) throw new AgentsError(404, 'No such memory. xdev_search gives the ids.');
    const { by, description, type, text, unchecked, checked } = memory;
    return {
      id, description, type, text, by: `${writerOf(by)}${'agent' in by && by.task ? `, on the task "${by.task}"` : ''}`, written: dayOf(by.at),
      checked: unchecked ? 'not checked' : dayOf(checked ?? by.at), ...(unchecked ? {} : { from: versionOf(memory) })
    };
  }

  /** `{name, description, text, type}`, with `from` to change one, or `{name, retire: <the reason>}`. */
  async remember(agent: Agent, input: Body): Promise<Record<string, unknown>> {
    this.part(agent);
    const account = (await this.options.accounts()).find(({ id }) => id === agent.account)?.name ?? agent.account;
    // From here on nothing waits, so two agents cannot get between a look and its write.
    const store = this.part(agent), raw = field('name', input.name, 200, true);
    if (raw.startsWith('everyone:')) throw new AgentsError(403, 'This memory holds for all projects. Only the person changes it: tell them what is wrong.');
    const name = slug(raw.replace(/^memory:/, ''));
    if (!name) throw new AgentsError(400, 'name must have letters from a to z or figures, such as tests-need-redis.');
    const reason = input.retire === undefined ? undefined : oneLine(field('retire', input.retire, memoryLimits.reason, true));
    const next = reason === undefined ? content(input) : undefined;
    withoutSecret(raw, reason, next?.description, next?.text);

    const known = store.memories.get(name), current = known?.state === 'accepted' ? known : undefined, version = current && versionOf(current);
    const shown = (memory: Memory, scope = 'memory') => ({ id: `${scope}:${memory.name}`, from: versionOf(memory), description: memory.description, type: memory.type, text: memory.text });
    if (current && input.from !== version && (next || input.from !== undefined)) {
      return {
        proposed: false, accepted: shown(current),
        reason: input.from === undefined ? 'There is an accepted memory with this name. To change it, send the whole new text with the value of "from" below. For another fact take another name.'
          : 'Another text was accepted since the one you changed. Look at it, and send your change again with the value of "from" below.'
      };
    }
    if (!current && !next) throw new AgentsError(404, 'No accepted memory of this project has this name.');
    if (!current && input.from !== undefined) throw new AgentsError(404, 'No accepted memory of this project has this name any more. To propose it anew, leave out "from".');
    if (current && next && (['description', 'text', 'type'] as const).every(key => current[key] === next[key])) return { proposed: false, reason: 'The accepted memory says exactly this already.' };

    const mine = [...store.proposals.values()].filter(({ agentId }) => agentId === agent.id), earlier = mine.find(one => one.name === name);
    const one = { name, description: next?.description ?? current!.description };
    if (next && !current && input.separate !== true) {
      const alike = [...similar(this.accepted(store), one).map(memory => shown(memory)), ...similar(this.accepted(this.everyone), one).map(memory => shown(memory, 'everyone'))].slice(0, 5);
      if (alike.length) return { proposed: false, similar: alike, reason: 'These accepted memories may say the same. If one does, change it instead, with its name and "from". If yours is another fact, send it again with "separate": true.' };
    }
    if (!earlier && mine.length >= memoryLimits.waiting) throw new AgentsError(409, `${memoryLimits.waiting} of your proposals wait for the person. Propose more after they decided.`);
    if (earlier) store.settle(earlier.id);
    const waiting = similar([...store.proposals.values()], one).length, task = this.options.task?.(agent.id);
    const proposal: KeptProposal = {
      id: randomBytes(6).toString('hex'), kind: !next ? 'retire' : current ? 'change' : 'new', name, description: one.description, type: next?.type ?? current!.type, text: next?.text ?? current!.text,
      ...(reason ? { reason } : {}), ...(version ? { from: version } : {}), by: { agent: agent.name, account, ...(task ? { task } : {}), at: new Date(this.now()).toISOString() }, agentId: agent.id
    };
    store.propose(proposal);
    // The project can have left the list while its agent goes on.
    this.tell(this.options.projects.all().find(path => samePath(path, store.path)) ?? store.path);
    return {
      proposed: true, id: `proposal:${proposal.id}`, ...(waiting ? { waiting } : {}),
      note: `${store.settings.atOnce && next ? 'The other agents get it now, marked as not checked. The person looks at it.' : 'The other agents get it when the person has accepted it.'}${waiting ? ` ${waiting === 1 ? 'A proposal' : `${waiting} proposals`} that may say the same ${waiting === 1 ? 'waits' : 'wait'} too.` : ''}`
    };
  }

  // ---- What an agent is told

  /** The file for the hook of an agent that starts now; undefined for one that takes no part. It must never stop the start. */
  launch(agent: Agent): string | undefined {
    if (!/^[A-Za-z0-9][\w-]{0,99}$/.test(agent.id)) return undefined;
    try {
      if (!this.takesPart(agent)) { this.forget(agent.id); return undefined; }
      this.write(agent);
      return this.file(agent.id);
    } catch (error) {
      this.options.log(`memory: ${agent.name} starts without it: ${reasonOf(error)}`);
      return undefined;
    }
  }

  /** One line for the next task of an agent: how many it does not know of. Each is counted once. */
  news(id: string): string | undefined {
    const agent = this.options.agents().find(one => one.id === id), known = agent && this.takesPart(agent) ? this.knows(id) : undefined;
    if (!agent || !known) return undefined;
    const named = this.named.get(id) ?? new Set<string>(), fresh = Object.entries(this.given(this.part(agent)))
      .map(([key, memory]) => [key, versionOf(memory)]).filter(([key, version]) => known[key] !== version && !named.has(`${key} ${version}`));
    if (!fresh.length) return undefined;
    this.named.set(id, new Set([...named, ...fresh.map(([key, version]) => `${key} ${version}`)]));
    return `${fresh.length === 1 ? '1 memory of this project is' : `${fresh.length} memories of this project are`} new or changed since you were told of them. Look with xdev_search when one can matter for this task.`;
  }

  forget(agent: string): void {
    this.named.delete(agent);
    for (const path of [this.file(agent), `${this.file(agent)}.told`]) rmSync(path, { force: true });
  }

  /** Writes at once what the agents would get after a change, also those that are stopped: a text that was deleted stays nowhere. Otherwise that follows a moment later. */
  async settled(): Promise<void> {
    if (!this.refreshing) return;
    clearTimeout(this.refreshing);
    this.refreshing = undefined;
    for (const agent of this.options.agents()) if (statSync(this.file(agent.id), { throwIfNoEntry: false })) this.launch(agent);
  }

  dispose(): Promise<void> { return this.settled(); }

  // ---- Parts of these

  private file(agent: string): string { return join(this.told, `${agent}.json`); }

  private write(agent: Agent): void {
    const store = this.part(agent), project = store.path.split(/[\\/]/).filter(Boolean).at(-1) ?? store.path, now = this.given(store);
    const full = startText({ project, everyone: this.accepted(this.everyone), own: Object.entries(now).filter(([id]) => !id.startsWith('everyone:')).map(([id, memory]) => ({ ...memory, id })) });
    const changed = changedText({ project, now, told: this.knows(agent.id) ?? {} });
    const text = JSON.stringify({ full, changed, told: Object.fromEntries(Object.entries(now).map(([id, memory]) => [id, versionOf(memory)])) });
    const file = this.file(agent.id), temporary = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    mkdirSync(this.told, { recursive: true, mode: 0o700 });
    // Made again at each start, so a power cut costs nothing and it is not waited for the disk.
    const out = openSync(temporary, 'wx', 0o600);
    try { writeSync(out, text); } finally { closeSync(out); }
    renameSync(temporary, file);
  }

  /** What the hook of an agent printed last, by id with the version. */
  private knows(agent: string): Record<string, string> | undefined {
    try {
      const value = JSON.parse(readFileSync(`${this.file(agent)}.told`, 'utf8')) as unknown;
      return value && typeof value === 'object' ? value as Record<string, string> : undefined;
    } catch {
      return undefined;
    }
  }

  private accept(store: ProjectFolder, one: KeptProposal, item: Body): MemoryFolder {
    const folder = one.kind === 'new' && item.everyone === true ? this.everyone : store, known = store.memories.get(one.name);
    if (folder.problem) throw new AgentsError(503, folder.problem);
    const separate = folder !== store || (one.kind === 'new' && item.separate === true);
    if (!separate && this.isStale(store, one) && !(known && item.from === versionOf(known))) throw new AgentsError(409, 'Another text was accepted since this was proposed. Look at both and decide again.');
    const checked = new Date(this.now()).toISOString();
    if (one.kind === 'retire') {
      if (known) folder.put({ ...known, state: 'retired', reason: one.reason });
      return folder;
    }
    const next = content({ description: item.description ?? one.description, text: item.text ?? one.text, type: item.type ?? one.type });
    withoutSecret(next.description, next.text);
    const name = separate || folder.broken.has(one.name) ? folder.free(one.name) : one.name;
    if (!folder.memories.has(name) && folder.full) throw this.full();
    const corrected = next.description !== one.description || next.text !== one.text || next.type !== one.type;
    folder.put({ name, ...next, state: 'accepted', by: one.by, ...(corrected ? { corrected: true as const } : {}), checked });
    return folder;
  }

  private isStale(store: ProjectFolder, { kind, name, from }: KeptProposal): boolean {
    const known = store.memories.get(name);
    return kind === 'new' ? known?.state === 'accepted' : !known || versionOf(known) !== from;
  }

  private store(project: string): ProjectFolder | undefined { return this.stores.find(({ path }) => samePath(path, project)); }

  /** The folder of a project to write to. `make`: when it has none yet. */
  private writable(project: string, make = false): ProjectFolder {
    if (this.problem) throw new AgentsError(503, this.problem);
    let store = this.store(project);
    if (!store) {
      if (!make) throw new AgentsError(404, 'No such memory. This project has none yet.');
      // It can be the one of this project, which would then have two.
      if (this.unread.length) throw new AgentsError(503, `${this.unread[0]} Repair this file or move its folder away, and start ${appName} again.`);
      store = ProjectFolder.make(join(this.root, 'projects'), project, this.options.run, this.options.log);
      store.save();
      this.stores.push(store);
    }
    if (store.problem) throw new AgentsError(503, store.problem);
    return store;
  }

  /** Where what the page names is kept. */
  private place(body: Body, make = false): { project: string; folder: MemoryFolder } {
    const project = this.options.projects.known(body.project);
    if (body.everyone !== true) return { project, folder: this.writable(project, make) };
    if (this.problem ?? this.everyone.problem) throw new AgentsError(503, (this.problem ?? this.everyone.problem)!);
    return { project, folder: this.everyone };
  }

  /** The one with this name, in the state that the person saw when they say which. */
  private need(folder: MemoryFolder, { name, from }: Body): Memory {
    const memory = typeof name === 'string' ? folder.memories.get(name) : undefined;
    if (!memory) throw new AgentsError(404, 'No such memory. It may have been deleted.');
    if (from !== undefined && from !== versionOf(memory)) throw new AgentsError(409, 'This memory was changed since you opened it. Close this, look at the text of now, and change it again.');
    return memory;
  }

  private full(): AgentsError { return new AgentsError(409, `There are ${memoryLimits.memories} memories already, which is the most. Delete retired ones first.`); }

  /** The store of an agent that takes part. */
  private part(agent: Agent): ProjectFolder {
    if (!this.takesPart(agent)) throw new AgentsError(403, 'This agent takes no part in the shared memory: the person did not turn it on for this project and account.');
    return this.store(agent.project)!;
  }

  private accepted(folder: MemoryFolder): Memory[] { return [...folder.memories.values()].filter(({ state }) => state === 'accepted'); }

  private unchecked({ id, name, description, type, text, by }: KeptProposal): Shown { return { id: `proposal:${id}`, name, description, type, text, by, state: 'accepted', unchecked: true }; }

  /** All that an agent of this project gets, by id. */
  private given(store: ProjectFolder): Record<string, Shown> {
    const waiting = store.settings.atOnce ? [...store.proposals.values()].filter(one => one.kind !== 'retire' && !this.isStale(store, one)) : [];
    return Object.fromEntries([
      ...this.accepted(this.everyone).map(memory => [`everyone:${memory.name}`, memory]), ...this.accepted(store).map(memory => [`memory:${memory.name}`, memory]),
      ...waiting.map(one => [`proposal:${one.id}`, this.unchecked(one)])
    ]) as Record<string, Shown>;
  }

  private view(memory: Memory): PublicMemory {
    const last = Date.parse(memory.checked ?? memory.by.at), old = memory.state === 'accepted' && !(this.now() - last < memoryLimits.checkAgainDays * 86_400_000);
    return { ...memory, version: versionOf(memory), ...(old ? { checkAgain: true as const } : {}) };
  }

  private sorted(folder: MemoryFolder | undefined): PublicMemory[] {
    return [...folder?.memories.values() ?? []].map(memory => this.view(memory)).sort((a, b) => (b.checked ?? b.by.at).localeCompare(a.checked ?? a.by.at) || a.name.localeCompare(b.name));
  }

  private proposal(store: ProjectFolder, one: KeptProposal): PublicProposal {
    const alike = one.kind === 'new' ? similar(this.accepted(store), one).map(({ name }) => name).filter(name => name !== one.name) : [];
    return { ...one, ...(this.isStale(store, one) ? { stale: true as const } : {}), ...(alike.length ? { similar: alike } : {}) };
  }

  private changed(project: string, everyone = false, note?: string): Answer {
    this.tell(everyone ? undefined : project);
    return { knowledge: this.project(project), ...(note ? { note } : {}) };
  }

  /** The agents and the page hear of a change. */
  private tell(project: string | undefined): void {
    this.refreshing ??= setTimeout(() => {
      void this.settled().catch((error: unknown) => this.options.log(`memory: ${reasonOf(error)}`));
    }, 500).unref();
    this.onChange?.(project);
  }
}
