import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { appName, commandName } from '../names';
import { AccountsError, type DaemonAccounts } from './accounts';
import { AgentsError, type AgentsApi, type ChangesApi, type MessageSender, type TasksApi } from './agent-types';
import type { DaemonAgents } from './agents';
import { Challenges, FailureLimit, isToken, OneTimeCodes, proof, redact, sameProof, type Sessions } from './auth';
import { listFolders } from './folders';
import { ProjectsError, type DaemonProjects } from './projects';
import { SettingsError, type DaemonSettings } from './settings';
import type { SharedMemory } from './shared-memory';
import { TerminalsError, type DaemonTerminals } from './terminals';
import { shellHtml, webAssets } from './web-shell';
import { attachSocketServer, type SocketServer } from './ws';

/** The daemon's HTTP server for the page, and the local endpoints of the command. */

export const bodyLimit = 2 * 1024 * 1024;

/**
 * Who may call a route:
 * - `static`: anyone on the canonical origin; static files, no data.
 * - `bootstrap`: the page before it holds a secret; the request must carry the page's Origin.
 * - `local`: the `xdev-agents` command; refused when the request has any Origin header, guarded by the mutual HMAC.
 * - `session`: needs the session secret. Every path not listed with another access is this.
 */
export type Access = 'static' | 'bootstrap' | 'local' | 'session';

export interface DaemonContext {
  port: number;
  key: Buffer;
  version: string;
  sessions: Sessions;
  /** The built page (`app.js`, `app.css`); `dist/web` by default. */
  webFolder?: string;
  log(line: string): void;
  /** Port of the pty host when one runs, for the status; `terminals.port` when the daemon holds terminals. */
  ptyPort?: number;
  /** The terminals of the pty host (terminals.ts); without it the terminals API answers 503. */
  terminals?: DaemonTerminals;
  /** The accounts API (accounts.ts); without it the accounts routes answer 503. */
  accounts?: DaemonAccounts;
  /** The projects and their trust (projects.ts); without it the projects and settings routes answer 503. */
  projects?: DaemonProjects;
  /** The daemon's settings (settings.ts); without it the settings routes answer 503. */
  settings?: DaemonSettings;
  /** The agents and their tasks; without them their routes answer 503. */
  agents?: AgentsApi & Partial<Pick<DaemonAgents, 'whileAccountGoes' | 'accountChanged'>>;
  tasks?: TasksApi;
  /** What the agents changed in their worktrees, and the merge. */
  changes?: ChangesApi;
  sender?: Pick<MessageSender, 'sendNow'>;
  /** What the agents of a project share. */
  memory?: SharedMemory;
  /** Called by `/local/stop`. */
  stop(): void;
  now?: () => number;
  /** How often sessions past their idle time or age are ended, with their sockets and streams (default a minute). */
  sessionSweepMs?: number;
}

interface Route {
  method: 'GET' | 'POST';
  /** A fixed path, or a pattern for a family of paths. */
  path: string | RegExp;
  access: Access;
  handle(request: IncomingMessage, response: ServerResponse, match: RegExpExecArray | null): Promise<void> | void;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function send(response: ServerResponse, status: number, body: string | Buffer, type: string, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), ...headers });
  response.end(body);
}

function json(response: ServerResponse, status: number, value: unknown): void {
  send(response, status, JSON.stringify(value), 'application/json; charset=utf-8');
}

function readJson(request: IncomingMessage, limit = bodyLimit): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0, over = Number(request.headers['content-length'] ?? 0) > limit;
    // An oversized body is read and dropped, so the 413 reaches the client before the connection closes.
    if (over) { request.resume(); return reject(new HttpError(413, 'The request body is too large.')); }
    request.on('data', (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > limit) { over = true; chunks.length = 0; reject(new HttpError(413, 'The request body is too large.')); return; }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (over) return;
      if (!size) return resolve({});
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(value && typeof value === 'object' && !Array.isArray(value) ? value : {});
      } catch { reject(new HttpError(400, 'The request body is not JSON.')); }
    });
    request.on('error', reject);
  });
}

