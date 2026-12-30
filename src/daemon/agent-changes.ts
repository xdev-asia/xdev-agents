/**
 * What an agent changed in its worktree, and the merge of its branch into the branch of the project. Looking leaves no trace: the new
 * files are put into a copy of the index. The merge runs in the folder where the person works, so it begins only when git can take it
 * back, and what the folder is like is compared after one that failed.
 *
 * The checks of the project run in the worktree. What they say counts for one commit, and only when nothing else happened there meanwhile.
 */
import { existsSync, type Stats } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isTrusted } from './accounts';
import {
  AgentsError, limits, type Agent, type AgentChanges, type AgentChecks, type AgentsApi, type AgentState, type AgentWorktree, type ChangedFile, type ChangesApi,
  type CommandRun, type FileChanges, type MergeAnswer, type MessageSender, type NoMerge
} from './agent-types';
import type { CommandRuns } from './command-runs';
import { git, GitFailure, refusal, type RunGit } from './git';
import type { DaemonProjects } from './projects';
import { objectId, sameFolder, worktreesFolder } from './worktrees';

export interface WorktreeChangesOptions {
  dataFolder: string;
  agents: Pick<AgentsApi, 'find' | 'status'>;
  projects: Pick<DaemonProjects, 'commandsOf'>;
  runs: Pick<CommandRuns, 'run' | 'last' | 'active' | 'stop'>;
  /** No message goes to an agent whose files are being checked. */
  sender: Pick<MessageSender, 'pause' | 'resume'>;
  /** Reads what the hooks of the agent wrote up to now. */
  refresh?: (agent: string) => void;
  log(line: string): void;
  /** Finds the git to start, and throws when there is none (default: `gitProgram`). */
  git?: () => string;
  /** How long git may take to answer a question (default 30 s). */
  lookMs?: number;
  /** How long git may take to merge, or to take a merge back (default 5 min). */
  filesMs?: number;
}

/** A folder with files of a repository. */
interface Place { top: string; gitDir: string; head: string; branch?: string }

/** `own` is the worktree of the agent, `project` the folder of the project, and `base` the commit where their branches parted. */
interface Work { agent: Agent; own: Place; project: Place; base: string }

/** The settings of a person can change what `git diff` writes; a program that shows files in another form is not for this. */
const plain = ['--no-ext-diff', '--no-textconv', '--no-color', '--find-renames', '--submodule=short', '--ignore-submodules=untracked'];

const kinds: Record<string, ChangedFile['kind']> = { A: 'added', D: 'deleted', R: 'renamed' };

/** What git leaves in its folder while it waits for the person to go on. */
const unfinished = { MERGE_HEAD: 'merge', 'rebase-merge': 'rebase', 'rebase-apply': 'rebase', CHERRY_PICK_HEAD: 'cherry-pick', REVERT_HEAD: 'revert', sequencer: 'cherry-pick' };

const underWay = ({ gitDir }: Place) => Object.entries(unfinished).find(([name]) => existsSync(join(gitDir, name)))?.[1];

/** The output of `git diff --raw --numstat -z`: one record for each file with its kind, then one for each with its lines. */
function changedFiles(output: string): ChangedFile[] {
  const parts = output.split('\0'), files = new Map<string, ChangedFile>();
  for (let at = 0; parts[at];) {
    const part = parts[at++];
    if (part.startsWith(':')) {
      const kind = kinds[part.split(' ')[4][0]] ?? 'changed', from = kind === 'renamed' ? parts[at++] : undefined, path = parts[at++];
      files.set(path, { path, kind, ...(from === undefined ? {} : { from }) });
    } else {
      const [added, removed, ...name] = part.split('\t');
      let path = name.join('\t');
      // A renamed file has no name here; the old one and the new one follow.
      if (!path) { path = parts[at + 1]; at += 2; }
      Object.assign(files.get(path) ?? {}, added === '-' ? { binary: true } : { added: Number(added), removed: Number(removed) });
    }
  }
  return [...files.values()];
}

