import { spawn } from 'node:child_process';
import { delimiter } from 'node:path';
import { endProgram } from '../../src/daemon/end-program';

/** The environment of the daemon, which every terminal gets: that of the person's shell, and nothing of the app. */

/** What an AppImage and Electron set for themselves. */
const ofTheApp = /^(ELECTRON_|APPDIR$|APPIMAGE$|ARGV0$|OWD$|CHROME_DESKTOP$)/;
/** What a shell sets for itself. */
const ofTheShell = new Set(['PWD', 'OLDPWD', 'SHLVL', '_', 'TERM']);

/**
 * `own` is the environment of the app, `shell` what `shellEnvironment` found. A desktop starts an app without what the person's shell files set, and
 * the CLIs are often in a folder that only those name, so the PATH of the shell goes first. An AppImage adds folders of its mount, which is gone when
 * the app ends.
 */
export function daemonEnvironment(own: NodeJS.ProcessEnv, shell: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const mount = own.APPDIR, env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(own)) {
    if (value === undefined || ofTheApp.test(name)) continue;
    if (!mount || !value.includes(mount)) { env[name] = value; continue; }
    const kept = value.split(delimiter).filter(part => part && !part.startsWith(mount));
    if (kept.length) env[name] = kept.join(delimiter);
  }
  if (!shell) return env;
  for (const [name, value] of Object.entries(shell)) if (!(name in env) && !ofTheApp.test(name) && !ofTheShell.has(name)) env[name] = value;
  const folders = [shell.PATH, env.PATH].flatMap(path => path?.split(delimiter) ?? []).filter(Boolean);
  if (folders.length) env.PATH = [...new Set(folders)].join(delimiter);
  return env;
}

const mark = '--xdev-agents-environment--';
const print = `process.stdout.write("${mark}" + JSON.stringify(process.env) + "${mark}")`;

/**
 * What the person's shell sets, as in a new terminal; undefined on Windows, where every program gets the same, and when the shell does not tell in
 * time. `node` prints it: `env` cannot keep values of several lines apart.
 */
export function shellEnvironment(node: string, own: NodeJS.ProcessEnv, platform: string, timeoutMs = 10_000): Promise<NodeJS.ProcessEnv | undefined> {
  const shell = own.SHELL;
  if (platform === 'win32' || !shell) return Promise.resolve(undefined);
  return new Promise(resolve => {
    // In a session of its own, which `execFile` does not make: an interactive shell takes the terminal it is in, and an app that was started from
    // one would be stopped.
    const child = spawn(shell, ['-ilc', `'${node.replace(/'/g, `'\\''`)}' -e '${print}'`], { env: own, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    let said = '';
    const end = () => void endProgram(child), late = setTimeout(end, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (piece: string) => {
      said += piece;
      if (said.length > 4 * 1024 * 1024) end();
    });
    const answer = () => {
      clearTimeout(late);
      try {
        const found: unknown = JSON.parse(said.split(mark)[1]);
        resolve(found && typeof found === 'object' ? found as NodeJS.ProcessEnv : undefined);
      } catch {
        resolve(undefined);
      }
    };
    child.on('error', answer).on('close', answer);
  });
}
