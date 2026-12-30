/**
 * The daemon's Accounts and quota API: the accounts of `TerminalProfiles`, the quota of a Claude account read from its snapshot file,
 * and the opening of an account's CLI in the pty host. The quota slots live in the pty host (control requests `reserveSlot` and
 * `releaseSlot`), so they hold across restarts of the daemon.
 */
import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { gitBash } from '../git-bash';
import { variables } from '../names';
import { canCaptureClaudeQuota, clearClaudeQuota, readClaudeQuota, type AccountUsage } from '../account-usage';
import { holdSlot, quotaCaptureLimit, quotaSettingsFile, reserveCapture, type Capture } from '../quota-slots';
import { terminalLaunch, type LaunchAction, type LaunchInput } from '../terminal-launch';
import {
  findTerminalExecutable, LinkError, terminalProfileId, terminalProviderIds, terminalProviders, TerminalProfiles, validTerminalProfileName,
  type TerminalProfile, type TerminalProvider
} from '../terminal-profiles';
import { executableKey, quotaTerminalsKey, type DaemonSettings } from './settings';
import type { SignIns } from './sign-ins';
import type { DaemonTerminals, PublicTerminalInfo, TerminalsEvent } from './terminals';

export const trustFile = 'trust.json';

/** A refusal with the HTTP status the API answers with. */
export class AccountsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/**
 * Whether `path` is a trusted folder: it is, or is inside, a folder of `<data>/trust.json` (`{"folders": [path]}`, which the Projects
 * page writes when the user trusts a project). A missing or bad file trusts nothing. Paths are compared as written, not resolved
 * through links, and without case on Windows.
 */
export function isTrusted(dataFolder: string, path: string): boolean {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  let folders: unknown;
  try { folders = (JSON.parse(readFileSync(join(dataFolder, trustFile), 'utf8')) as { folders?: unknown }).folders; } catch { return false; }
  if (!Array.isArray(folders)) return false;
  const normal = (value: string) => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value));
  const target = normal(path);
  return folders.some(folder => {
    if (typeof folder !== 'string' || !isAbsolute(folder)) return false;
    const root = normal(folder);
    return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
  });
}

/** An account as the page sees it. No local path: the page has no use for it. */
export interface PublicAccount {
  id: string;
  provider: TerminalProvider;
  name: string;
  createdAt?: number;
  lastUsedAt?: number;
  /** It uses a sign-in folder of the person, which stays when the account is removed. */
  linked?: true;
  /** A Claude account's quota from its snapshot file; `windows` is empty when there is none. */
  quota?: AccountUsage;
  /** A Claude account: whether its CLI says that it is signed in. Absent when that is not known. */
  signedIn?: boolean;
}

/** `ownSignIn`: this computer has a `~/.claude` that no account uses yet, so the page can offer it. */
export interface AccountList { accounts: PublicAccount[]; ownSignIn?: true }

export interface DaemonAccountsOptions {
  dataFolder: string;
  /** The folder holding `claude-quota.cjs` and the quota settings files. */
  mediaFolder: string;
  settings: DaemonSettings;
  /** Without it (a daemon with no pty host) accounts are managed but no terminal opens. */
  terminals?: DaemonTerminals;
  /** Without it nothing is known of the sign-ins. */
  signIns?: Pick<SignIns, 'of' | 'forget' | 'whileGoes'>;
  /** How long the check that `cwd` is a folder may take (default 2 s). */
  statMs?: number;
  /** Reads a path's type (tests give one that never answers). */
  stat?: (path: string) => Promise<{ isDirectory(): boolean }>;
}

/** What a terminal is opened with, once the caller has looked at the folder and at the trust. */
export interface AccountLaunch {
  action: LaunchAction;
  cwd: string;
  trusted: boolean;
  /** What an agent adds to the start. `capture` is there when its terminal reads the quota; the slot goes back when this throws. */
  extras?: (capture: Capture | undefined) => Promise<Pick<LaunchInput, 'name' | 'settingsFile' | 'args' | 'env' | 'session'>>;
}

const accountPattern = /^(claude|codex|gemini):([a-f0-9-]{36})$/;
const actions: readonly LaunchAction[] = ['open', 'bypass', 'signIn'];
/** Stands for a slot while `reserveCapture` only decides whether a terminal is eligible; the pty host gives the real one. */
const eligible = 'eligible';

export class DaemonAccounts {
  /** The terminal accounts of the data folder. */
  readonly profiles: TerminalProfiles;
  /** The terminals in which a person signs in, each with its account. */
  private readonly signingIn = new Map<string, string>();

  constructor(private readonly options: DaemonAccountsOptions) {
    this.profiles = new TerminalProfiles(options.dataFolder);
  }

