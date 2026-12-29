import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { dataFolderName } from '../names';

/** Where the daemon keeps its data, on every system. */
export const defaultDataFolder = (home = homedir()): string => join(home, dataFolderName);

/** Makes the data folder for its owner only. One that exists keeps its mode. */
export function makeDataFolder(folder: string): void {
  // The folders above it are made as usual: they are not the daemon's.
  mkdirSync(dirname(folder), { recursive: true });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
}

export const daemonFile = 'daemon.json';
export const lockFile = 'daemon.lock';
/** Beside the lock: its process number, and the start of the computer it is from. */
export const bootFile = 'daemon.boot';

/** What `daemon.json` holds: where the running daemon listens. */
export interface DaemonInfo {
  pid: number;
  port: number;
  version: string;
  startedAt: string;
}
