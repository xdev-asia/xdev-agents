import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { appName, commandName } from './names';

const host = '127.0.0.1';
// The token is checked before the body is read.
const maxRequestBytes = 1024 * 1024;

/** The kinds of arguments `wrongArguments` checks; a tool cannot ask for another kind. */
export type McpArgument = { description?: string } & (
  /** `minLength` of 1 or more also refuses text of spaces only. */
  { type: 'string'; minLength?: number; maxLength?: number; enum?: readonly string[] } | { type: 'boolean' });

export interface McpTool<Caller> extends Omit<Tool, 'inputSchema'> {
  inputSchema: { type: 'object'; properties: Record<string, McpArgument>; required?: string[]; additionalProperties: false };
  /** Why this caller may not use the tool: it is then not in the caller's list, and a call is answered with the reason. */
  refused?(caller: Caller): string | undefined;
  run(args: Record<string, unknown>, caller: Caller, signal: AbortSignal): unknown | Promise<unknown>;
}

export interface McpConnection {
  url: string;
  port: number;
  /** Stops listening and ends the open connections. */
  dispose(): Promise<void>;
}

async function readRequest(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    response.writeHead(415).end();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxRequestBytes) {
      response.writeHead(413, { Connection: 'close' }).end();
      return;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    response.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON.' }
    }));
  }
}

export interface McpOptions<Caller> {
  /** A fixed loopback port. 0 or absent picks a free port. */
  port?: number;
  /** Who a token (of the shape of `newMcpToken`) was given to; undefined answers 401. It must compare in constant time. */
  callerOf(token: string): Caller | undefined;
  /** What the client reads of an error that a tool threw. */
  failed(error: unknown, tool: string, caller: Caller): string;
}

export function newMcpToken(): string {
  return randomBytes(32).toString('hex');
}

export function validMcpToken(token: unknown): token is string {
  return typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);
}

/** What is wrong with the arguments of a call, in words with which the client can correct it. Undefined when they fit the tool's schema. */
function wrongArguments({ name, inputSchema }: Pick<McpTool<never>, 'name' | 'inputSchema'>, args: Record<string, unknown>): string | undefined {
  const { properties, required = [] } = inputSchema;
  const unknown = Object.keys(args).filter(key => !Object.hasOwn(properties, key));
  if (unknown.length) {
    const valid = Object.keys(properties);
    const names = unknown.slice(0, 5).map(key => `"${key.slice(0, 60)}"`).join(', ');
    return `${name} does not take ${unknown.length > 1 ? 'the arguments' : 'the argument'} ${names}${unknown.length > 5 ? ' and more' : ''}. ${valid.length ? `Valid arguments: ${valid.join(', ')}.` : 'It takes no arguments.'}`;
  }
  const problems = Object.entries(properties).flatMap(([key, argument]) => {
    const value = args[key];
    if (value === undefined) return required.includes(key) ? [`${key} is required.`] : [];
    if (argument.type === 'boolean') return typeof value === 'boolean' ? [] : [`${key} must be true or false.`];
    if (typeof value !== 'string') return [`${key} must be text.`];
    if (argument.enum && !argument.enum.includes(value)) return [`${key} must be one of: ${argument.enum.join(', ')}.`];
    if (argument.minLength && value.trim().length < argument.minLength) return [`${key} must not be empty.`];
    if (argument.maxLength !== undefined && value.length > argument.maxLength) return [`${key} must have at most ${argument.maxLength} characters; it has ${value.length}.`];
    return [];
  });
  return problems.length ? `${name}: ${problems.join(' ')}` : undefined;
}

const answer = (text: string, isError = false) => ({ ...(isError ? { isError } : {}), content: [{ type: 'text' as const, text }] });

/** Serves the tools on 127.0.0.1. Who calls is known by the token of the request alone, so there are no sessions. */
export async function startMcp<Caller>(version: string, tools: readonly McpTool<Caller>[], options: McpOptions<Caller>): Promise<McpConnection> {
  const wanted = options.port ?? 0;
  if (!Number.isSafeInteger(wanted) || wanted < 0 || wanted > 65535) throw new Error('Use an MCP port from 0 to 65535.');
  const lifecycle = new AbortController();
  let authority: string;

  const listener = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500).end();
      else response.destroy();
    });
  });

  function callerOf(request: IncomingMessage): Caller | undefined {
    const token = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
    return validMcpToken(token) ? options.callerOf(token) : undefined;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    if (request.headers.host !== authority || request.headers.origin !== undefined) {
      response.writeHead(403).end();
      return;
    }
    if (request.url !== '/mcp') {
      response.writeHead(404).end();
      return;
    }
    const unauthorized = () => { response.writeHead(401, { 'WWW-Authenticate': `Bearer realm="${appName}"` }).end(); };
    if (callerOf(request) === undefined) return unauthorized();
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    const body = await readRequest(request, response);
    if (response.headersSent || response.destroyed || lifecycle.signal.aborted) return;
    // Again, because a body can take seconds: the token may have ended, or the caller may have other rights now.
    const caller = callerOf(request);
    if (caller === undefined) return unauthorized();
    const disconnected = new AbortController();
    response.once('close', () => disconnected.abort());
    const server = new Server({ name: commandName, version }, { capabilities: { tools: {} } });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: tools.filter(tool => !tool.refused?.(caller)).map(({ run: _run, refused: _refused, ...definition }) => definition)
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
      const tool = tools.find(candidate => candidate.name === params.name);
      if (!tool) return answer(`Unknown ${appName} tool.`, true);
      const args = params.arguments ?? {};
      const reason = tool.refused?.(caller) ?? wrongArguments(tool, args);
      if (reason) return answer(reason, true);
      const requestSignal = AbortSignal.any([lifecycle.signal, disconnected.signal, signal]);
      if (requestSignal.aborted) return answer('The call was cancelled.', true);
      try {
        return answer(JSON.stringify(await tool.run(args, caller, requestSignal)));
      } catch (error) {
        return answer(options.failed(error, tool.name, caller), true);
      }
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    } finally {
      await server.close();
    }
  }

  const port = await new Promise<number>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(wanted, host, () => {
      const { port } = listener.address() as AddressInfo;
      authority = `${host}:${port}`;
      listener.off('error', reject);
      resolve(port);
    });
  });
  return {
    url: `http://${authority!}/mcp`,
    port,
    dispose() {
      lifecycle.abort();
      const closed = new Promise<void>(resolve => { listener.close(() => resolve()); });
      listener.closeAllConnections();
      return closed;
    }
  };
}