  async list(): Promise<AccountList> {
    const accounts = Promise.all((await this.profiles.list()).map(async profile => {
      const [account, signedIn] = await Promise.all([this.view(profile), this.options.signIns?.of(profile)]);
      return { ...account, ...(signedIn === undefined ? {} : { signedIn }) };
    }));
    // Only a look at the folder: no program runs for it before the person links it.
    const own = await this.offersOwn();
    return { accounts: await accounts, ...(own ? { ownSignIn: true } : {}) };
  }

  async add(body: Record<string, unknown>): Promise<PublicAccount> {
    const provider = this.provider(body.provider), label = this.name(body.name);
    return this.view(await this.profiles.add(provider, label));
  }

  /** `{provider, name, path}`: an account that uses the sign-in in a folder of this computer, such as `~/.claude`. */
  async link(body: Record<string, unknown>): Promise<PublicAccount> {
    const provider = this.provider(body.provider), label = this.name(body.name), { path } = body;
    if (typeof path !== 'string' || !path || path.length > 4096) throw new AccountsError(400, 'path must be the path of a folder.');
    const full = /^~[\\/]/.test(path) ? join(homedir(), path.slice(2)) : path;
    if (!isAbsolute(full)) throw new AccountsError(400, 'path must be absolute, or begin with ~/.');
    const answer = await this.look(full);
    if (answer === 'late') throw new AccountsError(400, 'The folder did not answer.');
    if (answer === 'not') throw new AccountsError(400, 'path is not a folder that exists.');
    try {
      return await this.view(await this.profiles.link(provider, label, full));
    } catch (error) {
      throw error instanceof LinkError ? new AccountsError(error.taken ? 409 : 400, error.message) : error;
    }
  }

  async rename(body: Record<string, unknown>): Promise<PublicAccount> {
    const profile = await this.find(body.account);
    const label = this.name(body.name);
    await this.profiles.rename(profile, label);
    return this.view({ ...profile, name: label });
  }

  /** Closes the account's terminals (reason `host`), then deletes its folder: sign-in data and CLI history included, unless they are in a linked one. */
  async remove(body: Record<string, unknown>): Promise<{ removed: true }> {
    const profile = await this.find(body.account);
    await this.options.terminals?.closeWhere({ [variables.account]: terminalProfileId(profile) });
    const remove = () => this.profiles.remove(profile);
    await (this.options.signIns?.whileGoes(terminalProfileId(profile), remove) ?? remove());
    return { removed: true };
  }

  async open(body: Record<string, unknown>): Promise<{ terminal: PublicTerminalInfo; capture: boolean }> {
    const profile = await this.find(body.account);
    const action = body.action ?? 'open';
    if (typeof action !== 'string' || !(actions as readonly string[]).includes(action)) throw new AccountsError(400, `action must be one of ${actions.join(', ')}.`);
    const launchAction = action as LaunchAction;
    const cwd = await this.folder(body.cwd, launchAction);
    return this.launch(profile, { action: launchAction, cwd, trusted: isTrusted(this.options.dataFolder, cwd) });
  }

  /** Opens the CLI of an account: the program, the quota slot and the environment, for the Accounts page and for the agents. */
  async launch(profile: TerminalProfile, { action: launchAction, cwd, trusted, extras }: AccountLaunch): Promise<{ terminal: PublicTerminalInfo; capture: boolean }> {
    const terminals = this.options.terminals;
    if (!terminals) throw new AccountsError(503, 'This daemon runs without terminals.');

    const { provider } = profile;
    if (launchAction === 'bypass' && !trusted) throw new AccountsError(403, 'Trust this folder before opening a bypass session.');
    const { settings } = this.options;
    const setting = executableKey(provider), preferred = String(settings.get(setting) ?? '').trim();
    const cli = await findTerminalExecutable(provider, preferred);
    if (!cli) {
      const { name, setup } = terminalProviders[provider];
      throw new AccountsError(409, preferred
        ? `Set ${setting} to an absolute executable path on this computer.`
        : `${name} was not found on this computer. Install it (${setup}) or set ${setting} on the Settings page.`);
    }

    // Claude Code would make the folder again and ask for a sign-in, as if the account had never had one.
    if (profile.linked && await this.look(profile.configDir) !== 'folder') {
      throw new AccountsError(409, `The sign-in folder of this account, ${profile.configDir}, is not there or does not answer. Put it back, or remove the account.`);
    }

    const signIn = launchAction === 'signIn';
    if (provider === 'claude' && signIn) await clearClaudeQuota(profile.folder);
    const limit = quotaCaptureLimit(settings.get(quotaTerminalsKey));
    // This only decides whether the terminal may have a slot; the pty host then gives it, in one step of its own, so two requests
    // cannot both take the last one.
    const decision = await reserveCapture({
      provider, trusted, signIn, platform: process.platform, limit,
      canCapture: () => canCaptureClaudeQuota(profile.configDir, cwd), reserve: () => eligible
    });
    const slot = decision.capture ? await terminals.reserveSlot(terminalProfileId(profile), limit) : undefined;
    // The slot goes back at once when the rest throws; otherwise the terminal adopts it when it opens, and gives it back when it closes.
    const opened = await holdSlot(slot, held => { void terminals.releaseSlot(held).catch(() => undefined); }, async () => {
      const capture = slot ? {
        slot, hook: join(this.options.mediaFolder, 'claude-quota.cjs'), node: process.execPath, folder: profile.folder,
        settingsFile: join(this.options.mediaFolder, quotaSettingsFile(process.platform, gitBash(process.env)))
      } : undefined;
      const launch = terminalLaunch({ profile, action: launchAction, platform: process.platform, systemRoot: process.env.SystemRoot, cli, capture, cwd, ...await extras?.(capture) });
      void this.profiles.touch(profile);
      return terminals.open({ ...launch });
    });
    if (signIn) {
      this.options.signIns?.forget(terminalProfileId(profile));
      this.signingIn.set(opened.id, terminalProfileId(profile));
    }
    return { terminal: opened, capture: Boolean(slot) };
  }

