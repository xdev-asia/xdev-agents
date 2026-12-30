/**
 * Whether a Claude account is signed in, by the word of its own CLI: `claude auth status`. It only informs. An answer that does not come, or
 * that is not understood, is "not known", and nothing is refused for any of them. Codex and Gemini are not asked.
 */
import { spawn } from 'node:child_process';
import { terminalLaunch } from '../terminal-launch';
import { findTerminalExecutable, terminalProfileId, type TerminalProfile } from '../terminal-profiles';
import type { DaemonAccounts } from './accounts';
import { endProgram } from './end-program';
import { terminalEnvironment } from './pty-protocol';
import { executableKey, type DaemonSettings } from './settings';

/** Ends early, with `undefined`, when `signal` says so. */
export type AskSignIn = (profile: TerminalProfile, signal: AbortSignal) => Promise<boolean | undefined>;

/**
 * Asks the CLI that the account's terminals run, with their variables. It starts in the account's own folder, where no settings of a
 * project are. The CLI writes a `.claude.json` in the sign-in folder, as at any start, and would make a linked folder that is gone.
 */
export function askClaude(settings: Pick<DaemonSettings, 'get'>, look: DaemonAccounts['look'], ms = 5_000): AskSignIn {
  return async (profile, signal) => {
    if (await look(profile.configDir) !== 'folder') return undefined;
    const cli = await findTerminalExecutable('claude', String(settings.get(executableKey('claude')) ?? '').trim());
    if (!cli || signal.aborted) return undefined;
    const { shellPath, shellArgs, env } = terminalLaunch({ profile, action: 'open', platform: process.platform, systemRoot: process.env.SystemRoot, cli, args: ['auth', 'status'] });
    return new Promise(done => {
      // A group of its own, so that the end of a shell is also that of the program it waits for. `execFile` makes none.
      const child = spawn(shellPath, shellArgs, {
        cwd: profile.folder, env: terminalEnvironment(process.env, env, process.platform), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, detached: process.platform !== 'win32'
      });
      let said = '';
      const answer = (code: number | null) => {
        clearTimeout(late);
        signal.removeEventListener('abort', end);
        if (code === null) { done(undefined); return; }
        // It ends with code 1 when the account is not signed in, and says so in the same way.
        try {
          const { loggedIn } = JSON.parse(said) as { loggedIn?: unknown };
          done(typeof loggedIn === 'boolean' ? loggedIn : undefined);
        } catch { done(undefined); }
      };
      child.on('error', () => answer(null)).on('close', answer);
      child.stdout.setEncoding('utf8').on('data', (piece: string) => {
        said += piece;
        if (said.length > 64 * 1024) end();
      });
      // Not the options `timeout` and `signal` of Node.js: on Windows the first ends only the shell of a `.cmd`, and the second answers before the
      // program has ended.
      const end = () => void endProgram(child), late = setTimeout(end, ms);
      signal.addEventListener('abort', end);
    });
  };
}

export interface SignInsOptions {
  ask: AskSignIn;
  /** The account with this id; throws when there is none. */
  find(account: string): Promise<TerminalProfile>;
  now?: () => number;
  /** How long an answer is good for: `yes`, and any other, which a sign-in can change at any moment (default 15 s and 3 s). */
  keepMs?: { yes: number; other: number };
  /** How long `of` waits (default 1 s). */
  waitMs?: number;
  /** How long after an answer an account that is not signed in is asked again while one of its agents runs (default 10 s). */
  againMs?: number;
}

/** How many CLIs run at once. */
const atOnce = 2;

export class SignIns {
  /** `signedOut` has another answer for this account. */
  onChange: ((account: string) => void) | undefined;
  /** Whether an agent of the account runs. */
  running: (account: string) => boolean = () => false;

