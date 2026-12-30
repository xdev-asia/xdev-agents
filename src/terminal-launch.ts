/**
 * What an AI terminal is started with: the CLI, its arguments, the environment, the PowerShell wrapper of a `.cmd` CLI on Windows,
 * the Claude sign-in script elsewhere, the quota status line, and the session arguments. Pure: no file or process access. The caller
 * does the asynchronous parts first (finding the CLI, the quota capture decision and its slot, the session arguments) and passes the
 * results in.
 */
import { extname, join } from 'node:path';
import { claudeLoginScript } from './claude-login';
import { variables } from './names';
import { powershellArguments } from './powershell';
import { captureEnvironment, type Capture } from './quota-slots';
import { terminalArguments, terminalProfileEnv, terminalProfileId, terminalProviders, type TerminalProfile } from './terminal-profiles';

export type LaunchAction = 'open' | 'bypass' | 'signIn';

export interface LaunchInput {
  profile: TerminalProfile;
  action: LaunchAction;
  platform: string;
  /** `process.env.SystemRoot`; used for the PowerShell path on Windows. */
  systemRoot?: string;
  /** The CLI's absolute path. */
  cli: string;
  /** The quota capture decision of `reserveCapture`, when a slot was reserved. */
  capture?: Capture;
  /** The name of the terminal instead of the one made of the account and the action. */
  name?: string;
  /** The file for `--settings` in place of the one of `capture`; it holds that one's status line too. */
  settingsFile?: string;
  /** More arguments, after `--settings`. */
  args?: readonly string[];
  /** More variables; one of the same name wins over those of the account. */
  env?: Readonly<Record<string, string | null>>;
  /** The arguments of `sessionArguments` and an id for the terminal, for one that is remembered. */
  session?: { args: readonly string[]; terminalId: string };
  /** The folder the terminal starts in. */
  cwd?: string;
}

export interface TerminalLaunchOptions {
  name: string;
  shellPath: string;
  shellArgs: string[];
  cwd?: string;
  /** A `null` value removes the variable from the terminal's environment. */
  env: Record<string, string | null>;
}

export function terminalLaunch(input: LaunchInput): TerminalLaunchOptions {
  const { profile, action, platform, cli } = input;
  const signIn = action === 'signIn';
  const provider = profile.provider;
  const args = terminalArguments(provider, action, profile.linked);
  const env = { ...terminalProfileEnv(profile), [variables.account]: terminalProfileId(profile) };
  if (input.capture) Object.assign(env, captureEnvironment(input.capture, signIn, platform));
  Object.assign(env, input.env);
  const settingsFile = input.settingsFile ?? input.capture?.settingsFile;
  if (!signIn && settingsFile) args.push('--settings', settingsFile);
  if (input.args) args.push(...input.args);
  if (input.session) {
    args.push(...input.session.args);
    env[variables.terminalId] = input.session.terminalId;
  }
  let shellPath = cli;
  let shellArgs = args;
  if (platform === 'win32' && extname(cli).toLowerCase() === '.cmd') {
    shellPath = join(input.systemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    env[variables.cliPath] = cli;
    shellArgs = ['-NoLogo', '-NoProfile', '-Command', `& $env:${variables.cliPath} ${powershellArguments(args)}; exit $LASTEXITCODE`];
  }
  if (provider === 'claude' && signIn && platform !== 'win32') {
    env[variables.cliPath] = cli;
    shellPath = '/bin/sh';
    shellArgs = ['-c', claudeLoginScript];
  }
  return {
    name: input.name ?? [terminalProviders[provider].name, signIn ? 'Sign in' : action === 'bypass' ? 'Bypass' : '', profile.name].filter(Boolean).join(' · '),
    shellPath,
    shellArgs,
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    env
  };
}
