/**
 * Runs git for the daemon. Nobody watches these commands, so none of them may ask, open an editor or run a hook, and each has an end.
 */
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { gitProgram } from '../git-program';
import { AgentsError } from './agent-types';

/** What leads git to another repository than the folder does (`git rev-parse --local-env-vars`): a daemon started from a hook has some of them. */
export const repositoryVariables: ReadonlySet<string> = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_OBJECT_DIRECTORY', 'GIT_DIR', 'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE', 'GIT_PREFIX', 'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE'
]);

function environment(more: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !repositoryVariables.has(name.toUpperCase()))),
    // Files that are fetched at a checkout (a partial clone, LFS) can need a password: that fails then, instead of waiting for one.
    GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'force', GCM_INTERACTIVE: 'never',
    GIT_EDITOR: ':', GIT_OPTIONAL_LOCKS: '0', ...more
  };
}

export class GitFailure extends Error {
  /** `code` and `output` are those of a git that ran: a merge with a conflict answers with them. `much`: `output` is what fitted. */
  constructor(readonly kind: 'missing' | 'late' | 'much' | 'failed', message: string, readonly code?: number, readonly output = '') { super(message); }
}

/** The first line of git's own words that says what went wrong, without a password that a URL in it may hold. */
function reason(stderr: string): string {
  const lines = stderr.split(/[\r\n]+/).map(line => line.replace(/\p{Cc}/gu, ' ').trim()).filter(Boolean);
  const line = lines.find(text => /^(fatal|error):/.test(text)) ?? lines.at(-1) ?? 'git gave no reason.';
  return line.replace(/:\/\/[^/\s@]*@/g, '://').slice(0, 300);
}

/** A refusal for the person, from a git command that failed. `otherWay` ends the sentence for a computer without git: `or …`. */
export function refusal(error: unknown, what: string, otherWay?: string): unknown {
  if (!(error instanceof GitFailure)) return error;
  if (error.kind === 'missing') return new AgentsError(409, `git was not found on this computer. Install it${otherWay ? `, ${otherWay}` : ''}.`);
  if (error.kind === 'late') return new AgentsError(504, `${what}: git did not answer in time.`);
  if (error.kind === 'much') return new AgentsError(409, `${what}: git wrote more than this app reads.`);
  return new AgentsError(409, `${what}: ${error.message}`);
}

export interface GitOptions {
  dataFolder: string;
  /** Finds the git to start, and throws when there is none (default: `gitProgram`). */
  program?: () => string;
  /** How long a command may take when its caller does not say (default 30 s). */
  ms?: number;
}

export interface GitRun {
  ms?: number;
  input?: string;
  env?: NodeJS.ProcessEnv;
  /** The most bytes of output; a command that writes more is ended and fails (default 256 MB). */
  most?: number;
}

/** The output of a git command in `folder`, without the new line at its end; throws a `GitFailure`. */
export type RunGit = (folder: string, args: readonly string[], run?: GitRun) => Promise<string>;

export function git({ dataFolder, program: find = gitProgram, ms: usual = 30_000 }: GitOptions): RunGit {
  // Hooks are looked for in a folder that is not there: one that hangs, asks or fails (post-checkout, reference-transaction) would do so
  // with nobody to see it. A file system monitor is a program of the repository as well.
  const settings = [`core.hooksPath=${join(resolve(dataFolder), 'worktrees', '.no-hooks')}`, 'core.fsmonitor=false', 'status.showUntrackedFiles=normal'];
  return (folder, args, { ms = usual, input = '', env = {}, most = 256 * 1024 * 1024 } = {}) => new Promise((done, fail) => {
    let program: string;
    try { program = find(); } catch (error) { fail(new GitFailure('missing', String(error))); return; }
    const child = execFile(program, ['-C', folder, ...settings.flatMap(setting => ['-c', setting]), ...args], {
      env: environment(env), timeout: ms, maxBuffer: most, windowsHide: true, encoding: 'utf8'
    }, (error, stdout, stderr) => {
      if (!error) done(stdout.replace(/\r?\n$/, ''));
      // There is no `cwd` here, so what was not found is git.
      else if (error.code === 'ENOENT' as unknown) fail(new GitFailure('missing', error.message));
      else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' as unknown) fail(new GitFailure('much', error.message, undefined, stdout));
      else fail(new GitFailure(error.killed ? 'late' : 'failed', reason(stderr), typeof error.code === 'number' ? error.code : undefined, stdout));
    });
    // A git that ended before it read this says so with its code.
    child.stdin?.on('error', () => undefined).end(input);
  });
}