  private readonly now: () => number;
  private readonly known = new Map<string, { value: boolean | undefined; at: number }>();
  /** The checks whose answer is waited for. One that was forgotten meanwhile is in `asking` only. */
  private readonly checks = new Map<string, Promise<boolean | undefined>>();
  private readonly asking = new Set<{ account: string; stop: AbortController; done: Promise<unknown> }>();
  private readonly waiting: (() => void)[] = [];
  private free = atOnce;
  private readonly out = new Set<string>();
  /** The accounts that are asked again, from a "no" to the next "yes". */
  private readonly again = new Map<string, NodeJS.Timeout | undefined>();
  private readonly gone = new Set<string>();
  private disposed = false;

  constructor(private readonly options: SignInsOptions) { this.now = options.now ?? Date.now; }

  /** What is known, or can be known in a moment. What comes later is there at the next call. */
  async of(profile: TerminalProfile): Promise<boolean | undefined> {
    if (profile.provider !== 'claude') return undefined;
    const account = terminalProfileId(profile), known = this.known.get(account), { yes, other } = this.options.keepMs ?? { yes: 15_000, other: 3_000 };
    if (known && Math.abs(this.now() - known.at) < (known.value ? yes : other)) return known.value;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean | undefined>(done => { timer = setTimeout(() => done(this.known.get(account)?.value), this.options.waitMs ?? 1_000); });
    try { return await Promise.race([this.check(account, profile), late]); } finally { clearTimeout(timer); }
  }

  /** The last answer was "no". */
  signedOut(account: string): boolean { return this.out.has(account); }

  /** An agent of the account runs: asks now, and again while the answer is "no". `onChange` tells. */
  look(account: string): void {
    if (account.startsWith('claude:')) void this.options.find(account).then(profile => this.check(account, profile)).catch(() => undefined);
  }

  /** A sign-in may change what is known, also what is being asked right now. */
  forget(account: string): void {
    this.known.delete(account);
    this.checks.delete(account);
    if (this.running(account)) this.look(account);
  }

  /** The account is removed by `work`: until it is gone no CLI may run that writes in its folder again. */
  async whileGoes<T>(account: string, work: () => Promise<T>): Promise<T> {
    this.gone.add(account);
    await this.end(account);
    try {
      const result = await work();
      this.rest(account);
      this.out.delete(account);
      return result;
    } finally {
      this.gone.delete(account);
      this.forget(account);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const account of [...this.again.keys()]) this.rest(account);
    await this.end();
  }

  private async end(account?: string): Promise<void> {
    await Promise.all([...this.asking].filter(check => account === undefined || check.account === account).map(check => { check.stop.abort(); return check.done; }));
  }

  private check(account: string, profile: TerminalProfile): Promise<boolean | undefined> {
    const running = this.checks.get(account);
    if (running) return running;
    const stop = new AbortController();
    const done = this.inTurn(async () => (this.disposed || this.gone.has(account) || stop.signal.aborted ? undefined : this.options.ask(profile, stop.signal))).catch(() => undefined);
    const entry = { account, stop, done };
    this.asking.add(entry);
    const check: Promise<boolean | undefined> = done.then(value => {
      this.asking.delete(entry);
      if (this.checks.get(account) === check) {
        this.checks.delete(account);
        if (!this.disposed && !this.gone.has(account)) this.learn(account, value);
      }
      return value;
    });
    this.checks.set(account, check);
    return check;
  }

  private learn(account: string, value: boolean | undefined): void {
    this.known.set(account, { value, at: this.now() });
    clearTimeout(this.again.get(account));
    if (value === true || !this.running(account)) this.again.delete(account);
    // No answer after a "no" is not a "yes".
    else if (value === false || this.again.has(account)) {
      this.again.set(account, setTimeout(() => { if (this.running(account)) this.look(account); else this.rest(account); }, this.options.againMs ?? 10_000).unref());
    }
    const out = value === false;
    if (out === this.out.has(account)) return;
    if (out) this.out.add(account); else this.out.delete(account);
    this.onChange?.(account);
  }

  private rest(account: string): void {
    clearTimeout(this.again.get(account));
    this.again.delete(account);
  }

  private async inTurn<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--; else await new Promise<void>(next => { this.waiting.push(next); });
    try { return await work(); } finally {
      const next = this.waiting.shift();
      if (next) next(); else this.free++;
    }
  }
}
