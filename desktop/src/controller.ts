/** What the window shows: the page of the daemon, or a page of the app that says why not and what can be done. */
import { redact } from '../../src/daemon/auth';
import type { Connection, Daemon } from './daemon';
import type { Action } from './guard';
import { failedPage, olderPage, stoppedPage, waitingPage, type LocalPage } from './pages';

export interface View {
  page(page: LocalPage): Promise<void> | void;
  /** Loads the daemon's page. The address holds a one-time code, so an error must not repeat it. */
  open(address: string): Promise<void>;
}

export class Controller {
  private connection: Connection | undefined;
  private busy: Promise<void> | undefined;
  /** The page of the app that is shown and waits for an answer. */
  private shown: LocalPage | undefined;
  /** The older daemon that the person goes on with. */
  private kept: number | undefined;
  private missing = 0;

  constructor(private readonly daemon: Pick<Daemon, 'version' | 'find' | 'start' | 'stop' | 'address' | 'runs' | 'replaceable'>, private readonly view: View) {}

  /** The only place the window may go to by itself. */
  get origin(): string | undefined {
    return this.connection && `http://127.0.0.1:${this.connection.port}`;
  }

  /** Finds the daemon or starts it, and signs in. */
  connect(title = 'Opening the page'): Promise<void> {
    return this.run(title, async () => {
      const found = await this.daemon.find();
      if (found && found.pid !== this.kept && this.daemon.replaceable(found)) return this.show(olderPage(found.version, this.daemon.version));
      await this.open(found ?? await this.start());
    });
  }

  /** The person pressed a button of a local page; one that is not shown now is ignored. */
  async act(action: Action): Promise<void> {
    if (!this.shown?.actions.some(each => each.action === action)) return;
    if (action === 'replace') {
      return this.run('Starting the daemon again', async () => {
        await this.daemon.stop(false);
        await this.open(await this.start());
      });
    }
    if (action === 'keep') this.kept = (await this.daemon.find().catch(() => undefined))?.pid;
    return this.connect();
  }

  stop(terminals: boolean): Promise<void> {
    return this.run('Stopping the daemon', async () => {
      await this.daemon.stop(terminals);
      await this.show(stoppedPage());
    });
  }

  /** The process of the daemon's page ended by itself. It is not opened again unasked: it could end again, and again. */
  ended(reason: string): Promise<void> {
    return this.run('The page ended', async () => { throw new Error(`The page ended unexpectedly (${reason}).`); });
  }

  /** Called every few seconds: a daemon that was stopped, updated or started again elsewhere. */
  async look(): Promise<void> {
    const { connection } = this;
    if (this.busy || (connection && this.daemon.runs(connection))) {
      this.missing = 0;
      return;
    }
    // A question to the person, or a failure, stays until they answer it.
    if (!connection && !this.shown?.actions.some(each => each.action === 'start')) return;
    const found = await this.daemon.find().catch(() => undefined);
    if (this.busy || this.connection !== connection) return;
    if (found && connection && found.port === connection.port && found.version === connection.version) {
      // The page signs in to it again by itself: the sessions outlive the daemon.
      this.connection = found;
      this.missing = 0;
    } else if (found) await this.connect(connection && found.version !== connection.version ? `The daemon was updated to ${found.version}` : undefined);
    else if (connection && ++this.missing >= 2) {
      this.connection = undefined;
      await this.show(stoppedPage());
    }
  }

  private async start(): Promise<Connection> {
    await this.view.page(waitingPage('Starting the daemon'));
    return this.daemon.start();
  }

  private async open(connection: Connection): Promise<void> {
    // Before the page loads: the guard asks for the origin while it does.
    this.connection = connection;
    await this.view.open(await this.daemon.address(connection));
  }

  private async show(page: LocalPage): Promise<void> {
    this.shown = page;
    await this.view.page(page);
  }

  /** One thing at a time. The page of the app comes first each time: the address of a new sign-in differs from the old one only after its #, and going from one to the other would load nothing. */
  private run(title: string, work: () => Promise<void>): Promise<void> {
    return this.busy ??= (async () => {
      this.connection = undefined;
      this.shown = undefined;
      this.missing = 0;
      await this.view.page(waitingPage(title));
      await work();
    })().catch(error => {
      this.connection = undefined;
      return this.show(failedPage(redact(error instanceof Error ? error.message : String(error))));
    }).finally(() => { this.busy = undefined; });
  }
}
