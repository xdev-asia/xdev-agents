/**
 * The worktrees of the agents: `<data>/worktrees/<agent id>`, each on a branch `xdev/agent/<name>` of its own. Nobody watches these git
 * commands, so none of them may ask, open an editor or run a hook; and nothing here may lose work of a person, so `remove` keeps
 * everything unless git shows that there is nothing to lose.
 */
import { existsSync } from 'node:fs';
import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { AgentsError, type AgentWorktree, type Worktrees } from './agent-types';
import { git, GitFailure, refusal as refused, type RunGit } from './git';
import { copyIncluded, includeFile } from './worktree-include';

export const worktreesFolder = 'worktrees';
const branchPrefix = 'xdev/agent/';

export interface GitWorktreesOptions {
  dataFolder: string;
  /** Finds the git to start, and throws when there is none (default: `gitProgram`). */
  git?: () => string;
  /** How long git may take to answer a question about a repository (default 30 s). */
  lookMs?: number;
  /** How long git may take to write, compare or delete the files of a worktree (default 5 min). */
  filesMs?: number;
}

const agentId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** `git worktree remove` came with 2.17. */
const oldest = [2, 17] as const;
const otherWay = 'or let the agent work in the folder of the project';

/**
 * The branch for the name of an agent: small letters, without the marks of Latin letters (`Giỏ hàng` is `gio-hang`), since names that
 * differ by case or by the form of a mark are one file on some systems. Letters of other scripts stay.
 */
export function branchFor(name: string): string {
  const plain = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLowerCase().replaceAll('đ', 'd')
    .replace(/[^\p{L}\p{M}\p{N}_]+/gu, '-').replace(/^-+/, '');
  const short = [...plain].slice(0, 50).join('').replace(/-+$/, '');
  // Windows has no files of these names, and a branch is a file.
  return branchPrefix + (/^(con|prn|aux|nul|com\d|lpt\d)$/.test(short) ? `agent-${short}` : short || 'agent');
}

/** Whether two paths lead to one folder. */
export async function sameFolder(a: string, b: string): Promise<boolean> {
  const [first, second] = await Promise.all([a, b].map(async path => {
    const real = await realpath(path);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  }));
  return first === second;
}