  /** Every event of the terminals: after a sign-in the account is asked again. */
  terminalEvent(event: TerminalsEvent): void {
    if (event.type !== 'terminal.closed') return;
    const account = this.signingIn.get(event.terminal);
    if (account && this.signingIn.delete(event.terminal)) this.options.signIns?.forget(account);
  }

  private provider(value: unknown): TerminalProvider {
    if (typeof value !== 'string' || !(terminalProviderIds as string[]).includes(value)) throw new AccountsError(400, `provider must be one of ${terminalProviderIds.join(', ')}.`);
    return value as TerminalProvider;
  }

  private name(value: unknown): string {
    if (typeof value !== 'string' || !validTerminalProfileName(value.trim())) throw new AccountsError(400, 'name must be 1 to 80 characters on one line.');
    return value.trim();
  }

  /**
   * The folder a terminal starts in: absolute and existing. A sign-in may leave it out and starts in the home folder. The path is
   * resolved once (`..` removed) and that one string is checked for trust and given to the terminal.
   */
  private async folder(value: unknown, action: LaunchAction): Promise<string> {
    if (value === undefined && action === 'signIn') return homedir();
    if (typeof value !== 'string' || !value || value.length > 4096 || !isAbsolute(value)) throw new AccountsError(400, 'cwd must be the absolute path of a folder.');
    const cwd = resolve(value);
    const answer = await this.look(cwd);
    if (answer === 'late') throw new AccountsError(400, 'The folder did not answer.');
    if (answer === 'not') throw new AccountsError(400, 'cwd is not a folder that exists.');
    return cwd;
  }

  /** Whether a path is a folder; `late` for a network path that does not answer, which must not hold the request. */
  async look(path: string): Promise<'folder' | 'not' | 'late'> {
    let timer: NodeJS.Timeout | undefined;
    const answer = await Promise.race([
      (this.options.stat ?? stat)(path).then(info => (info.isDirectory() ? 'folder' as const : 'not' as const), () => 'not' as const),
      new Promise<'late'>(done => { timer = setTimeout(() => done('late'), this.options.statMs ?? 2_000); }),
    ]);
    clearTimeout(timer);
    return answer;
  }

  private async offersOwn(): Promise<boolean> {
    // The home folder can be on a network as well.
    return await this.look(join(homedir(), '.claude')) === 'folder' && this.profiles.offersOwn('claude');
  }

  /** The Claude Code accounts with the folder that each keeps its conversations in. */
  async claudeFolders(): Promise<{ id: string; name: string; folder: string }[]> {
    return (await this.profiles.list('claude')).map(profile => ({ id: terminalProfileId(profile), name: profile.name, folder: profile.configDir }));
  }

  /** The account with this id; throws when there is none. */
  async find(account: unknown): Promise<TerminalProfile> {
    const match = typeof account === 'string' ? accountPattern.exec(account) : null;
    if (!match) throw new AccountsError(400, 'account must be an id from the accounts list, such as claude:<uuid>.');
    const profile = (await this.profiles.list(match[1] as TerminalProvider)).find(candidate => basename(candidate.folder) === match[2]);
    if (!profile) throw new AccountsError(404, 'No such account.');
    return profile;
  }

  private async view(profile: TerminalProfile): Promise<PublicAccount> {
    const { folder, configDir: _configDir, ...rest } = profile;
    return { id: terminalProfileId(profile), ...rest, ...(profile.provider === 'claude' ? { quota: await readClaudeQuota(folder) } : {}) };
  }
}