/**
 * The CSP of the page: no inline script and no frames. `connect-src` allows WebSockets to this computer on every port: the daemon's `/ws`, and
 * the terminal streams of the pty host (`ws://127.0.0.1:<port>/term/<id>`), which may start after the page was loaded, or again on another
 * port. A terminal host takes nobody without a ticket. `style-src` also
 * allows inline styles: xterm.js writes `<style>` elements of its own (the scrollbar, the cell size, the theme colours), which
 * `style-src 'self'` blocks. Only styles are widened; `script-src` stays `'self'`, so injected markup still runs no script.
 */
export function shellCsp(): string {
  return `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:*; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

/** The bearer secret of a request, if any. */
function bearer(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer ([A-Za-z0-9_-]{1,100})$/.exec(header) : null;
  return match?.[1];
}

export interface DaemonServer {
  server: Server;
  sockets: SocketServer;
  routes: ReadonlyArray<{ method: string; path: string | RegExp; access: Access }>;
  listen(port: number): Promise<number>;
  close(): Promise<void>;
}

export function createDaemonServer(context: DaemonContext): DaemonServer {
  const now = context.now ?? Date.now;
  const challenges = new Challenges({ now });
  const codes = new OneTimeCodes({ now });
  const trades = new FailureLimit({ now });
  const origin = () => `http://127.0.0.1:${context.port}`;
  const sockets = attachSocketServer(context);
  const ptyPort = () => context.terminals?.port ?? context.ptyPort;

  // A session that passes 12 idle hours or 7 days ends as a sign-out does: its /ws sockets close and its terminal streams end.
  const sweep = setInterval(() => {
    for (const id of context.sessions.expire()) {
      context.log('session: a session expired');
      sockets.closeSession(id);
      void context.terminals?.closeSession(id);
    }
  }, context.sessionSweepMs ?? 60_000);
  sweep.unref();

  /** Runs a terminals action, turning its refusals into HTTP errors. */
  async function terminals<T>(action: (terminals: DaemonTerminals) => Promise<T>): Promise<T> {
    if (!context.terminals) throw new HttpError(503, 'This daemon runs without terminals.');
    try {
      return await action(context.terminals);
    } catch (error) {
      throw error instanceof TerminalsError ? new HttpError(error.status, error.message) : error;
    }
  }

  /** Runs an accounts action, turning its refusals (and those of the terminals it uses) into HTTP errors. */
  async function accounts<T>(action: (accounts: DaemonAccounts) => Promise<T>): Promise<T> {
    if (!context.accounts) throw new HttpError(503, 'This daemon runs without accounts.');
    try {
      return await action(context.accounts);
    } catch (error) {
      if (error instanceof AccountsError || error instanceof TerminalsError) throw new HttpError(error.status, error.message);
      throw error;
    }
  }

  /** Runs a projects action, turning its refusals into HTTP errors. */
  async function projects<T>(action: (projects: DaemonProjects) => Promise<T> | T): Promise<T> {
    if (!context.projects) throw new HttpError(503, 'This daemon runs without projects.');
    try {
      return await action(context.projects);
    } catch (error) {
      if (error instanceof ProjectsError) throw new HttpError(error.status, error.message);
      throw error;
    }
  }

  /** Runs an action of the agents or of their tasks, turning its refusals (and those of the parts it uses) into HTTP errors. */
  async function part<T, R>(what: string, api: T | undefined, action: (api: T) => Promise<R> | R): Promise<R> {
    if (!api) throw new HttpError(503, `This daemon runs without ${what}.`);
    try {
      return await action(api);
    } catch (error) {
      if ([AgentsError, AccountsError, ProjectsError, TerminalsError].some(refusal => error instanceof refusal)) throw new HttpError((error as AgentsError).status, (error as Error).message);
      throw error;
    }
  }

  const agentsRoute = (name: 'add' | 'start' | 'stop' | 'change' | 'remove'): Route => ({
    method: 'POST', path: `/api/agents/${name}`, access: 'session',
    async handle(q, r) { const body = await readJson(q, 16 * 1024); json(r, 200, await part<AgentsApi, unknown>('agents', context.agents, a => a[name](body))); },
  });
  // A text of 8,000 characters can take six bytes for each in JSON.
  const tasksRoute = (name: 'add' | 'assign' | 'reply' | 'close'): Route => ({
    method: 'POST', path: `/api/tasks/${name}`, access: 'session',
    async handle(q, r) { const body = await readJson(q, 64 * 1024); json(r, 200, await part('agents', context.tasks, t => t[name](body, { kind: 'person' }))); },
  });

  /** Runs a settings action, turning its refusals into HTTP errors. */
  function settings<T>(action: (settings: DaemonSettings) => T): T {
    if (!context.settings) throw new HttpError(503, 'This daemon runs without settings.');
    try {
      return action(context.settings);
    } catch (error) {
      if (error instanceof SettingsError) throw new HttpError(error.status, error.message);
      throw error;
    }
  }

  async function localProof(request: IncomingMessage): Promise<void> {
    const body = await readJson(request, 4096);
    const client = challenges.take(body.challenge);
    if (!client || !sameProof(body.proof, proof(context.key, 'client', context.port, body.challenge as string, client))) {
      throw new HttpError(403, 'The proof does not match.');
    }
  }

  const routes: Route[] = [
    { method: 'GET', path: '/', access: 'static', handle: (_q, r) => send(r, 200, shellHtml, 'text/html; charset=utf-8', { 'Content-Security-Policy': shellCsp() }) },
    {
      // The built page: the bundle and its stylesheet, from a fixed list; nothing else of the folder is served.
      method: 'GET', path: /^\/web\/(app\.js|app\.css)$/, access: 'static',
      async handle(_q, r, match) {
        const name = match![1];
        if (!(webAssets as readonly string[]).includes(name)) throw new HttpError(404, 'Not found.');
        let body: Buffer;
        try { body = await readFile(join(context.webFolder ?? join(__dirname, '..', 'web'), name)); } catch { throw new HttpError(404, 'Not found.'); }
        send(r, 200, body, name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8');
      },
    },
    {
      method: 'POST', path: '/api/session', access: 'bootstrap',
      async handle(q, r) {
        if (trades.blocked()) throw new HttpError(429, `Too many failed codes. Wait a minute and run ${commandName} open again.`);
        const body = await readJson(q, 4096);
        if (!codes.take(body.code)) {
          trades.fail();
          throw new HttpError(401, `The code is not valid. Run ${commandName} open again.`);
        }
        const { id, secret } = context.sessions.create();
        context.log('session: a code was traded for a session');
        json(r, 200, { id, secret });
      },
    },
    {
      method: 'POST', path: '/api/session/verify', access: 'bootstrap',
      async handle(q, r) {
        const body = await readJson(q, 4096);
        const answer = context.sessions.prove(body.id, body.challenge, context.port);
        if (!answer) throw new HttpError(401, 'Unknown session.');
        json(r, 200, { proof: answer });
      },
    },
    {
      method: 'POST', path: '/local/hello', access: 'local',
      async handle(q, r) {
        const body = await readJson(q, 4096);
        if (!isToken(body.challenge)) throw new HttpError(400, 'The challenge must be 32 bytes in base64url.');
        const challenge = challenges.issue(body.challenge);
        json(r, 200, { challenge, proof: proof(context.key, 'daemon', context.port, body.challenge, challenge) });
      },
    },
    {
      method: 'POST', path: '/local/code', access: 'local',
      async handle(q, r) { await localProof(q); json(r, 200, { code: codes.issue() }); },
    },
    {
      method: 'POST', path: '/local/status', access: 'local',
      async handle(q, r) {
        await localProof(q);
        json(r, 200, { version: context.version, pid: process.pid, port: context.port, sessions: context.sessions.count, uptimeSeconds: Math.round(process.uptime()),
          // For `xdev-agents status`: where the terminals listen, where they should from the next start on, and why they do not run.
          ptyPort: ptyPort() ?? null, terminalPort: context.settings?.terminalPort() ?? null, terminalsProblem: context.terminals?.problem ?? null,
          terminalPortProblem: context.settings?.terminalPortProblem() ?? null });
      },
    },
    {
      method: 'POST', path: '/local/stop', access: 'local',
      async handle(q, r) { await localProof(q); json(r, 200, { stopping: true }); setImmediate(() => context.stop()); },
    },
    { method: 'GET', path: '/api/health', access: 'session', handle: (_q, r) => json(r, 200, { ok: true }) },
    { method: 'GET', path: '/api/status', access: 'session', handle: (_q, r) => json(r, 200, { version: context.version, port: context.port, ptyPort: ptyPort() ?? null }) },
    {
      method: 'POST', path: '/api/session/end', access: 'session',
      handle(q, r) {
        const s = context.sessions.check(bearer(q));
        if (s) { context.sessions.end(s.id); sockets.closeSession(s.id); void context.terminals?.closeSession(s.id); }
        json(r, 200, { ended: true });
      },
    },
    {
      method: 'POST', path: '/api/session/end-all', access: 'session',
      handle(_q, r) {
        const ids = context.sessions.ids;
        context.sessions.endAll();
        sockets.closeAll();
        for (const id of ids) void context.terminals?.closeSession(id);
        json(r, 200, { ended: true });
      },
    },
    // Terminals: the daemon opens and closes them in the pty host and gives tickets; their output goes from the pty host's port to the tab.
    { method: 'GET', path: '/api/terminals', access: 'session', handle: async (_q, r) => json(r, 200, await terminals(t => t.list())) },
    {
      method: 'POST', path: '/api/terminals/open', access: 'session',
      async handle(q, r) { const body = await readJson(q); json(r, 200, await terminals(t => t.open(body))); },
    },
    {
      method: 'POST', path: '/api/terminals/ticket', access: 'session',
      async handle(q, r) {
        const body = await readJson(q, 4096);
        const session = context.sessions.check(bearer(q));
        if (!session) throw new HttpError(401, `Sign in with ${commandName} open.`);
        json(r, 200, await terminals(t => t.ticket(body.terminal, body.tab, session.id)));
      },
    },
    {
      method: 'POST', path: '/api/terminals/close', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await terminals(t => t.close(body.terminal))); },
    },
    {
      method: 'POST', path: '/api/terminals/resize', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); await terminals(t => t.resize(body.terminal, body.cols, body.rows)); json(r, 200, {}); },
    },
    // Accounts and quota: the accounts of the data folder, a Claude account's quota, and the CLI of an account in a terminal.
    { method: 'GET', path: '/api/accounts', access: 'session', handle: async (_q, r) => json(r, 200, await accounts(a => a.list())) },
    {
      method: 'POST', path: '/api/accounts/add', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await accounts(a => a.add(body))); },
    },
    {
      method: 'POST', path: '/api/accounts/link', access: 'session',
      // A path of 4,096 characters fits, in whatever way JSON writes it.
      async handle(q, r) { const body = await readJson(q, 32 * 1024); json(r, 200, await accounts(a => a.link(body))); },
    },
    {
      method: 'POST', path: '/api/accounts/rename', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await accounts(a => a.rename(body))); context.agents?.accountChanged?.(String(body.account)); },
    },
    {
      method: 'POST', path: '/api/accounts/remove', access: 'session',
      async handle(q, r) {
        const body = await readJson(q, 4096), remove = () => accounts(a => a.remove(body));
        // No agent of the account may start while it goes.
        json(r, 200, await (context.agents?.whileAccountGoes?.(body.account, remove) ?? remove()));
      },
    },
    {
      method: 'POST', path: '/api/accounts/open', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await accounts(a => a.open(body))); },
    },
    { method: 'POST', path: '/api/folders', access: 'session', handle: async (q, r) => { const body = await readJson(q, 32 * 1024); json(r, 200, await projects(() => listFolders(body))); } },
    // Projects and trust: the folders of the page, and trust.json.
    { method: 'GET', path: '/api/projects', access: 'session', handle: async (_q, r) => json(r, 200, await projects(p => p.list())) },
    {
      method: 'POST', path: '/api/projects/add', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await projects(p => p.add(body))); },
    },
    {
      method: 'POST', path: '/api/projects/remove', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await projects(p => p.remove(body))); },
    },
    {
      method: 'POST', path: '/api/projects/trust', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await projects(p => p.trust(body))); },
    },
    {
      method: 'POST', path: '/api/projects/commands', access: 'session',
      // Forty commands of 1,000 characters fit, in whatever way JSON writes them.
      async handle(q, r) { const body = await readJson(q, 320 * 1024); json(r, 200, await projects(p => p.setCommands(body))); },
    },
    // Agents and their tasks. A session id, a token or an environment is in none of the answers.
    { method: 'GET', path: '/api/agents', access: 'session', handle: async (_q, r) => json(r, 200, await part('agents', context.agents, a => a.list())) },
    ...(['add', 'start', 'stop', 'change', 'remove'] as const).map(agentsRoute),
    ...([['/api/agents/setup', 'setUp'], ['/api/agents/output', 'output']] as const).map(([path, name]): Route => ({
      method: 'POST', path, access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await part<AgentsApi, unknown>('agents', context.agents, a => a[name](body))); },
    })),
    {
      method: 'POST', path: '/api/agents/send-now', access: 'session',
      async handle(q, r) {
        const { agent: id } = await readJson(q, 4096);
        json(r, 200, await part('agents', context.agents, async agents => {
          if (typeof id !== 'string' || !agents.find(id)) throw new AgentsError(404, 'No such agent.');
          context.sender?.sendNow(id);
          return { agent: (await agents.list()).agents.find(agent => agent.id === id) };
        }));
      },
    },
    ...([
      ['/api/agents/changes', 'changes'], ['/api/agents/changes/file', 'file'], ['/api/agents/merge', 'merge'], ['/api/agents/checks', 'check'], ['/api/agents/checks/stop', 'stopChecks']
    ] as const).map(([path, name]): Route => ({
      method: 'POST', path, access: 'session',
      // Two paths of 4,096 characters fit, in whatever way JSON writes them.
      async handle(q, r) { const body = await readJson(q, 64 * 1024); json(r, 200, await part<ChangesApi, unknown>('worktrees', context.changes, c => c[name](body))); },
    })),
    { method: 'GET', path: '/api/tasks', access: 'session', handle: async (_q, r) => json(r, 200, await part('agents', context.tasks, t => t.list())) },
    ...(['add', 'assign', 'reply', 'close'] as const).map(tasksRoute),
    {
      method: 'GET', path: '/api/knowledge', access: 'session',
      async handle(q, r) {
        const project = new URL(q.url ?? '/', 'http://127.0.0.1').searchParams.get('project');
        json(r, 200, await part<SharedMemory, unknown>('the shared memory', context.memory, m => (project === null ? m.overview() : m.project(project))));
      },
    },
    ...(['settings', 'save', 'judge', 'retire', 'delete', 'history', 'found', 'connect'] as const).map((name): Route => ({
      method: 'POST', path: `/api/memory/${name}`, access: 'session',
      async handle(q, r) { const body = await readJson(q); json(r, 200, await part<SharedMemory, unknown>('the shared memory', context.memory, m => m[name](body))); },
    })),
    { method: 'GET', path: '/api/settings', access: 'session', handle: (_q, r) => json(r, 200, { settings: settings(s => s.list()) }) },
    {
      method: 'POST', path: '/api/settings/set', access: 'session',
      async handle(q, r) { const body = await readJson(q, 64 * 1024); json(r, 200, settings(s => s.apply(body))); },
    },
  ];

  function find(method: string, pathname: string): { route: Route; match: RegExpExecArray | null } | { methodMismatch: Route } | undefined {
    let mismatch: Route | undefined;
    for (const route of routes) {
      const match = typeof route.path === 'string' ? (route.path === pathname ? ([pathname] as unknown as RegExpExecArray) : null) : route.path.exec(pathname);
      if (!match) continue;
      if (route.method === method || (method === 'HEAD' && route.method === 'GET')) return { route, match: typeof route.path === 'string' ? null : match };
      mismatch ??= route;
    }
    return mismatch ? { methodMismatch: mismatch } : undefined;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Frame-Options', 'DENY');
    const method = request.method ?? 'GET';
    let pathname: string;
    try { pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname; } catch { throw new HttpError(400, 'Bad request.'); }

    // Host: only the canonical origin; localhost is sent there with the fragment kept by the browser; any other is 421.
    const host = request.headers.host;
    if (host !== `127.0.0.1:${context.port}`) {
      if (host === `localhost:${context.port}` && (method === 'GET' || method === 'HEAD') && pathname === '/') {
        response.writeHead(307, { Location: `${origin()}/`, 'Content-Length': 0 });
        response.end();
        return;
      }
      throw new HttpError(421, 'This daemon answers only at its own address.');
    }

    const found = find(method, pathname);
    const access: Access = found && 'route' in found ? found.route.access : found && 'methodMismatch' in found ? found.methodMismatch.access : 'session';
    const requestOrigin = request.headers.origin;
    if (access === 'local') {
      if (requestOrigin !== undefined) throw new HttpError(403, 'Local endpoints refuse requests from a page.');
    } else {
      // Origin: null (a sandboxed frame) and every other origin are refused; a request with a body must carry it.
      if (requestOrigin !== undefined && requestOrigin !== origin()) throw new HttpError(403, `Requests are accepted only from the ${appName} page.`);
      if (method !== 'GET' && method !== 'HEAD' && requestOrigin === undefined) throw new HttpError(403, `Requests with a body must come from the ${appName} page.`);
    }
    if (access === 'session' && !context.sessions.check(bearer(request))) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      throw new HttpError(401, `Sign in with ${commandName} open.`);
    }
    if (!found) throw new HttpError(404, 'Not found.');
    if ('methodMismatch' in found) throw new HttpError(405, 'Method not allowed.');
    await found.route.handle(request, response, found.match);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : 'Internal error.';
      if (status >= 500) context.log(`error: ${request.method} ${redact(String(request.url).split('?')[0])}: ${redact(String((error as Error)?.message ?? error))}`);
      if (!response.headersSent) json(response, status, { error: message });
      else response.destroy();
    });
  });
  server.on('upgrade', (request, socket, head) => {
    // An 'upgrade' listener that throws would end the daemon: answer 500 and log instead.
    try {
      sockets.upgrade(request, socket, head);
    } catch (error) {
      context.log(`ws: upgrade failed: ${redact(String((error as Error)?.message ?? error))}`);
      socket.end('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  });
  server.on('clientError', (_error, socket) => socket.destroy());

  return {
    server,
    sockets,
    routes: routes.map(({ method, path, access }) => ({ method, path, access })),
    listen(port: number) {
      return new Promise((resolve, reject) => {
        const onError = (error: Error) => { server.off('listening', onListening); reject(error); };
        const onListening = () => {
          server.off('error', onError);
          const address = server.address();
          context.port = typeof address === 'object' && address ? address.port : port;
          resolve(context.port);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen({ host: '127.0.0.1', port, exclusive: true });
      });
    },
    async close() {
      clearInterval(sweep);
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await sockets.shutdown();
      await closed;
    },
  };
}
