/**
 * The files that git ignores and a new worktree needs, such as `.env`: those that `.worktreeinclude` at the top of the repository names. It
 * is the file of Claude Code (https://code.claude.com/docs/en/worktrees.md#copy-gitignored-files-into-worktrees), in the syntax of
 * `.gitignore`. Git itself compares the names with it.
 */
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GitFailure, type RunGit } from './git';

export const includeFile = '.worktreeinclude';
export const includeLimits = { files: 1_000, bytes: 100 * 1024 * 1024 };

/** One name of a pattern as an expression. Without case: this only decides where git is asked to look. */
function expression(name: string): RegExp {
  const source = name.replace(/\\(.)|\[([!^]?)([^\]]+)\]|\*+|\?|[.+^${}()|[\]\\]/g, (found, escaped?: string, not?: string, set?: string) => (
    escaped !== undefined ? escaped.replace(/[^A-Za-z0-9]/, '\\$&') : set !== undefined ? `[${not ? '^' : ''}${set.replace(/[\\[]/g, '\\$&')}]`
      : found.startsWith('*') ? '.*' : found === '?' ? '.' : `\\${found}`
  ));
  try { return new RegExp(`^${source}$`, 'i'); } catch { return /^/; }
}

/**
 * Whether a line of the file reaches into a folder that git ignores as a whole, such as `node_modules`. One that stands for every depth
 * (`.env*`, or `**` before the first slash) does when its first name is one in the path of the folder; any other when it leads there.
 */
export function reaches(line: string, folder: string): boolean {
  const names = folder.split('/'), pattern = line.replace(/\/+$/, '');
  const everywhere = /^(?:\*\*\/)+/.exec(pattern);
  if (everywhere || !pattern.includes('/')) {
    const first = expression(pattern.slice(everywhere?.[0].length ?? 0).split('/')[0]);
    return names.some(name => first.test(name));
  }
  const parts = pattern.replace(/^\//, '').split('/'), any = parts.indexOf('**');
  return names.every((name, depth) => depth >= parts.length || (any >= 0 && depth >= any) || expression(parts[depth]).test(name));
}

const parents = (file: string): string[] => file.split('/').slice(0, -1).map((_name, depth, all) => all.slice(0, depth + 1).join('/'));

/** Those of the paths that git ignores in the repository or worktree `folder`. */
async function ignoredIn(run: RunGit, folder: string, paths: readonly string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  try {
    return new Set((await run(folder, ['check-ignore', '-z', '--stdin'], { input: paths.map(path => `${path}\0`).join('') })).split('\0').filter(Boolean));
  } catch (error) {
    // Its answer when there is none.
    if (error instanceof GitFailure && error.code === 1) return new Set();
    throw error;
  }
}

/** The files that `.worktreeinclude` names and git ignores. */
async function named(run: RunGit, top: string): Promise<string[]> {
  const list = async (...by: string[]) => (await run(top, ['ls-files', '--others', '--ignored', '-z', ...by])).split('\0').filter(file => file && !file.endsWith('/'));
  const files = await list(`--exclude-from=${join(top, includeFile)}`);
  const ignored = await ignoredIn(run, top, [...new Set(files.flatMap(file => [file, ...parents(file)]))]);
  // The folder that is ignored as a whole, for a file in one.
  const found = files.filter(file => ignored.has(file)).map(file => ({ file, whole: parents(file).find(folder => ignored.has(folder)) }));
  // Blanks at the end count only after a backslash.
  const lines = (await readFile(join(top, includeFile), 'utf8')).replace(/^\ufeff/, '').split(/\r?\n/).map(line => line.replace(/(\\\s)?\s*$/, '$1')).filter(line => line && !line.startsWith('#'));
  const lists = new Map<string, Promise<Set<string>>>();
  const kept = await Promise.all(found.map(async ({ file, whole }) => {
    if (whole === undefined) return true;
    const reaching = lines.filter(line => line.startsWith('!') || reaches(line, whole)), key = reaching.join('\n');
    if (reaching.every(line => line.startsWith('!'))) return false;
    if (!lists.has(key)) lists.set(key, list(...reaching.map(line => `--exclude=${line}`)).then(all => new Set(all)));
    return (await lists.get(key)!).has(file);
  }));
  return found.filter((_item, index) => kept[index]).map(({ file }) => file);
}

/** Whether each folder on the way to a file is one, or is not there yet, and none is a link: it could lead out of `top`. */
async function plainWay(top: string, file: string, known: Map<string, Promise<boolean>>): Promise<boolean> {
  for (const folder of parents(file)) {
    const path = join(top, folder);
    if (!known.has(path)) known.set(path, lstat(path).then(info => info.isDirectory(), (error: NodeJS.ErrnoException) => error.code === 'ENOENT'));
    if (!await known.get(path)) return false;
  }
  return true;
}

/**
 * Copies the files from the project's repository to the same places in a new worktree of it. Links are left out, and so is what git would not
 * ignore in the worktree, where the agent could commit it. The answer is a sentence for the person when something was not copied.
 */
export async function copyIncluded(run: RunGit, top: string, worktree: string, limits = includeLimits): Promise<string | undefined> {
  const own = await lstat(join(top, includeFile)).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
  if (!own) return undefined;
  if (!own.isFile()) return `${includeFile} is not a plain file, so nothing that it names was copied.`;

  const known = new Map<string, Promise<boolean>>(), plain: string[] = [];
  let bytes = 0;
  for (const file of await named(run, top)) {
    const info = await lstat(join(top, file)).catch(() => undefined);
    if (!info?.isFile() || !await plainWay(top, file, known) || !await plainWay(worktree, file, known)) continue;
    bytes += info.size;
    if (plain.push(file) > limits.files || bytes > limits.bytes) {
      return `Nothing that ${includeFile} names was copied: it is more than ${limits.files.toLocaleString('en')} files or ${limits.bytes / 1024 / 1024} MB.`;
    }
  }

  const safe = await ignoredIn(run, worktree, plain);
  let failed = 0;
  for (const file of plain) {
    if (!safe.has(file)) continue;
    const target = join(worktree, file);
    try {
      await mkdir(join(target, '..'), { recursive: true });
      // It fails for anything that has the name already, a link too.
      await copyFile(join(top, file), target, constants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') failed++;
    }
  }
  const open = plain.length - safe.size;
  if (failed) return `${failed} of the ${plain.length} files that ${includeFile} names could not be copied.`;
  return open ? `${open} of the ${plain.length} files that ${includeFile} names were not copied: the last commit does not ignore them, so the agent could commit them. Commit your .gitignore first.` : undefined;
}
