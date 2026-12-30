import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const terminalProviders: Record<'claude' | 'codex' | 'gemini', { name: string; bin: string; setup: string; usage: string; note?: string }> = {
  claude: { name: 'Claude Code', bin: 'claude', setup: 'https://code.claude.com/docs/en/setup', usage: '/usage' },
  codex: { name: 'Codex', bin: 'codex', setup: 'https://developers.openai.com/codex/cli', usage: '/status' },
  gemini: {
    name: 'Gemini CLI', bin: 'gemini', setup: 'https://geminicli.com/docs/get-started/', usage: '/stats model',
    // Since 18 June 2026 Google no longer serves Gemini CLI to free, AI Pro, and AI Ultra accounts.
    note: 'Paid API key, Vertex AI, or Gemini Code Assist Standard/Enterprise only'
  }
};

export type TerminalProvider = keyof typeof terminalProviders;
export const terminalProviderIds = Object.keys(terminalProviders) as TerminalProvider[];

const bypassArguments: Record<TerminalProvider, readonly string[]> = {
  claude: ['--dangerously-skip-permissions'],
  codex: ['--dangerously-bypass-approvals-and-sandbox'],
  gemini: ['--approval-mode=yolo']
};

/** `linked`: the CLI finds the sign-in of a linked folder where it put it itself, which may be the keyring of the computer. */
export function terminalArguments(provider: TerminalProvider, launch: 'open' | 'signIn' | 'bypass', linked = false): string[] {
  const args = provider === 'codex' && !linked ? ['-c', 'cli_auth_credentials_store=file'] : [];
  if (launch === 'bypass') args.push(...bypassArguments[provider]);
  if (launch === 'signIn' && provider === 'codex') args.push('login');
  if (launch === 'signIn' && provider === 'claude') args.push('auth', 'login', '--claudeai');
  return args;
}

/** An account of a CLI: a name, and the folder the CLI keeps its sign-in in. */
export interface TerminalProfile {
  provider: TerminalProvider;
  name: string;
  /** The account's own folder, `<data>/accounts/<provider>/<uuid>`: what the app keeps of it. */
  folder: string;
  /** The folder the CLI keeps its sign-in, its settings and its history in: `home` in the account's own, or the linked one. */
  configDir: string;
  /** `configDir` is a folder of the person, such as `~/.claude`. The app only knows its path, and writes and deletes nothing in it. */
  linked?: true;
  createdAt?: number;
  lastUsedAt?: number;
}

export function terminalProfileId(profile: Pick<TerminalProfile, 'provider' | 'folder'>): string {
  return `${profile.provider}:${basename(profile.folder)}`;
}

const manifestName = 'account.json';
/** The CLI's folder inside the account's own. */
const homeName = 'home';
const profileId = /^[a-f0-9-]{36}$/;

export function validTerminalProfileName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0 && name.length <= 80 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name);
}

function checkedName(name: string): string {
  const trimmed = name.trim();
  if (!validTerminalProfileName(trimmed)) throw new Error('The name must be 1 to 80 characters on one line.');
  return trimmed;
}

/** `path`: the linked folder. */
type Manifest = Pick<TerminalProfile, 'name' | 'createdAt' | 'lastUsedAt'> & { path?: string };

/** The manifest of an account, or undefined when it is not one. A time that is no time is left out. */
function readManifest(text: string): Manifest | undefined {
  const value = JSON.parse(text) as Record<string, unknown> | null;
  if (!value || typeof value !== 'object' || !validTerminalProfileName(value.name)) return undefined;
  const manifest: Manifest = { name: value.name };
  for (const key of ['createdAt', 'lastUsedAt'] as const) {
    const time = value[key];
    if (typeof time === 'number' && Number.isSafeInteger(time) && time > 0) manifest[key] = time;
  }
  if ('path' in value) {
    // Without its path a linked account would open with an empty sign-in of its own.
    if (typeof value.path !== 'string' || !isAbsolute(value.path)) return undefined;
    manifest.path = value.path;
  }
  return manifest;
}

function profileOf(provider: TerminalProvider, folder: string, { path, ...manifest }: Manifest): TerminalProfile {
  return { ...manifest, provider, folder, ...(path === undefined ? { configDir: join(folder, homeName) } : { configDir: path, linked: true }) };
}

/** A sign-in folder that cannot be linked, with the reason for the person. */
export class LinkError extends Error {
  constructor(message: string, readonly taken = false) { super(message); }
}

/** The folder a CLI uses when its variable is not set. */
const standardFolder = (provider: TerminalProvider): string => join(homedir(), `.${provider}`);

/** Compared as written, and without case on Windows. */
function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Where a folder really is, or undefined when there is none. */
async function realFolder(path: string): Promise<string | undefined> {
  try {
    return (await stat(path)).isDirectory() ? await realpath(path) : undefined;
  } catch {
    return undefined;
  }
}