/** Whether the folder or one above it has a `.git`: git failed there, which is another thing than no repository. */
function looksLikeRepository(folder: string): boolean {
  for (let path = resolve(folder); ; path = dirname(path)) {
    if (existsSync(join(path, '.git'))) return true;
    if (path === dirname(path)) return false;
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A refusal for the person, from a git command that failed. */
const refusal = (error: unknown, what: string): unknown => refused(error, what, otherWay);

export class GitWorktrees implements Worktrees {
  private readonly root: string;
  private readonly run: RunGit;

  constructor(private readonly options: GitWorktreesOptions) {
    this.root = resolve(options.dataFolder, worktreesFolder);
    this.run = git({ dataFolder: options.dataFolder, program: options.git, ms: options.lookMs });
  }

  async create({ agent, name, project }: { agent: string; name: string; project: string }): Promise<{ worktree: AgentWorktree; folder: string; note?: string } | undefined> {
    if (typeof agent !== 'string' || !agentId.test(agent)) throw new AgentsError(400, 'The id of the agent cannot be the name of a folder.');
    const found = await this.repository(project);
    if (!found) return undefined;
    const { top, inner, repo, base } = found;
    const path = join(this.root, agent);
    if (existsSync(path)) throw new AgentsError(409, `${path} exists already.`);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const branch = await this.newBranch(top, name, base);
    try {
      await this.git(top, ['worktree', 'add', '--', path, branch], this.filesMs);
    } catch (error) {
      // The branch and the folder were made a moment ago by the lines above, so nobody has work in them. Twice --force: a git that was
      // stopped halfway leaves its own lock.
      await this.git(top, ['worktree', 'remove', '--force', '--force', '--', path], this.filesMs).catch(() => undefined);
      await rm(path, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      await this.git(top, ['update-ref', '-d', `refs/heads/${branch}`, base]).catch(() => undefined);
      throw refusal(error, 'git could not make the worktree');
    }
    // The agent can work without these files, so nothing here takes the worktree back.
    const note = await copyIncluded(this.run, top, path)
      .catch((error: unknown) => `The files that ${includeFile} names could not be copied: ${error instanceof GitFailure ? messageOf(refusal(error, 'git could not compare them')) : messageOf(error)}`);
    return { worktree: { repo, path, branch, base }, folder: join(path, inner), ...(note ? { note } : {}) };
  }

  async remove(worktree: AgentWorktree): Promise<{ kept: boolean }> {
    // Whatever fails on the way leaves something unclear, and what is unclear is kept.
    return { kept: !await this.removeUnused(worktree).catch(() => false) };
  }

  /** The repository a project is in, or undefined when it is in none. */
  private async repository(project: string): Promise<{ top: string; inner: string; repo: string; base: string } | undefined> {
    const what = 'git could not read the repository of this project';
    let files: string;
    try {
      files = await this.git(project, ['rev-parse', '--is-inside-work-tree']);
    } catch (error) {
      if (!looksLikeRepository(project)) return undefined;
      throw refusal(error, what);
    }
    try {
      const version = /(\d+)\.(\d+)[\w.]*/.exec(await this.git(project, ['--version']));
      if (version && (Number(version[1]) - oldest[0] || Number(version[2]) - oldest[1]) < 0) {
        throw new AgentsError(409, `A worktree needs git ${oldest.join('.')} or newer, and this computer has ${version[0]}. Update it, ${otherWay}.`);
      }
      if (files !== 'true') throw new AgentsError(409, `This project is a repository with no files (a bare one, or its .git folder). Choose a folder with the files, ${otherWay}.`);
      const top = resolve(await this.git(project, ['rev-parse', '--show-toplevel']));
      const base = await this.git(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).catch((error: unknown) => {
        if (error instanceof GitFailure && error.kind === 'failed') throw new AgentsError(409, `The repository of this project has no commit yet. Make one, ${otherWay}.`);
        throw error;
      });
      const inner = (await this.git(project, ['rev-parse', '--show-prefix'])).replace(/\/$/, '');
      // A worktree holds what is committed: an agent in a folder that is not would find nothing there.
      if (inner && await this.git(top, ['cat-file', '-t', `HEAD:${inner}`]).catch(() => '') !== 'tree') {
        throw new AgentsError(409, `The folder of this project is not in the last commit of ${top}. Commit it, ${otherWay}.`);
      }
      return { top, inner, repo: await this.mainFolder(top), base };
    } catch (error) {
      throw refusal(error, what);
    }
  }

  /** The main folder of the repository, for a project that is a worktree itself: that one may be gone when the agent is removed. */
  private async mainFolder(top: string): Promise<string> {
    const [own, common] = await Promise.all(['--git-dir', '--git-common-dir'].map(async option => resolve(top, await this.git(top, ['rev-parse', option]))));
    if (await sameFolder(own, common)) return top;
    const main = /^worktree (.+?)\n(?:HEAD|bare)/s.exec(await this.git(top, ['worktree', 'list', '--porcelain']));
    return main ? resolve(main[1]) : top;
  }

  /** Makes a branch that did not exist, so that it is known to be the agent's when it has to be taken back. */
  private async newBranch(top: string, name: string, base: string): Promise<string> {
    const first = branchFor(name);
    const taken = (await this.git(top, ['for-each-ref', '--format=%(refname)', `refs/heads/${branchPrefix.slice(0, -1)}`])).toLowerCase().split('\n');
    for (let number = 1; number <= 1_000; number++) {
      const branch = number === 1 ? first : `${first}-${number}`, ref = `refs/heads/${branch}`;
      if (taken.some(other => other === ref || other.startsWith(`${ref}/`))) continue;
      try {
        // Zeros as the old value: only when there is no such branch at this moment.
        await this.git(top, ['update-ref', ref, base, '0'.repeat(base.length)]);
        return branch;
      } catch (error) {
        const other = await this.git(top, ['show-ref', '--verify', '--quiet', ref]).then(() => true, () => false);
        if (!other) throw refusal(error, 'git could not make the branch');
      }
    }
    throw new AgentsError(409, `There are too many branches with the name ${first}.`);
  }

  /** Removes a worktree and its branch when there is nothing to lose; false when they stay. */
  private async removeUnused({ repo, path, branch, base }: AgentWorktree): Promise<boolean> {
    // These come from a file that a person can edit.
    if (!isAbsolute(repo) || !branch.startsWith(branchPrefix) || !objectId.test(base)) return false;
    if (!isAbsolute(path) || resolve(path) !== join(this.root, basename(path)) || !agentId.test(basename(path))) return false;
    const ref = `refs/heads/${branch}`;
    const folder = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
    // Empty when there is no such branch; it throws when the repository does not answer.
    const tip = await this.git(repo, ['for-each-ref', '--format=%(objectname)', ref]);
    if (!tip) return !folder;
    if (await this.git(repo, ['rev-list', '--max-count=1', `${base}..${tip}`]) !== '') return false;
    if (await this.holdsAlone(repo, path, ref, tip, !!folder)) return false;

    if (folder) {
      if (!folder.isDirectory() || !await sameFolder(path, join(await realpath(this.root), basename(path)))) return false;
      if (!await this.isUnused(repo, path, ref)) return false;
      const own = resolve(path, await this.git(path, ['rev-parse', '--git-dir']));
      try {
        // Without --force git refuses a locked worktree and one with submodules, and looks for changes once more.
        await this.git(repo, ['worktree', 'remove', '--', path], this.filesMs);
      } catch {
        if (existsSync(own)) return false;
        // Git had begun and could not delete every file (on Windows, one that a program still has open). What is left was looked at above.
        await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    } else {
      await this.git(repo, ['worktree', 'remove', '--', path]).catch(() => undefined);
    }

    // Checked out in another worktree, or in this one because its folder is gone and it is locked.
    if ((await this.git(repo, ['worktree', 'list', '--porcelain'])).split('\n').includes(`branch ${ref}`)) return false;
    // Not `git branch -d`, which compares with HEAD and not with `base`. With the old value it deletes only what was looked at above.
    await this.git(repo, ['update-ref', '-d', ref, tip]);
    await this.git(repo, ['config', '--local', '--remove-section', `branch.${branch}`]).catch(() => undefined);
    return true;
  }

  /**
   * Whether a commit would be lost with the branch and the worktree: the one the branch is on, when the person has taken their own branch
   * back since, or one that was made in the worktree without a branch. Git forgets where a worktree has been when it removes it.
   */
  private async holdsAlone(repo: string, path: string, ref: string, tip: string, folder: boolean): Promise<boolean> {
    const name = basename(path), common = resolve(repo, await this.git(repo, ['rev-parse', '--git-common-dir']));
    const been = folder ? await this.git(path, ['log', '--walk-reflogs', '--format=%H', 'HEAD', '--'])
      : existsSync(join(common, 'worktrees', name)) ? await this.git(repo, ['log', '--walk-reflogs', '--format=%H', `worktrees/${name}/HEAD`, '--']) : '';
    const commits = [...new Set([tip, ...been.split('\n').filter(Boolean)])];
    // Without --single-worktree the HEAD of this very worktree would count as a place where the commit is safe.
    return await this.git(repo, ['rev-list', '--max-count=1', '--single-worktree', '--stdin', '--not', `--exclude=${ref}`, '--all'], undefined, `${commits.join('\n')}\n`) !== '';
  }

  /** Whether the worktree is the one of this repository, on its own branch, with every file as it is committed. */
  private async isUnused(repo: string, path: string, ref: string): Promise<boolean> {
    // Without its `.git` file git would answer for a repository further up.
    if (!await sameFolder(path, await this.git(path, ['rev-parse', '--show-toplevel']))) return false;
    const [mine, theirs] = await Promise.all([path, repo].map(async folder => resolve(folder, await this.git(folder, ['rev-parse', '--git-common-dir']))));
    if (!await sameFolder(mine, theirs)) return false;
    if (await this.git(path, ['symbolic-ref', '--quiet', 'HEAD']) !== ref) return false;
    if (await this.git(path, ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'], this.filesMs) !== '') return false;
    // `git status` says nothing of a file marked "assume unchanged" (a small letter) or "skip" (S; with a sparse checkout it is not there).
    const files = (await this.git(path, ['ls-files', '-v', '-z'], this.filesMs)).split('\0').filter(Boolean);
    return !files.some(file => /^[a-z]/.test(file) || (file.startsWith('S') && existsSync(join(path, file.slice(2)))));
  }

  private get filesMs(): number { return this.options.filesMs ?? 300_000; }

  private git(folder: string, args: readonly string[], ms?: number, input = ''): Promise<string> {
    return this.run(folder, args, { ms, input });
  }
}
