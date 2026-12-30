/**
 * What the daemon, the terminal host and the hooks run on: a Node.js, and the npm package beside it (scripts/prepare.cjs). The app brings it, and it
 * runs from a copy in the data folder, because it outlives the app and the app's own folder does not: an AppImage is unmounted when the app ends, the
 * installer of Windows ends every program in the folder it writes to, and an update would change the files under a daemon that runs.
 */
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { makeDataFolder } from '../../src/daemon/paths';

export interface Runtime {
  /** The version and a sum of the files: another build of a version has another one. */
  id: string;
  version: string;
  folder: string;
  node: string;
  main: string;
  cli: string;
}

const runtimesFolder = (data: string) => join(data, 'runtime');

function at(folder: string, id: string, version: string): Runtime {
  const daemon = join(folder, 'dist', 'daemon');
  return { id, version, folder, node: join(folder, 'bin', process.platform === 'win32' ? 'node.exe' : 'node'), main: join(daemon, 'main.js'), cli: join(daemon, 'cli.js') };
}

/** The runtime in a folder that scripts/prepare.cjs made. */
export function readRuntime(folder: string): Runtime {
  let found: { id?: unknown; version?: unknown };
  try {
    found = JSON.parse(readFileSync(join(folder, 'runtime.json'), 'utf8'));
  } catch {
    throw new Error(`There is no runtime in ${folder}. In the repository, npm run app makes it.`);
  }
  if (typeof found.id !== 'string' || !/^[\w.+-]+-[0-9a-f]{12}$/.test(found.id) || typeof found.version !== 'string') throw new Error(`The runtime in ${folder} has no valid runtime.json.`);
  return at(folder, found.id, found.version);
}

/** Only the content and the mode: a copy of the system would keep the mark that macOS puts on downloaded files, and refuse them one by one. */
async function copy(from: string, to: string): Promise<void> {
  await mkdir(to);
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = join(from, entry.name), target = join(to, entry.name);
    if (entry.isDirectory()) await copy(source, target);
    else await pipeline(createReadStream(source), createWriteStream(target, { mode: (await stat(source)).mode & 0o777 }));
  }
}

const size = (file: string) => stat(file).then(found => found.size, () => -1);

/** The copy in the data folder; it is made when there is none, or none that is whole. */
export async function installRuntime(source: string, data: string): Promise<Runtime> {
  const brought = readRuntime(source), folder = join(runtimesFolder(data), brought.id), runtime = at(folder, brought.id, brought.version);
  const whole = async () => await size(runtime.node) === await size(brought.node) && await size(runtime.main) === await size(brought.main);
  if (await whole()) return runtime;
  makeDataFolder(data);
  await mkdir(runtimesFolder(data), { recursive: true, mode: 0o700 });
  const part = `${folder}.${randomUUID()}.part`, broken = `${folder}.${randomUUID()}.part`;
  try {
    await copy(source, part);
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(part, folder);
        break;
      } catch (error) {
        // Another app was faster, and its daemon may run from there by now: nothing that is whole is touched.
        if (await whole()) break;
        // Windows refuses it for a moment too while a virus scanner reads the new files.
        if (attempt === 30 || !['ENOTEMPTY', 'EEXIST', 'EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        // One that is not whole goes out of the way in one step. Deleted file by file it could be the good one of an app that comes in between.
        if (!await rename(folder, broken).then(() => true, () => false)) await new Promise(done => setTimeout(done, 100));
      }
    }
  } finally {
    for (const rest of [part, broken]) await rm(rest, { recursive: true, force: true });
  }
  return runtime;
}

/** Deletes every runtime but `keep`. Only for a moment when neither a daemon nor a terminal host of this data folder runs. */
export async function removeOtherRuntimes(data: string, keep: string): Promise<void> {
  for (const name of await readdir(runtimesFolder(data)).catch(() => [])) {
    const folder = join(runtimesFolder(data), name);
    // Another app can be writing this part now.
    const writing = name.endsWith('.part') && Date.now() - ((await stat(folder).catch(() => undefined))?.mtimeMs ?? 0) < 3_600_000;
    if (name !== keep && !writing) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}
