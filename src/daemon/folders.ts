/**
 * The folders of this computer, for the page to choose one: a browser tells a page no path of a folder that a person picks. Names of
 * folders only. Who holds a session could read them in a terminal as well.
 */
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { ProjectsError } from './projects';

export interface FolderEntry {
  name: string;
  path: string;
  /** It is the top of a git repository. */
  git?: true;
}

export interface FolderList {
  /** Empty for the list of the drives of a Windows computer. */
  path: string;
  /** The folder above; absent at the top. */
  parent?: string;
  /** By name, and without hidden ones unless they were asked for; at most `folderLimit`. */
  folders: FolderEntry[];
  /** How many more there are. */
  more?: number;
}

export interface FolderOptions {
  home?: string;
  platform?: NodeJS.Platform;
  /** How long a folder may take to answer (default 2 s): one on a network that is away never does. */
  ms?: number;
  /** Reads the type of a path (tests give one that never answers). */
  stat?: (path: string) => Promise<{ isDirectory(): boolean }>;
}

export const folderLimit = 500;
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** `{path?, hidden?}`: the folders in a folder, of the home folder without a path, and the drives of Windows with an empty one. */
export async function listFolders(body: Record<string, unknown>, options: FolderOptions = {}): Promise<FolderList> {
  const { home = homedir(), platform = process.platform, ms = 2_000, stat: look = stat } = options;
  const isFolder = (path: string) => look(path).then(found => found.isDirectory(), () => false);
  const given = body.path ?? home;

  if (given === '' && platform === 'win32') {
    const drives = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => `${letter}:\\`);
    const there = await Promise.all(drives.map(drive => within(isFolder(drive), ms, false)));
    return { path: '', folders: drives.filter((_drive, index) => there[index]).map(drive => ({ name: drive, path: drive })) };
  }
  if (typeof given !== 'string' || !given || given.length > 4096 || !isAbsolute(given)) throw new ProjectsError(400, 'path must be the absolute path of a folder.');
  const path = resolve(given);
  const entries = await within(readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => error), ms, undefined);
  if (!entries) throw new ProjectsError(504, 'The folder did not answer.');
  if (entries instanceof Error) {
    if (entries.code === 'ENOENT' || entries.code === 'ENOTDIR') throw new ProjectsError(404, 'There is no such folder.');
    throw new ProjectsError(403, 'This folder cannot be read.');
  }

  const names = entries.filter(entry => (body.hidden === true || !/^[.$]/.test(entry.name)) && (entry.isDirectory() || entry.isSymbolicLink()));
  // A link counts when it leads to a folder.
  const real = await Promise.all(names.map(entry => entry.isDirectory() || within(isFolder(join(path, entry.name)), ms, false)));
  const sorted = names.filter((_entry, index) => real[index]).map(entry => entry.name).sort(byName.compare);
  const folders = await Promise.all(sorted.slice(0, folderLimit).map(async (name): Promise<FolderEntry> => {
    const inside = join(path, name);
    // In a worktree `.git` is a file.
    const git = await within(look(join(inside, '.git')).then(() => true, () => false), ms, false);
    return { name, path: inside, ...(git ? { git } : {}) };
  }));
  const above = dirname(path), parent = above !== path ? above : platform === 'win32' ? '' : undefined;
  return { path, ...(parent === undefined ? {} : { parent }), folders, ...(sorted.length > folderLimit ? { more: sorted.length - folderLimit } : {}) };
}

/** The answer of `work`, or `late` when it takes longer than `ms`. */
async function within<T, L>(work: Promise<T>, ms: number, late: L): Promise<T | L> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<L>(done => { timer = setTimeout(() => done(late), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}
