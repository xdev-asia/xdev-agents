import { randomUUID } from 'node:crypto';
import { variables } from './names';

/**
 * Which Claude terminals of an account run the quota status line. `--settings` is fixed when Claude Code starts, so a terminal
 * either captures for its whole life or not at all; this keeps the number of capturing terminals of one account at the limit of the
 * setting `quota.terminalsPerAccount`. The clock and the open terminals are passed in.
 */

/** How long a reservation waits for its terminal to open. */
export const slotLeaseMs = 30_000;

/** `quota.terminalsPerAccount`: a whole number from -1 up (0 = none, -1 = every terminal); anything else reads as the default, 2. */
export function quotaCaptureLimit(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= -1 ? value : 2;
}

export interface LiveTerminal {
  slot?: string;
  /** The id of the account, as `terminalProfileId` gives it. */
  account?: string;
}

interface Slot {
  account: string;
  reservedAt: number;
  adopted: boolean;
}

export class QuotaSlots {
  private readonly slots = new Map<string, Slot>();

  constructor(private readonly options: { now: () => number; live: () => Iterable<LiveTerminal>; id?: () => string }) {}

  /** Takes a slot for the account when there is a free one: one synchronous step, so interleaved callers cannot both take the last. */
  reserve(account: string, limit: number): string | undefined {
    if (limit === 0) return undefined;
    this.prune();
    if (limit > 0 && this.size(account) >= limit) return undefined;
    const slot = (this.options.id ?? randomUUID)();
    this.slots.set(slot, { account, reservedAt: this.options.now(), adopted: false });
    return slot;
  }

  /** A terminal with this slot opened. A slot that was dropped meanwhile is added again: the terminal exists and runs the status line. */
  adopt(slot: string, account: string): void {
    const known = this.slots.get(slot);
    if (known) known.adopted = true;
    else this.slots.set(slot, { account, reservedAt: this.options.now(), adopted: true });
  }

  release(slot: string): void {
    this.slots.delete(slot);
  }

  /** Takes the slots of the terminals that are open, for when this registry is new and they are not. */
  rebuild(): void {
    for (const { slot, account } of this.options.live()) {
      if (slot && account && !this.slots.has(slot)) this.slots.set(slot, { account, reservedAt: this.options.now(), adopted: true });
    }
  }

  size(account: string): number {
    let count = 0;
    for (const slot of this.slots.values()) if (slot.account === account) count++;
    return count;
  }

  /** Drops a reservation that no terminal took in time, and a slot whose terminal is no longer open (a close event can be missed). */
  private prune(): void {
    const now = this.options.now();
    const open = new Set<string>();
    for (const { slot } of this.options.live()) if (slot) open.add(slot);
    for (const [id, slot] of this.slots) {
      if (slot.adopted ? !open.has(id) : now - slot.reservedAt > slotLeaseMs) this.slots.delete(id);
    }
  }
}

type Environment = Readonly<Record<string, unknown>> | undefined;

/** The slot and the account of a terminal, from the environment it was opened with. */
export function slotOf(env: Environment): LiveTerminal {
  const slot = env?.[variables.quotaSlot], account = env?.[variables.account];
  return {
    ...(typeof slot === 'string' && slot ? { slot } : {}),
    ...(typeof account === 'string' && account ? { account } : {})
  };
}

export function terminalOpened(slots: QuotaSlots, env: Environment): void {
  const { slot, account } = slotOf(env);
  if (slot && account) slots.adopt(slot, account);
}

export function terminalClosed(slots: QuotaSlots, env: Environment): void {
  const { slot } = slotOf(env);
  if (slot) slots.release(slot);
}

/**
 * Whether a terminal gets the quota status line: Claude only, in a trusted folder, when no project or user setting has its own
 * status line, and with a free slot. A sign-in terminal gets none on Windows (it never gets `--settings` there) and, elsewhere, execs
 * Claude with the settings only when it holds a slot. `reserve` is called at most once and only when a slot is needed.
 */
export function captureDecision(input: {
  provider: string; trusted: boolean; canCapture: boolean; signIn: boolean; platform: string; limit: number; reserve: () => string | undefined;
}): { capture: boolean; slot?: string } {
  const eligible = input.provider === 'claude' && input.trusted && input.canCapture && input.limit !== 0 && !(input.signIn && input.platform === 'win32');
  if (!eligible) return { capture: false };
  const slot = input.reserve();
  return slot ? { capture: true, slot } : { capture: false };
}

/** The decision of `captureDecision`, after the project settings were looked at (the await): the slot is taken in the turn that follows it. */
export async function reserveCapture(input: {
  provider: string; trusted: boolean; signIn: boolean; platform: string; limit: number;
  canCapture: () => Promise<boolean>; reserve: () => string | undefined;
}): Promise<{ capture: boolean; slot?: string }> {
  const canCapture = input.provider === 'claude' && input.trusted && await input.canCapture();
  return captureDecision({ ...input, canCapture });
}

/**
 * Runs the rest of a launch while holding a slot: work that throws gives the slot back at once instead of after the 30 s lease. A slot
 * that is kept is the terminal's, taken by `adopt` when it opens.
 */
export async function holdSlot<T>(slot: string | undefined, release: (slot: string) => void, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (slot) release(slot);
    throw error;
  }
}

/** What a terminal that holds a slot is started with. */
export interface Capture {
  slot: string;
  /** The program of the status line, media/claude-quota.cjs. */
  hook: string;
  /** What runs it where the PATH of the terminal has no Node.js. */
  node: string;
  /** Where it writes its reading: the account's own folder. */
  folder: string;
  /** The Claude Code settings with the status line command. */
  settingsFile: string;
}

/** The variables of a terminal that holds a slot. */
export function captureEnvironment(capture: Capture, signIn: boolean, platform: string): Record<string, string> {
  return {
    [variables.quotaHook]: capture.hook,
    [variables.node]: capture.node,
    [variables.quotaFolder]: capture.folder,
    [variables.quotaSlot]: capture.slot,
    ...(signIn && platform !== 'win32' ? { [variables.claudeSettings]: capture.settingsFile } : {})
  };
}

/**
 * The file in media/ with the status line command for the shell Claude Code runs it with: on Windows it uses Git Bash when it is
 * installed and PowerShell when it is not (its documentation). `bash` is what `gitBash` finds; that it agrees with Claude Code is unproven.
 */
export function quotaSettingsFile(platform: string, bash: string | undefined): string {
  return platform === 'win32' && !bash ? 'claude-quota-settings-powershell.json' : 'claude-quota-settings.json';
}
