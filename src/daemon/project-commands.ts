/**
 * The commands of the projects, in `<data>/commands.json`: what prepares a new worktree and what checks it before a merge. Only the page
 * changes them. They are not in the project, where an agent could change what runs on the computer without a question.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { limits, type CommandLists } from './agent-types';
import { writePrivateFile } from './private-file';

export const commandsFile = 'commands.json';

interface Entry extends CommandLists { path: string }

const kinds = ['setup', 'checks'] as const;
const goodCommand = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= limits.command && !/[\0-\x08\x0a-\x1f\x7f]/.test(value);

/** What the person set, as it is kept; throws with the sentence for the person. */
export function checkedCommands(body: Record<string, unknown>): CommandLists {
  const list = (kind: typeof kinds[number]): string[] => {
    const value = body[kind];
    if (!Array.isArray(value)) throw new Error(`${kind} must be a list of commands.`);
    if (value.length > limits.commands) throw new Error(`At most ${limits.commands} commands in ${kind}.`);
    const commands = value.map((command: unknown) => (typeof command === 'string' ? command.trim() : command));
    if (!commands.every(goodCommand)) throw new Error(`Each command must be one line of 1 to ${limits.command.toLocaleString('en-US')} characters.`);
    return commands;
  };
  return { setup: list('setup'), checks: list('checks') };
}

export class ProjectCommands {
  readonly file: string;

  /** `same`: whether two paths are one project. */
  constructor(dataFolder: string, private readonly same: (a: string, b: string) => boolean) {
    this.file = join(dataFolder, commandsFile);
  }

  /** Throws when the file cannot be read: nobody may take that for a project without commands. */
  of(path: string): CommandLists {
    const { setup = [], checks = [] } = this.read().find(entry => this.same(entry.path, path)) ?? {};
    return { setup, checks };
  }

  set(path: string, { setup, checks }: CommandLists): void {
    const all = this.read(), others = all.filter(entry => !this.same(entry.path, path)), none = !setup.length && !checks.length;
    if (none && others.length === all.length) return;
    const entries = none ? others : [...others, { path, setup, checks }];
    writePrivateFile(this.file, JSON.stringify({ version: 1, projects: entries }, null, 2));
  }

  private read(): Entry[] {
    let value: { version?: unknown; projects?: unknown } | null;
    try {
      value = JSON.parse(readFileSync(this.file, 'utf8')) as typeof value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      value = null;
    }
    const good = (entry: unknown): entry is Entry => !!entry && typeof entry === 'object' && typeof (entry as Entry).path === 'string'
      && kinds.every(kind => Array.isArray((entry as Entry)[kind]) && (entry as Entry)[kind].every(goodCommand));
    if (value?.version !== 1 || !Array.isArray(value.projects) || !value.projects.every(good)) throw new Error(`${this.file} cannot be read. Fix or delete it: it has the commands of the projects.`);
    return value.projects;
  }
}
