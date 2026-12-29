/** The daemon of the data folder as the app uses it. Finding, starting and proving it is that of the command (src/daemon/daemon-start.ts). */
import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { ensureDaemon, findDaemon, provenRequest, readInfo } from '../../src/daemon/daemon-start';
import { findPtyHost, processAlive } from '../../src/daemon/pty-client';
import { currentServiceHost, startService, unitFor, type ServiceHost } from '../../src/daemon/service';
import { installRuntime, readRuntime, removeOtherRuntimes } from './runtime';

/** A first start can be slow: systems look through a program that they have not seen before. */
const startWaitMs = 30_000;

export interface Connection { pid: number; port: number; version: string }

export interface DaemonOptions {
  data: string;
  port?: number;
  /** The runtime that the app brings (runtime.ts). */
  source: string;
  /** The environment for a daemon that is started now; `node` can be run for it. */
  environment(node: string): Promise<NodeJS.ProcessEnv>;
  services?: ServiceHost;
}

/** Whether the numbers of version `a` are lower; false for anything that is not a version. */
export function olderThan(a: string, b: string): boolean {
  const [left, right] = [a, b].map(text => /^(\d+)\.(\d+)\.(\d+)/.exec(text)?.slice(1).map(Number));
  if (!left || !right) return false;
  const at = left.findIndex((number, index) => number !== right[index]);
  return at >= 0 && left[at] < right[at];
}

export class Daemon {
  /** The version that the app brings. */
  readonly version: string;
  private readonly services: ServiceHost;

  constructor(private readonly options: DaemonOptions) {
    this.version = readRuntime(options.source).version;
    this.services = options.services ?? currentServiceHost();
  }

  /** The one that runs, proven; throws DaemonRefused when something else holds its port. */
  async find(): Promise<Connection | undefined> {
    const found = await findDaemon(this.options.data);
    return found && { pid: found.info.pid, port: found.info.port, version: String(found.status.version) };
  }

  async start(): Promise<Connection> {
    const { data, port, source } = this.options;
    // The daemon that systemd starts for the person stays that one, as with the command.
    const unit = unitFor(this.services, data);
    if (unit) await ensureDaemon({ data, startWaitMs, spawnDaemon: () => startService(this.services, unit) });
    else {
      const runtime = await installRuntime(source, data);
      const recorded = readInfo(data)?.info.pid;
      if (!(recorded && processAlive(recorded)) && !findPtyHost(data)) await removeOtherRuntimes(data, runtime.id);
      await ensureDaemon({
        data, port, startWaitMs, env: await this.options.environment(runtime.node),
        spawnDaemon: (folder, wanted, env) => {
          const args = [runtime.main, '--data', folder, ...(wanted === undefined ? [] : ['--port', String(wanted)])];
          spawn(runtime.node, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: homedir(), env }).on('error', () => undefined).unref();
        }
      });
    }
    const found = await this.find();
    if (!found) throw new Error('The daemon ended right after its start.');
    return found;
  }

  /** The address that signs the window in, good once and for a minute. It is a secret: it goes to the window and nowhere else. */
  async address({ port, pid }: Connection): Promise<string> {
    const found = readInfo(this.options.data);
    if (found?.info.port !== port || found.info.pid !== pid) throw new Error('The daemon was stopped meanwhile.');
    const { code } = await provenRequest(port, found.key, 'code');
    if (typeof code !== 'string') throw new Error('The daemon gave no code.');
    return `http://127.0.0.1:${port}/#code=${code}`;
  }

  /** A look at the file and the process, without a request: it is made every few seconds. */
  runs({ pid }: Connection): boolean {
    return readInfo(this.options.data)?.info.pid === pid && processAlive(pid);
  }

  /** An older one that the app can put its own in place of. The page comes from the daemon, so a newer one just shows its newer page. */
  replaceable({ version }: Connection): boolean {
    return olderThan(version, this.version) && !unitFor(this.services, this.options.data);
  }

  /** Stops it with the command of the runtime, and waits until its process ended; with `terminals` also the terminal host and every terminal. */
  async stop(terminals: boolean): Promise<void> {
    const { data, source } = this.options;
    const pid = readInfo(data)?.info.pid, runtime = await installRuntime(source, data);
    await new Promise<void>((resolve, reject) => {
      const args = [runtime.cli, 'stop', ...(terminals ? ['--terminals'] : []), '--data', data];
      execFile(runtime.node, args, { windowsHide: true, cwd: homedir(), timeout: 60_000 }, (error, _stdout, stderr) => error ? reject(new Error(stderr.trim() || error.message)) : resolve());
    });
    for (const end = Date.now() + 15_000; pid && processAlive(pid);) {
      if (Date.now() > end) throw new Error(`The daemon (process ${pid}) did not stop in time.`);
      await new Promise(done => setTimeout(done, 50));
    }
  }
}
