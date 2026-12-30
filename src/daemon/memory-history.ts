/**
 * The earlier texts of the memories: a git repository of the daemon's own in the folder that holds `memory/`. It has one branch, no
 * remote and nothing but the memories. Its caller sees to it that one of these runs at a time.
 */
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { appName } from '../names';
import type { RunGit } from './git';
import { readMemory } from './memory-file';
import { memoryLimits, type Revision } from './memory-types';

/** The settings of the person are for their own repositories: here nothing signs, changes a line end, leaves a file out, runs a filter or hides a part of the log. */
const own = ['commit.gpgSign=false', 'core.autocrlf=false', 'core.safecrlf=false', 'core.excludesFile=', 'core.attributesFile=', 'core.logAllRefUpdates=false', 'gc.autoDetach=false', 'log.showRoot=true', 'log.follow=false']
  .flatMap(setting => ['-c', setting]);
const branch = 'refs/heads/main', rewritten = 'refs/heads/rewritten';
const folderName = 'memory';

export class MemoryHistory {
  constructor(private readonly run: RunGit, private readonly folder: string) {}

  /** Commits what is another one in the folder now. `by` is the author; `what` names no memory, so that a deleted one leaves no trace. */
  async keep(what: string, by: string): Promise<void> {
    if (!this.exists()) {
      await this.git(['init', '-q', '--template=']);
      await this.git(['symbolic-ref', 'HEAD', branch]);
    }
    await this.git(['add', '-A', '-f', '--', folderName]);
    if (await this.git(['status', '--porcelain', '--untracked-files=no']) === '') return;
    const name = by.replace(/[<>\p{Cc}]+/gu, '').trim() || appName, email = 'agents@xdev-agents.invalid';
    await this.git(['commit', '-q', '-m', what], { env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: appName, GIT_COMMITTER_EMAIL: email } });
  }

  /** The texts one had, the newest first. */
  async revisions(name: string): Promise<Revision[]> {
    if (!await this.begun()) return [];
    const path = this.path(name);
    const commits = (await this.git(['log', '--format=%H %cI', '-n', String(memoryLimits.revisions), '--diff-filter=AM', '--', path])).split('\n').filter(Boolean).map(line => line.split(' '));
    if (!commits.length) return [];
    const output = Buffer.from(`${await this.git(['cat-file', '--batch'], { input: commits.map(([commit]) => `${commit}:${path}\n`).join('') })}\n`);
    let at = 0;
    return commits.flatMap(([commit, date]) => {
      // `<object> blob <bytes>`, the text, and a new line.
      const end = output.indexOf(10, at), size = Number(output.toString('utf8', at, end).split(' ')[2]);
      if (!Number.isInteger(size)) { at = end + 1; return []; }
      const memory = readMemory(output.toString('utf8', end + 1, end + 1 + size), name);
      at = end + 1 + size + 1;
      return memory ? [{ commit, at: date, memory }] : [];
    });
  }

  /** Takes one out of every commit, and its texts out of the repository. It cannot be undone. */
  async forget(name: string): Promise<void> {
    if (!this.exists()) return;
    const path = this.path(name);
    const stream = await this.begun() ? await this.without(path) : '';
    if (!stream) {
      rmSync(join(this.folder, '.git'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    }
    await this.git(['fast-import', '--quiet', '--force'], { input: stream });
    await this.git(['update-ref', branch, rewritten]);
    await this.git(['update-ref', '-d', rewritten]);
    // The index still names the old text, and would keep it.
    await this.git(['read-tree', 'HEAD']);
    await this.git(['reflog', 'expire', '--expire=now', '--all']);
    await this.git(['gc', '--quiet', '--prune=now'], { ms: 120_000 });
  }

  /** The commits again without this file, for `git fast-import`; those that had nothing else are left out. Empty when none is left. */
  private async without(path: string): Promise<string> {
    const log = await this.git(['log', '--reverse', '--raw', '--no-abbrev', '--no-renames', '--format=%x00%an%x00%ae%x00%at%x00%s%x00']);
    const parts = log.split('\0').slice(1);
    let stream = '';
    for (let i = 0; i + 4 < parts.length; i += 5) {
      const [name, email, time, subject, files] = parts.slice(i, i + 5);
      const changes = files.split('\n').flatMap(line => {
        const change = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) ([A-Z])\d*\t(.+)$/.exec(line);
        if (!change || change[4] === path) return [];
        return [change[3] === 'D' ? `D ${change[4]}\n` : `M ${change[1]} ${change[2]} ${change[4]}\n`];
      });
      if (!changes.length) continue;
      const person = (role: string, who: string) => `${role} ${who} <${email}> ${time} +0000\n`;
      stream += `commit ${rewritten}\n${person('author', name)}${person('committer', appName)}data ${Buffer.byteLength(subject)}\n${subject}\n${changes.join('')}\n`;
    }
    return stream;
  }

  private exists(): boolean {
    // A git that was ended in the middle leaves its locks. Nobody else writes here and one runs at a time, so what is there is such a one.
    for (const lock of ['index.lock', 'HEAD.lock', `${branch}.lock`]) rmSync(join(this.folder, '.git', lock), { force: true });
    return existsSync(join(this.folder, '.git'));
  }

  /** Whether there is a commit. */
  private async begun(): Promise<boolean> {
    return this.exists() && this.git(['rev-parse', '-q', '--verify', branch]).then(() => true, () => false);
  }

  private path(name: string): string { return `${folderName}/${name}.md`; }

  private git(args: readonly string[], options?: Parameters<RunGit>[2]): Promise<string> { return this.run(this.folder, [...own, ...args], options); }
}