function isWithin(path: string, folder: string): boolean {
  const way = relative(folder, path);
  return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/** The accounts of the data folder. */
export class TerminalProfiles {
  private readonly root: string;
  /** The last link that was asked for: they go one after the other, so that two cannot take one folder. */
  private linking: Promise<unknown> = Promise.resolve();

  constructor(dataFolder: string) {
    this.root = join(dataFolder, 'accounts');
  }

  async list(provider?: TerminalProvider): Promise<TerminalProfile[]> {
    const results = await Promise.all((provider ? [provider] : terminalProviderIds).map(id => this.listProvider(id)));
    return results.flat();
  }

  private async listProvider(provider: TerminalProvider): Promise<TerminalProfile[]> {
    const root = join(this.root, provider);
    const entries = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const profiles = await Promise.all(entries
      .filter(entry => entry.isDirectory() && profileId.test(entry.name))
      .map(async (entry): Promise<TerminalProfile | undefined> => {
        const folder = join(root, entry.name);
        try {
          const manifest = readManifest(await readFile(join(folder, manifestName), 'utf8'));
          return manifest && profileOf(provider, folder, manifest);
        } catch (error) {
          if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
          throw error;
        }
      }));
    return profiles.filter(profile => profile !== undefined).sort((a, b) => a.name.localeCompare(b.name));
  }

  async add(provider: TerminalProvider, name: string): Promise<TerminalProfile> {
    const manifest: Manifest = { name: checkedName(name), createdAt: Date.now() };
    const folder = join(this.root, provider, randomUUID());
    const configDir = join(folder, homeName);
    // The mode is for each folder that is made here.
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, manifestName), JSON.stringify(manifest), { mode: 0o600, flag: 'wx' });
    return profileOf(provider, folder, manifest);
  }

  /** An account that uses the sign-in in a folder that exists. Only its path is kept, in the manifest of the account. */
  link(provider: TerminalProvider, name: string, path: string): Promise<TerminalProfile> {
    const linked = this.linking.then(() => this.linkFolder(provider, name, path));
    this.linking = linked.catch(() => undefined);
    return linked;
  }

  private async linkFolder(provider: TerminalProvider, name: string, path: string): Promise<TerminalProfile> {
    const label = checkedName(name);
    if (!isAbsolute(path)) throw new LinkError('The path of a sign-in folder must be absolute.');
    const given = resolve(path), real = await realFolder(given);
    if (!real) throw new LinkError(`${given} is not a folder that exists.`);
    if (provider === 'gemini' && basename(given) !== '.gemini') throw new LinkError('Gemini CLI keeps its sign-in in a folder named .gemini: choose that one.');
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const accounts = await realpath(this.root);
    if (isWithin(real, accounts) || isWithin(accounts, real)) throw new LinkError(`${given} belongs to the accounts of this app: choose the folder of a CLI.`);
    const other = await this.linkedTo(provider, given, real);
    if (other) throw new LinkError(`${given} is linked already, by the account ${other.name}.`, true);
    // The CLI's own folder is kept under its usual path, by which `terminalProfileEnv` knows it, also when the person gave another way to it.
    const standard = standardFolder(provider);
    const manifest: Manifest = { name: label, createdAt: Date.now(), path: samePath(await realFolder(standard) ?? '', real) ? standard : given };
    const folder = join(this.root, provider, randomUUID());
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, manifestName), JSON.stringify(manifest), { mode: 0o600, flag: 'wx' });
    return profileOf(provider, folder, manifest);
  }

  /** The account that uses this folder, in whatever way the path of either is written. */
  private async linkedTo(provider: TerminalProvider, path: string, real: string): Promise<TerminalProfile | undefined> {
    for (const other of await this.list(provider)) {
      if (other.linked && (samePath(other.configDir, path) || samePath(await realFolder(other.configDir) ?? '', real))) return other;
    }
    return undefined;
  }

  /** Whether the CLI's own folder, such as `~/.claude`, is there and no account uses it yet. */
  async offersOwn(provider: TerminalProvider): Promise<boolean> {
    const own = standardFolder(provider), real = await realFolder(own);
    return real !== undefined && !await this.linkedTo(provider, own, real);
  }

  async rename(profile: TerminalProfile, name: string): Promise<void> {
    const checked = checkedName(name);
    await this.update(profile, current => ({ ...current, name: checked }));
  }

  /** Records when the account was last opened. Failures are ignored because the time is informational. */
  async touch(profile: TerminalProfile): Promise<void> {
    await this.update(profile, current => ({ ...current, lastUsedAt: Date.now() })).catch(() => undefined);
  }

  /** The account as it is kept now; throws when it is not one of these. */
  private async current({ provider, folder }: TerminalProfile): Promise<TerminalProfile> {
    const found = (await this.list(provider)).find(profile => profile.folder === folder);
    if (!found) throw new Error('This account is no longer available.');
    return found;
  }

  private async update(profile: TerminalProfile, change: (current: Manifest) => Manifest): Promise<void> {
    const { name, createdAt, lastUsedAt, folder, configDir, linked } = await this.current(profile);
    const temporary = join(folder, `${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(change({ name, createdAt, lastUsedAt, ...(linked && { path: configDir }) })), { mode: 0o600, flag: 'wx' });
      await rename(temporary, join(folder, manifestName));
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  /** Deletes the account's own folder, with the sign-in and the history in it. A linked folder is not in there and stays. */
  async remove(profile: TerminalProfile): Promise<void> {
    const { provider, folder } = await this.current(profile);
    const target = await realpath(folder);
    if (target !== join(await realpath(this.root), provider, basename(folder))) throw new Error('The account points outside its folder.');
    await rm(target, { recursive: true, force: false, maxRetries: 3 });
  }
}

export async function findTerminalExecutable(provider: TerminalProvider, preferred: string): Promise<string | undefined> {
  const windows = process.platform === 'win32';
  const binary = terminalProviders[provider].bin;
  const names = windows ? [binary + '.exe', binary + '.cmd'] : [binary];
  const folders = [join(homedir(), '.local', 'bin'), ...(process.env.PATH ?? '').split(delimiter)
    .map(folder => folder.replace(/^"(.*)"$/, '$1')).filter(isAbsolute)];
  if (windows) {
    if (process.env.APPDATA) folders.push(join(process.env.APPDATA, 'npm'));
    if (provider === 'codex' && process.env.LOCALAPPDATA) {
      folders.push(join(process.env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'));
    }
  }
  const candidates = preferred
    ? [preferred]
    : folders.flatMap(folder => names.map(name => join(folder, name)));
  for (const candidate of new Set(candidates)) {
    if (!isAbsolute(candidate) || (windows && !['.exe', '.cmd'].includes(extname(candidate).toLowerCase()))) continue;
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return undefined;
}

/**
 * What Claude Code 2.1.358 gives to the programs it runs. A daemon that was started from such a session hands them on, and an agent would take
 * itself for a part of that session, with its token for messages.
 */
const ofAnotherSession = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_PID', 'CLAUDE_EFFORT'
];

/**
 * The variables of a terminal of an account; `null` takes one away. For a linked folder that is the CLI's own (`~/.claude`) the variable of
 * the folder is taken away instead of set to it, because that is not the same for Claude Code: with the variable set it looks for
 * `.claude.json` in the folder instead of beside it, and on macOS for another entry of the keychain, so the person would not be signed in.
 */
export function terminalProfileEnv({ provider, configDir, linked }: Pick<TerminalProfile, 'provider' | 'configDir' | 'linked'>): Record<string, string | null> {
  const standard = linked && samePath(configDir, standardFolder(provider));
  if (provider === 'codex') return {
    CODEX_HOME: standard ? null : configDir,
    CODEX_API_KEY: null,
    CODEX_ACCESS_TOKEN: null,
    OPENAI_API_KEY: null,
    OPENAI_IDENTITY_TOKEN_FILE: null,
    OPENAI_BASE_URL: null
  };
  if (provider === 'gemini') return {
    // It names the folder above `.gemini`. Files in place of the keychain keep the accounts apart; a linked one stays where it is.
    GEMINI_CLI_HOME: standard ? null : linked ? dirname(configDir) : configDir,
    ...(linked ? {} : { GEMINI_FORCE_FILE_STORAGE: 'true' }),
    GEMINI_API_KEY: null,
    GOOGLE_API_KEY: null,
    GOOGLE_APPLICATION_CREDENTIALS: null,
    GOOGLE_GENAI_USE_VERTEXAI: null,
    GOOGLE_GENAI_USE_GCA: null
  };
  return {
    CLAUDE_CONFIG_DIR: standard ? null : configDir,
    ANTHROPIC_API_KEY: null,
    ANTHROPIC_AUTH_TOKEN: null,
    ANTHROPIC_BASE_URL: null,
    ANTHROPIC_PROFILE: null,
    ANTHROPIC_FEDERATION_RULE_ID: null,
    ANTHROPIC_ORGANIZATION_ID: null,
    CLAUDE_CODE_OAUTH_TOKEN: null,
    CLAUDE_CODE_OAUTH_REFRESH_TOKEN: null,
    CLAUDE_CODE_OAUTH_SCOPES: null,
    CLAUDE_CODE_USE_BEDROCK: null,
    CLAUDE_CODE_USE_VERTEX: null,
    CLAUDE_CODE_USE_FOUNDRY: null,
    ...Object.fromEntries(ofAnotherSession.map(name => [name, null]))
  };
}