const names = (output: string): string[] => output.split('\0').filter(Boolean);

function working(name: string, state: AgentState, what: 'Merge' | 'Run the checks'): string | undefined {
  if (state === 'idle' || state === 'stopped') return undefined;
  if (state === 'working') return `${name} is working. ${what} when it is idle, or stop it first.`;
  if (state === 'needs') return `${name} waits for an answer. Give it one, or stop it first.`;
  if (state === 'limit') return `${name} has reached its limit in the middle of its work. Stop it first.`;
  return `It is not known what ${name} is doing. Stop it first.`;
}

/** The events of an agent that does something. The others come from one that waits as well. */
const ofWork = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'Stop', 'StopFailure', 'SubagentStop'];

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class WorktreeChanges implements ChangesApi {
  private readonly root: string;
  private readonly run: RunGit;
  /** The last merge of each repository, whatever became of it. */
  private readonly merges = new Map<string, Promise<unknown>>();
  /** The agents whose checks run now, and whether each did something since they began. */
  private readonly checking = new Map<string, { worked: boolean }>();

  constructor(private readonly options: WorktreeChangesOptions) {
    this.root = resolve(options.dataFolder, worktreesFolder);
    this.run = git({ dataFolder: options.dataFolder, program: options.git, ms: options.lookMs });
  }

  async changes(body: Record<string, unknown>): Promise<{ changes: AgentChanges }> {
    const { agent, worktree } = this.agent(body.agent);
    try {
      const work = await this.work(agent, worktree), { own, project } = work;
      const [files, uncommitted] = await Promise.all([this.withNewFiles(own, (env, nested) => this.files(work, env, nested)), this.uncommitted(own)]);
      const [noMerge, behind] = await Promise.all([this.noMerge(work, uncommitted), this.behind(work)]), sum = (lines: 'added' | 'removed') => files.reduce((total, file) => total + (file[lines] ?? 0), 0);
      return {
        changes: {
          ...(own.branch ? { branch: own.branch } : {}), ...(project.branch ? { into: project.branch } : {}), tip: own.head,
          files: files.slice(0, limits.changedFiles), total: { files: files.length, added: sum('added'), removed: sum('removed') },
          ...(uncommitted ? { uncommitted } : {}), ...(noMerge ? { noMerge } : {}), ...(behind ? { behind } : {}), checks: this.checks(work, uncommitted)
        }
      };
    } catch (error) {
      throw refusal(error, `git could not look at the changes of ${agent.name}`);
    }
  }

  async file(body: Record<string, unknown>): Promise<{ file: FileChanges }> {
    const { agent, worktree } = this.agent(body.agent);
    try {
      const work = await this.work(agent, worktree);
      return { file: await this.withNewFiles(work.own, async (env, nested) => this.text(work, env, (await this.files(work, env, nested)).find(file => file.path === body.path))) };
    } catch (error) {
      throw refusal(error, `git could not look at the changes of ${agent.name}`);
    }
  }

  async check({ agent: id }: Record<string, unknown>): Promise<{ checking: true }> {
    const { agent, worktree } = this.agent(id), { projects, runs, sender, dataFolder } = this.options, { name, project, folder } = agent;
    const commands = projects.commandsOf(project).checks;
    if (!commands.length) throw new AgentsError(409, 'No checks are set for this project.');
    const trusted = () => { if (!isTrusted(dataFolder, project)) throw new AgentsError(403, 'Trust this project before its checks run.'); };
    /** The commit to check; a refusal when there is none that stays as it is. */
    const ready = async () => {
      trusted();
      this.options.refresh?.(agent.id);
      const work = await this.work(agent, worktree), noRun = this.notReady(work, await this.uncommitted(work.own));
      if (noRun) throw new AgentsError(409, noRun);
      return work.own.head;
    };
    const pause = () => { if (!sender.pause(agent.id)) throw new AgentsError(409, `A message is on its way to ${name}. Run the checks when it is idle again.`); };
    let tip: string;
    try { tip = await ready(); } catch (error) { throw refusal(error, `git could not look at the work of ${name}`); }
    if (runs.active(agent.id)) throw new AgentsError(409, `Commands for ${name} run already.`);
    pause();
    // They may have to wait for their turn, and until then the agent goes on.
    sender.resume(agent.id);
    void runs.run({
      agent: agent.id, kind: 'checks', folder, project, commands, alone: project, tip,
      begin: async () => {
        pause();
        this.checking.set(agent.id, { worked: false });
        return { tip: await ready() };
      },
      end: run => this.changedMeanwhile(agent, worktree, run)
    }).catch((error: unknown) => this.options.log(`changes: the checks of ${name} did not run: ${messageOf(error)}`)).finally(() => {
      this.checking.delete(agent.id);
      sender.resume(agent.id);
    });
    return { checking: true };
  }

  async stopChecks({ agent: id }: Record<string, unknown>): Promise<{ stopped: true }> {
    await this.options.runs.stop(this.agent(id).agent.id, 'checks');
    return { stopped: true };
  }

  /** An agent did something, or its state may be another one: what its checks say does not count when it worked while they ran. */
  event(id: string, name?: string): void {
    const checking = this.checking.get(id);
    if (!checking || checking.worked) return;
    const { state } = this.options.agents.status(id);
    checking.worked = (name !== undefined && ofWork.includes(name)) || (state !== 'idle' && state !== 'stopped');
  }

  async merge({ agent: id, tip, into, behind = 0, anyway }: Record<string, unknown>): Promise<MergeAnswer> {
    const { agent, worktree } = this.agent(id);
    if (anyway !== undefined && typeof anyway !== 'boolean') throw new AgentsError(400, 'anyway must be true or false.');
    if (!Number.isSafeInteger(behind) || (behind as number) < 0) throw new AgentsError(400, 'behind must be the number that the changes were shown with.');
    if (typeof tip !== 'string' || !objectId.test(tip)) throw new AgentsError(400, 'tip must be the commit that the changes were shown with.');
    const merge = (this.merges.get(worktree.repo) ?? Promise.resolve()).then(async () => {
      const work = await this.work(agent, worktree), { own, project } = work;
      const noMerge = await this.noMerge(work, await this.uncommitted(own));
      if (noMerge) throw new AgentsError(409, noMerge.text);
      if (own.head !== tip) throw new AgentsError(409, `${agent.name} has made another commit since. Look at its changes again.`);
      if (into !== undefined && into !== project.branch) throw new AgentsError(409, `The project is on the branch ${project.branch} now. Look at the changes again.`);
      // The page asks before it says `anyway`; what it asked by may be old.
      const { commands, problem, passed } = this.checks(work, false);
      if ((commands.length || problem) && !passed && !anyway) throw new AgentsError(409, 'The checks did not pass for this commit. Look at the changes again.');
      const newer = passed && !anyway ? await this.behind(work) : 0;
      // Another agent was merged meanwhile, say: the person was told of other commits that the checks did not see, or of none.
      if (newer && newer !== behind) throw new AgentsError(409, `${project.branch} has ${newer} commit${newer === 1 ? '' : 's'} that ${agent.name} does not have, and that its checks did not see. Look at the changes again.`);
      return this.mergeInto(project, own);
    });
    this.merges.set(worktree.repo, merge.catch(() => undefined));
    try { return await merge; } catch (error) { throw refusal(error, 'The merge was not made'); }
  }

  private agent(id: unknown): { agent: Agent; worktree: AgentWorktree } {
    const agent = typeof id === 'string' ? this.options.agents.find(id) : undefined;
    if (!agent) throw new AgentsError(404, 'No such agent.');
    if (!agent.worktree) throw new AgentsError(409, `${agent.name} works in the folder of the project, so its changes are there and need no merge.`);
    return { agent, worktree: agent.worktree };
  }

  private async work(agent: Agent, worktree: AgentWorktree): Promise<Work> {
    const gone = () => new AgentsError(409, `The worktree of ${agent.name} is not there any more: ${worktree.path}`);
    if (!existsSync(worktree.path)) throw gone();
    const [own, project] = await Promise.all([this.place(worktree.path), this.place(agent.project)]);
    // Without its `.git` file git answers for a repository further up.
    if (!await sameFolder(own.top, worktree.path)) throw gone();
    const base = await this.run(project.top, ['merge-base', project.head, own.head]).catch((error: unknown) => {
      // The two have no commit in common any more, after a history that was written anew.
      if (error instanceof GitFailure && error.code === 1 && objectId.test(worktree.base)) return worktree.base;
      throw error;
    });
    return { agent, own, project, base };
  }

  private async place(folder: string): Promise<Place> {
    const answer = await this.run(folder, ['rev-parse', '--show-toplevel', '--absolute-git-dir', 'HEAD^{commit}', '--symbolic-full-name', 'HEAD']);
    const [top, gitDir, head, ref] = answer.split('\n'), branch = /^refs\/heads\/(.+)$/.exec(ref)?.[1];
    return { top: resolve(top), gitDir: resolve(gitDir), head, ...(branch ? { branch } : {}) };
  }

  /** New files that git does not ignore count, and so does what was changed in a submodule. */
  private async uncommitted({ top }: Place): Promise<boolean> {
    return await this.run(top, ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=untracked']) !== '';
  }

  /** The commits of the project that the branch does not have, and that its checks did not see. */
  private async behind({ own, project }: Work): Promise<number> {
    return Number(await this.run(project.top, ['rev-list', '--count', `${own.head}..${project.head}`]));
  }

  /** Why the checks cannot run now. */
  private notReady({ agent: { id, name, project }, own }: Work, uncommitted: boolean): string | undefined {
    if (!isTrusted(this.options.dataFolder, project)) return 'Trust this project before its checks run.';
    return working(name, this.options.agents.status(id).state, 'Run the checks') ?? (uncommitted ? `${name} has work that is not committed.` : undefined)
      ?? (underWay(own) ? `${name} has not finished a ${underWay(own)} in its worktree.` : undefined);
  }

  private checks(work: Work, uncommitted: boolean): AgentChecks {
    const { agent: { id, project }, own } = work, last = this.options.runs.last(id, 'checks');
    let commands: string[];
    try { commands = this.options.projects.commandsOf(project).checks; } catch (error) { return { commands: [], problem: messageOf(error) }; }
    // Taken away while they run: they still can be stopped.
    if (!commands.length) return { commands, ...(last?.state === 'waiting' || last?.state === 'running' ? { run: last } : {}) };
    const noRun = this.notReady(work, uncommitted), old = last && this.old(last, own.head, commands);
    return { commands, ...(last ? { run: last } : {}), ...(old ? { old } : {}), ...(last?.state === 'passed' && !old ? { passed: true } : {}), ...(noRun ? { noRun } : {}) };
  }

  /** Why a run says nothing about this commit. */
  private old({ tip, state, spoiled, commands: ran }: CommandRun, head: string, commands: readonly string[]): string | undefined {
    if (state === 'waiting') return undefined;
    if (tip !== head) return 'This is the result of an older commit.';
    if (ran.length !== commands.length || ran.some(({ text }, index) => text !== commands[index])) return 'This is the result of other commands than the ones that are set now.';
    return spoiled;
  }

  /** After the last command: what speaks against taking the result for one of the commit that was there at the begin. */
  private async changedMeanwhile({ id, name }: Agent, { path }: AgentWorktree, { tip }: CommandRun): Promise<string | undefined> {
    this.options.refresh?.(id);
    this.event(id);
    if (this.checking.get(id)?.worked) return `${name} was started or worked while they ran.`;
    const own = await this.place(path);
    if (own.head !== tip) return `${name} has made another commit while they ran.`;
    // New files do not count: a report of the tests is no change of what was tested.
    const changed = await this.run(own.top, ['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=untracked']);
    return changed ? 'Files that are in git were changed while they ran, perhaps by the checks themselves.' : undefined;
  }

  /** Why the work of the agent is not merged now: the page shows it, and `merge` refuses with it. */
  private async noMerge(work: Work, uncommitted: boolean): Promise<NoMerge | undefined> {
    const { agent: { id, name }, own, project, base } = work, works = working(name, this.options.agents.status(id).state, 'Merge');
    if (works) return { why: 'works', text: works };
    if (uncommitted) return { why: 'commit', text: `${name} has work that is not committed.` };
    if (underWay(own)) return { why: 'commit', text: `${name} has not finished a ${underWay(own)} in its worktree.` };
    if (!own.branch) return { why: 'commit', text: `The worktree of ${name} is on no branch.` };
    if (base === own.head) return { why: 'nothing', text: `${name} has no commit that ${project.branch ?? 'the project'} does not have.` };
    if (underWay(project)) return { why: 'project', text: `A ${underWay(project)} is not finished in the folder of the project. Finish it or take it back first.` };
    if (!project.branch) return { why: 'project', text: 'The folder of the project is on no branch. Switch it to one first.' };
    if (await this.run(project.top, ['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=dirty'])) {
      return { why: 'project', text: 'The folder of the project has changes that are not committed. Commit them or put them away first.' };
    }
    const file = await this.inTheWay(work);
    return file === undefined ? undefined : { why: 'project', text: `The merge would replace a file in the folder of the project that is in no commit: ${file}. Move it away first.` };
  }

  /** A file of the person that the merge would replace: git does so without a word when it ignores the file, such as `.env`. */
  private async inTheWay({ own, project, base }: Work): Promise<string | undefined> {
    const [added, unknown, gone] = await Promise.all(([['A', base], ['A', project.head], ['D', project.head]] as const).map(async ([kind, from]) =>
      names(await this.run(project.top, ['diff', '--name-only', '--no-renames', `--diff-filter=${kind}`, '-z', from, own.head, '--']))));
    const isNew = new Set(unknown), folders = new Map<string, Promise<boolean>>();
    const there = (path: string, wanted: (found: Stats) => boolean) => lstat(join(project.top, path)).then(wanted, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT');
    /** A file or a link of the person where the merge needs a folder. Windows says of a path below a file only that there is none. */
    const blocked = async (path: string): Promise<boolean> => {
      const folder = dirname(path);
      if (folder === '.') return false;
      if (!folders.has(folder)) folders.set(folder, there(folder, found => !found.isDirectory()).then(async no => no || blocked(folder)));
      return folders.get(folder)!;
    };
    for (const path of added.filter(name => isNew.has(name))) {
      // What is there may be what the merge takes away: a file in place of a folder, the other way round, or the same name in small letters.
      const same = (old: string, name = path.toLowerCase()) => old === name || old.startsWith(`${name}/`) || name.startsWith(`${old}/`);
      if ((await there(path, () => true) || await blocked(path)) && !gone.some(old => same(old.toLowerCase()))) return path;
    }
    return undefined;
  }

  /** Lets `use` run git with an index that has the new files of the worktree too. `nested`: other repositories in it, which cannot be in one. */
  private async withNewFiles<T>({ top, gitDir }: Place, use: (env: NodeJS.ProcessEnv, nested: string[]) => Promise<T>): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const folder = await mkdtemp(join(this.root, '.look-'));
    try {
      const from = join(gitDir, 'index'), index = join(folder, 'index'), env = { GIT_INDEX_FILE: index }, { atime, mtime } = await stat(from);
      await copyFile(from, index);
      // Git compares a file that is as young as the index; with a younger index it would take one that was changed just now for unchanged.
      await utimes(index, atime, mtime);
      const added = names(await this.run(top, ['ls-files', '--others', '--exclude-standard', '-z'], { env })), nested = added.filter(path => path.endsWith('/'));
      if (added.length > nested.length) await this.run(top, ['add', '--intent-to-add', '--', '.', ...nested.map(path => `:(top,literal,exclude)${path.slice(0, -1)}`)], { env });
      return await use(env, nested);
    } finally {
      await rm(folder, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  private async files({ own, base }: Work, env: NodeJS.ProcessEnv, nested: string[]): Promise<ChangedFile[]> {
    const files = changedFiles(await this.run(own.top, ['diff', ...plain, '--raw', '--numstat', '-z', base, '--'], { env }));
    return [...files, ...nested.map((path): ChangedFile => ({ path, kind: 'added' }))];
  }

  private async text({ own, base }: Work, env: NodeJS.ProcessEnv, file: ChangedFile | undefined): Promise<FileChanges> {
    if (!file) throw new AgentsError(404, 'This file is not among the changes any more.');
    const { path, from, binary } = file;
    if (binary) return { path, text: '', binary };
    let output: string, cut = false;
    try {
      output = await this.run(own.top, ['diff', ...plain, base, '--', ...(from === undefined ? [] : [from]), path], { env: { ...env, GIT_LITERAL_PATHSPECS: '1' }, most: limits.changesText });
    } catch (error) {
      if (!(error instanceof GitFailure) || error.kind !== 'much') throw error;
      output = error.output.slice(0, error.output.lastIndexOf('\n'));
      cut = true;
    }
    const start = output.indexOf('\n@@ ');
    return { path, text: start < 0 ? '' : output.slice(start + 1), ...(cut ? { cut } : {}) };
  }

  private async mergeInto(project: Place, own: Place): Promise<MergeAnswer> {
    const { top } = project, branch = own.branch!, into = project.branch!, ms = this.options.filesMs ?? 300_000;
    // In the words of git, which leaves the name of some branches out.
    const message = await this.run(top, ['fmt-merge-msg', '--no-log'], { input: `${own.head}\t\tbranch '${branch}' of .\n` });
    const before = await this.traces(project);
    try {
      // Nothing beside the merge: no memory of how conflicts were solved, no tidying up afterwards. The options stand against those in the settings of a branch.
      const settings = ['rerere.enabled=false', 'gc.auto=0', 'maintenance.auto=false'].flatMap(setting => ['-c', setting]);
      await this.run(top, [...settings, 'merge', '--no-ff', '--commit', '--no-squash', '--no-edit', '--quiet', '-m', message, own.head], { ms });
    } catch (error) {
      const files = names(await this.run(top, ['diff', '--name-only', '--diff-filter=U', '-z']).catch(() => ''));
      if (underWay(project) === 'merge') await this.run(top, ['merge', '--abort'], { ms }).catch(() => undefined);
      if (await this.traces(project).catch(() => undefined) !== before) {
        throw new AgentsError(500, `The merge stopped halfway, and ${top} is not as it was before. Look at it with “git status”.`);
      }
      if (files.length) return { conflict: { files, branch, into } };
      throw error;
    }
    return { merged: { commit: (await this.place(top)).head, into } };
  }

  /** All that a merge that was taken back must have left as it was. */
  private async traces(project: Place): Promise<string> {
    const [{ head, branch }, files] = await Promise.all([this.place(project.top), this.run(project.top, ['status', '--porcelain', '-z', '--untracked-files=normal', '--ignore-submodules=dirty'])]);
    return JSON.stringify([head, branch, underWay(project), files]);
  }
}
