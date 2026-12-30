/**
 * The settings: `settings.json` in the data folder, read and written as JSON with comments (`jsonc-parser`), so a write keeps what
 * the person typed. Nothing of a project's folder is read: a committed file cannot name the program that an agent is started with.
 */
import { chmodSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import { commandName, defaultTerminalPort } from '../names';
import { terminalProviderIds, terminalProviders, type TerminalProvider } from '../terminal-profiles';
import { makeDataFolder } from './paths';
import { defaultPtySettings } from './pty-protocol';

export const userSettingsFile = 'settings.json';

export interface SettingSchema {
  type: 'string' | 'integer';
  minimum?: number;
  maximum?: number;
  default?: unknown;
  description: string;
  /** It names a program to run: the page asks before it changes. */
  locked?: boolean;
}

/** A refusal with the HTTP status the API answers with. */
export class SettingsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** A setting as the page sees it: its schema, and the person's value when there is one. */
export interface SettingView extends Omit<SettingSchema, 'locked'> {
  key: string;
  locked: boolean;
  value?: unknown;
}

/** The setting that names the program of a CLI. */
export const executableKey = (provider: TerminalProvider) => `${provider}Executable`;
export const quotaTerminalsKey = 'quota.terminalsPerAccount';
/** The setting that fixes the port of the terminal streams. */
export const terminalPortKey = 'terminalPort';
export const terminalLimitKey = 'terminals.limit';

export const settingSchemas: ReadonlyMap<string, SettingSchema> = new Map<string, SettingSchema>([
  ...terminalProviderIds.map((provider): [string, SettingSchema] => [executableKey(provider), {
    type: 'string', default: '', locked: true,
    description: `The absolute path of the ${terminalProviders[provider].name} program. Empty: it is looked for on the PATH and in the usual folders.`
  }]),
  [quotaTerminalsKey, {
    type: 'integer', minimum: -1, default: 2,
    description: 'How many Claude Code terminals of an account read its quota for the Accounts page, through their status line. 0: none. -1: all of them.'
  }],
  [terminalPortKey, {
    type: 'integer', minimum: 0, maximum: 65_535,
    description: `The port of the terminal streams on 127.0.0.1. Without a value it is ${defaultTerminalPort}, or a free one while that is busy. 0 takes a free one at each start of the terminal host. Used after "${commandName} stop --terminals" and "${commandName} start".`
  }],
  [terminalLimitKey, {
    type: 'integer', minimum: 1, maximum: 1_000, default: defaultPtySettings.maxTerminals,
    description: 'How many terminals can be open at once, those of the agents included. Each agent is a program of its own: before you raise it, look how much memory is free. Used at once.'
  }]
]);

type Values = Record<string, unknown>;

function parseValues(text: string): { value: Values; valid: boolean } {
  if (!text.trim()) return { value: {}, valid: true };
  const errors: ParseError[] = [];
  const value = parse(text, errors, { allowTrailingComma: true, disallowComments: false }) as unknown;
  const valid = !errors.length && !!value && typeof value === 'object' && !Array.isArray(value);
  return { value: valid ? value as Values : {}, valid };
}

/** The permission bits of an existing file, or undefined when it does not exist. */
function fileMode(file: string): number | undefined {
  try { return statSync(file).mode & 0o777; } catch { return undefined; }
}

const isPort = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 65_535;

export class DaemonSettings {
  /** A setting was written. */
  onChange: ((key: string) => void) | undefined;

  private readonly file: string;

  constructor(options: { dataFolder: string }) {
    this.file = join(options.dataFolder, userSettingsFile);
  }

  /** The person's value, else the default; undefined when there is neither. A file edited by hand can hold any value. */
  get(key: string): unknown {
    const value = this.values()[key];
    return value === undefined ? settingSchemas.get(key)?.default : value;
  }

  /** The port the person set for the terminal streams, 0 for a free one; undefined when none is set, or what is set is no port. */
  terminalPort(): number | undefined {
    const value = this.get(terminalPortKey);
    return isPort(value) ? value : undefined;
  }

  /** Why `terminalPort` is not what the settings file seems to say, for `status`; undefined when it is. */
  terminalPortProblem(): string | undefined {
    const { value, valid } = parseValues(this.text());
    if (!valid) return `${this.file} is not valid JSON with comments; the settings in it are ignored.`;
    const port = value[terminalPortKey];
    if (port === undefined || isPort(port)) return undefined;
    return `${terminalPortKey} is ${JSON.stringify(port)}, not a whole number from 0 to 65535, so it is ignored.`;
  }

  list(): SettingView[] {
    const values = this.values();
    return [...settingSchemas].map(([key, { locked = false, ...schema }]) => ({
      key, ...schema, locked, ...(values[key] === undefined ? {} : { value: values[key] })
    }));
  }

  /** One change from the page: `{ key, value }`, where `null` puts the default back. Returns the setting as `list` gives it. */
  apply(body: Record<string, unknown>): { setting: SettingView } {
    const { key } = body;
    if (typeof key !== 'string' || !settingSchemas.has(key)) throw new SettingsError(400, 'key must be a setting that the daemon knows.');
    if (!('value' in body)) throw new SettingsError(400, 'value is required; null puts the default back.');
    this.set(key, body.value);
    return { setting: this.list().find(setting => setting.key === key)! };
  }

  /** Writes a value that fits the schema of the setting, keeping the comments and the other keys of the file; null or undefined removes it. */
  set(key: string, value: unknown): void {
    const schema = settingSchemas.get(key);
    if (!schema) throw new SettingsError(400, `Unknown setting ${key}.`);
    const checked = checkedValue(schema, value);
    const text = this.text();
    if (!parseValues(text).valid) throw new SettingsError(409, `${this.file} is not valid JSON with comments; fix it before a setting is written.`);
    const before = text.trim() ? text : '{}';
    const next = applyEdits(before, modify(before, [key], checked, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' } }));
    makeDataFolder(dirname(this.file));
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, next.endsWith('\n') ? next : `${next}\n`);
      // The rewrite keeps the mode of the file it replaces (Windows has no mode bits to keep).
      const mode = process.platform === 'win32' ? undefined : fileMode(this.file);
      if (mode !== undefined) chmodSync(temporary, mode);
      renameSync(temporary, this.file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    this.onChange?.(key);
  }

  private text(): string {
    try { return readFileSync(this.file, 'utf8'); } catch { return ''; }
  }

  private values(): Values {
    return parseValues(this.text()).value;
  }
}

/** The value to store; undefined for the default again. Throws when it does not fit. */
function checkedValue(schema: SettingSchema, value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (schema.type === 'integer' ? !Number.isInteger(value) : typeof value !== 'string') {
    throw new SettingsError(400, `This setting takes ${schema.type === 'integer' ? 'a whole number' : 'text'}.`);
  }
  const { minimum = -Infinity, maximum = Infinity } = schema;
  if (typeof value === 'number' && (value < minimum || value > maximum)) {
    throw new SettingsError(400, maximum === Infinity ? `Use a number from ${minimum}.` : `Use a number from ${minimum} to ${maximum}.`);
  }
  if (typeof value === 'string' && value.length > 4096) throw new SettingsError(400, 'The value is too long.');
  return value;
}
