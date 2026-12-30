import { readFile, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface UsageWindow {
  label: string;
  used: number;
  resetsAt?: number;
}

export interface AccountUsage {
  windows: UsageWindow[];
  observedAt?: number;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function windowUsage(label: string, value: unknown, reset: unknown): UsageWindow[] {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1000) return [];
  const resetsAt = typeof reset === 'number' && reset > 0 && reset < 253402300800 ? reset * 1000 : undefined;
  return [{ label, used: value, resetsAt }];
}

/** What the status line of a terminal writes in the folder of its account (media/claude-quota.cjs). */
export const claudeQuotaFile = 'quota.json';
/** The text of the last reading and the second it was taken, which the status line command reads to skip starting node. */
export const claudeQuotaTextFile = 'quota.txt';
export const claudeQuotaStampFile = 'quota.stamp';

/** Removes the quota snapshot and the two files of the status line command, for example before a sign-in. */
export async function clearClaudeQuota(folder: string): Promise<void> {
  await Promise.all([claudeQuotaFile, claudeQuotaTextFile, claudeQuotaStampFile].map(file => unlink(join(folder, file)).catch(() => undefined)));
}

export async function readClaudeQuota(folder: string): Promise<AccountUsage> {
  try {
    const snapshot = object(JSON.parse(await readFile(join(folder, claudeQuotaFile), 'utf8')));
    const windows = object(snapshot.rate_limits);
    const observedAt = snapshot.observedAt;
    if (typeof observedAt !== 'number' || observedAt <= 0 || observedAt > Date.now() + 60_000) return { windows: [] };
    return {
      observedAt,
      windows: [['five_hour', '5h'], ['seven_day', '7d'], ['spend_limit', 'Spend limit']].flatMap(([id, name]) => {
        const limit = object(windows[id]);
        const view = windowUsage(name, limit.used_percentage, limit.resets_at);
        return view.filter(window => window.resetsAt === undefined || window.resetsAt > Date.now());
      })
    };
  } catch {
    return { windows: [] };
  }
}

/** Whether a terminal may get the status line that reads the quota: not when the account or the project has a status line of its own. */
export async function canCaptureClaudeQuota(configDir: string, cwd?: string): Promise<boolean> {
  const files = [join(configDir, 'settings.json')];
  const home = join(homedir(), '.claude');
  for (let folder = cwd; folder; folder = dirname(folder)) {
    const settings = join(folder, '.claude');
    const isUserSettings = process.platform === 'win32' ? settings.toLowerCase() === home.toLowerCase() : settings === home;
    if (!isUserSettings) files.push(join(settings, 'settings.json'), join(settings, 'settings.local.json'));
    if (folder === dirname(folder)) break;
  }
  const conflicts = await Promise.all(files.map(async file => {
    try {
      return 'statusLine' in object(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }));
  return !conflicts.includes(true);
}

/** Highest used share across an account's current windows, or undefined when no reading is known. */
export function highestUse(usage: AccountUsage | undefined, now = Date.now()): number | undefined {
  const windows = usage?.windows.filter(window => !window.resetsAt || window.resetsAt > now) ?? [];
  return windows.length ? Math.max(...windows.map(window => window.used)) : undefined;
}
