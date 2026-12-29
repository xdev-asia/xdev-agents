/**
 * The daemon's projects and trust: the folders the page lists (`<data>/projects.json`), and the trust in them (`<data>/trust.json`,
 * `{"folders": [...]}`, which `isTrusted` in accounts.ts reads). A project's path is kept as the person gave it: not made canonical,
 * not resolved through links. Both files are private files (private-file.ts).
 */
import { existsSync, readFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { isTrusted, trustFile } from './accounts';
import { writePrivateFile } from './private-file';

export const projectsFile = 'projects.json';

const pathLimit = 4096;
const projectLimit = 200;

/** A refusal with the HTTP status the API answers with. */
export class ProjectsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** A project as the page sees it. */
export interface PublicProject {
  /** The path as it was added. */
  path: string;
  /** The base name of the path. */
  name: string;
  trusted: boolean;
  /** The folder is gone, or did not answer. */
  missing: boolean;
}

export interface ProjectWarning {
  /** Projects whose paths lead to one real folder. */
  code: 'same-real-path';
  paths: string[];
  message: string;
}

export interface DaemonProjectsOptions {
  dataFolder: string;
  /** How long a check of a path may take (default 2 s); a network path that does not answer must not hold a request. */
  statMs?: number;
  /** Reads a path's type (tests give one that never answers). */
  stat?: (path: string) => Promise<{ isDirectory(): boolean }>;
}

/** Whether two paths are one, compared lexically, and without case on Windows. */
function samePath(a: string, b: string): boolean {
  const normal = (value: string) => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value);
  return normal(a) === normal(b);
}

function readObject(file: string): { value: Record<string, unknown>; bad: boolean } {
  if (!existsSync(file)) return { value: {}, bad: false };
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, 'utf8')); } catch { return { value: {}, bad: true }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { value: {}, bad: true };
  return { value: value as Record<string, unknown>, bad: false };
}

export class DaemonProjects {
  private readonly projects: string;
  private readonly trustPath: string;

  constructor(private readonly options: DaemonProjectsOptions) {
    this.projects = join(options.dataFolder, projectsFile);
    this.trustPath = join(options.dataFolder, trustFile);
  }

  async list(): Promise<{ projects: PublicProject[]; warnings: ProjectWarning[] }> {
    const paths = this.paths();
    return { projects: await Promise.all(paths.map(path => this.view(path))), warnings: await this.warnings(paths) };
  }

  async add(body: Record<string, unknown>): Promise<{ project: PublicProject; warnings: ProjectWarning[] }> {
    const path = checkedPath(body.path);
    if (!await this.isFolder(path)) throw new ProjectsError(400, 'path must be a folder that exists.');
    // From here to the write nothing waits, so two adds cannot overwrite each other.
    const paths = this.paths(true);
    if (!paths.some(known => samePath(known, path))) {
      if (paths.length >= projectLimit) throw new ProjectsError(400, `At most ${projectLimit} projects.`);
      this.writeProjects([...paths, path]);
    }
    const all = this.paths();
    return { project: await this.view(all.find(known => samePath(known, path)) ?? path), warnings: await this.warnings(all) };
  }

  remove(body: Record<string, unknown>): { removed: true } {
    const path = this.known(body.path);
    this.writeProjects(this.paths(true).filter(known => !samePath(known, path)));
    // The project's own entry goes with it, so no trust stays behind for a project the page can no longer show. A parent that is
    // trusted is another entry and stays. A bad trust.json does not hold a remove.
    const { value, bad } = readObject(this.trustPath);
    if (!bad && Array.isArray(value.folders)) {
      const next = without(value.folders, path);
      if (next.length !== value.folders.length) writePrivateFile(this.trustPath, JSON.stringify({ ...value, folders: next }, null, 2));
    }
    return { removed: true };
  }

  /** Adds the project's folder to `trust.json`, or takes it out of it; a folder trusted through a parent stays trusted. */
  async trust(body: Record<string, unknown>): Promise<{ project: PublicProject }> {
    const path = this.known(body.path);
    if (typeof body.trusted !== 'boolean') throw new ProjectsError(400, 'trusted must be true or false.');
    // A project whose folder is gone can still be untrusted: its entry must not stay behind.
    if (body.trusted && !await this.isFolder(path)) throw new ProjectsError(400, 'This project is missing.');
    const { value, bad } = readObject(this.trustPath);
    if (bad) throw new ProjectsError(409, `${this.trustPath} is not valid JSON; fix or delete it before trust is changed.`);
    const folders = without(Array.isArray(value.folders) ? value.folders : [], path);
    if (body.trusted) folders.push(path);
    if (existsSync(this.trustPath) || folders.length) writePrivateFile(this.trustPath, JSON.stringify({ ...value, folders }, null, 2));
    return { project: await this.view(path) };
  }

  /** The path of a project the person added (404 for any other), as it is kept in projects.json. */
  known(value: unknown): string {
    const path = checkedPath(value);
    const found = this.paths().find(known => samePath(known, path));
    if (!found) throw new ProjectsError(404, 'No such project.');
    return found;
  }

  private async isFolder(path: string): Promise<boolean> {
    return (await this.timed((this.options.stat ?? stat)(path)))?.isDirectory() ?? false;
  }

  /** The answer of `work`, or undefined when it fails or takes longer than `statMs`. */
  private async timed<T>(work: Promise<T>): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>(done => { timer = setTimeout(() => done(undefined), this.options.statMs ?? 2_000); });
    try {
      return await Promise.race([work.catch(() => undefined), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async view(path: string): Promise<PublicProject> {
    const missing = !await this.isFolder(path);
    return { path, name: basename(path) || path, trusted: !missing && isTrusted(this.options.dataFolder, path), missing };
  }

  /** Two projects that are one folder would each have agents that overwrite the other's work, so the page says so. */
  private async warnings(paths: string[]): Promise<ProjectWarning[]> {
    const groups = new Map<string, string[]>();
    const real = await Promise.all(paths.map(path => this.timed(realpath(path))));
    real.forEach((target, index) => {
      if (target === undefined) return;
      const key = process.platform === 'win32' ? target.toLowerCase() : target;
      groups.set(key, [...(groups.get(key) ?? []), paths[index]]);
    });
    return [...groups.values()].filter(group => group.length > 1)
      .map(group => ({ code: 'same-real-path', paths: group, message: `${group.join(' and ')} lead to the same folder.` }));
  }

  /** The paths of projects.json; a missing or bad file lists none (`strict`: a bad file is refused, so a write does not replace it). */
  private paths(strict = false): string[] {
    const { value, bad } = readObject(this.projects);
    if (bad && strict) throw new ProjectsError(409, `${this.projects} is not valid JSON; fix or delete it before a project is changed.`);
    const list = Array.isArray(value.projects) ? value.projects as unknown[] : [];
    return list.map(entry => (entry as { path?: unknown } | null)?.path).filter((path): path is string => typeof path === 'string' && isAbsolute(path));
  }

  private writeProjects(paths: string[]): void {
    writePrivateFile(this.projects, JSON.stringify({ projects: paths.map(path => ({ path })) }, null, 2));
  }
}

function checkedPath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > pathLimit || !isAbsolute(value)) throw new ProjectsError(400, 'path must be an absolute path.');
  return value;
}

/** The entries of a trust list that are not this folder. */
const without = (entries: unknown[], path: string) => entries.filter(entry => typeof entry !== 'string' || !samePath(entry, path));
