// The MCP transport (src/mcp-transport.ts): one loopback port, a token that says who calls before anything is read, and the tools it is given.
const assert = require('node:assert/strict');
const { connect } = require('node:net');
const { test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { newMcpToken, startMcp, validMcpToken } = require('../dist/mcp-transport.js');

const echo = {
  name: 'echo', description: 'Gives the text back.',
  inputSchema: {
    type: 'object', required: ['text'], additionalProperties: false,
    properties: { text: { type: 'string', minLength: 1, maxLength: 10 }, loud: { type: 'boolean' }, tone: { type: 'string', enum: ['high', 'low'] } }
  },
  run: ({ text }, caller) => { if (text === 'fail') throw new Error('No echo.'); return { text, caller: caller.name }; }
};
const own = {
  name: 'own', description: 'Only for ann.', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  refused: caller => (caller.name === 'ann' ? undefined : 'own is only for ann.'), run: () => 'yes'
};

/** A server for the callers `ann` and `ben`, each with a token. */
async function serve(t, tools = [echo, own], more = {}) {
  const callers = new Map(['ann', 'ben'].map(name => [newMcpToken(), { name }]));
  const connection = await startMcp('0.0.0', tools, { callerOf: token => callers.get(token), failed: error => `Failed: ${error.message}`, ...more });
  t.after(() => connection.dispose());
  const headers = Object.fromEntries([...callers].map(([token, { name }]) => [name, { Authorization: `Bearer ${token}` }]));
  return { connection, callers, headers };
}

async function client(t, url, headers) {
  const made = new Client({ name: 'test', version: '1.0.0' });
  t.after(() => made.close());
  await made.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return Object.assign(made, { call: async (name, args) => { const { isError = false, content } = await made.callTool({ name, arguments: args }); return [isError, content[0].text]; } });
}

/** Sends the head of a request and gives back the socket with what came on it. */
function raw(port, head) {
  const socket = connect(port, '127.0.0.1');
  const state = { socket, text: '', closed: new Promise(resolve => socket.once('close', resolve)) };
  state.until = pattern => new Promise((resolve, reject) => {
    const look = () => { if (pattern.test(state.text)) resolve(state.text); };
    socket.on('data', look);
    socket.once('close', () => reject(new Error(`closed before ${pattern}: ${state.text}`)));
    look();
  });
  socket.on('error', () => undefined);
  socket.on('data', chunk => { state.text += chunk; });
  socket.write(`${head.join('\r\n')}\r\n\r\n`);
  return state;
}

test('a request needs a token, no Origin, the right Host, the path /mcp and a body of at most 1 MB', { timeout: 10_000 }, async t => {
  const { connection, headers } = await serve(t);
  assert.match(connection.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.equal(connection.port, Number(new URL(connection.url).port));
  const post = async (headers, body, url = connection.url) => (await fetch(url, { method: 'POST', headers, body })).status;
  assert.equal(await post({}), 401);
  assert.equal(await post({ Authorization: `Bearer ${newMcpToken()}` }), 401);
  assert.equal(await post({ Authorization: headers.ann.Authorization.slice(0, -1) }), 401);
  assert.equal(await post({ Authorization: headers.ann.Authorization.replace('Bearer', 'Basic') }), 401);
  assert.equal(await post({ ...headers.ann, Origin: 'https://example.com' }), 403);
  assert.equal(await post(headers.ann, undefined, connection.url.replace('127.0.0.1', 'localhost')), 403, 'another name for the computer');
  assert.equal(await post(headers.ann, undefined, connection.url.replace('/mcp', '/')), 404);
  assert.equal((await fetch(connection.url, { headers: headers.ann })).status, 405);
  assert.equal(await post({ ...headers.ann, 'Content-Type': 'text/plain' }, '{}'), 415);
  assert.equal(await post({ ...headers.ann, 'Content-Type': 'application/json' }, '{'), 400);
  assert.equal(await post({ ...headers.ann, 'Content-Type': 'application/json' }, 'a'.repeat(1024 * 1024 + 1)), 413);
});

test('a wrong token is refused before the body came, and one that ended while the body came after it', { timeout: 10_000 }, async t => {
  const { connection, callers, headers } = await serve(t);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const head = authorization => ['POST /mcp HTTP/1.1', `Host: 127.0.0.1:${connection.port}`, `Authorization: ${authorization}`, 'Content-Type: application/json',
    'Accept: application/json, text/event-stream', `Content-Length: ${body.length}`];
  const wrong = raw(connection.port, head(`Bearer ${newMcpToken()}`));
  await wrong.until(/^HTTP\/1\.1 401 /);
  wrong.socket.destroy();
  const ended = raw(connection.port, [...head(headers.ann.Authorization), 'Expect: 100-continue']);
  await ended.until(/^HTTP\/1\.1 100 /);
  callers.clear();
  ended.socket.write(body);
  await ended.until(/HTTP\/1\.1 401 /);
  ended.socket.destroy();
});

test('the tools get the caller, and a caller sees and calls only the tools that are not refused to it', { timeout: 10_000 }, async t => {
  const { connection, headers } = await serve(t);
  const ann = await client(t, connection.url, headers.ann), ben = await client(t, connection.url, headers.ben);
  assert.equal(ann.getServerVersion().name, 'xdev-agents');
  assert.deepEqual((await ann.listTools()).tools.map(tool => tool.name), ['echo', 'own']);
  const listed = (await ben.listTools()).tools;
  assert.deepEqual(listed, [{ name: echo.name, description: echo.description, inputSchema: echo.inputSchema }]);
  assert.deepEqual(await ann.call('echo', { text: 'hi' }), [false, '{"text":"hi","caller":"ann"}']);
  assert.deepEqual(await ben.call('echo', { text: 'hi' }), [false, '{"text":"hi","caller":"ben"}']);
  assert.deepEqual(await ann.call('own', {}), [false, '"yes"']);
  assert.deepEqual(await ben.call('own', {}), [true, 'own is only for ann.']);
});

test('an error, an unknown tool and wrong arguments are answers', { timeout: 10_000 }, async t => {
  const { connection, headers } = await serve(t);
  const { call } = await client(t, connection.url, headers.ann);
  assert.deepEqual(await call('echo', { text: 'fail' }), [true, 'Failed: No echo.']);
  assert.deepEqual(await call('none', {}), [true, 'Unknown xDev Agents tool.']);
  const [refused, text] = await call('echo', { text: 'hi', txet: 'typo' });
  assert.equal(refused, true);
  assert.match(text, /echo does not take the argument "txet"\. Valid arguments: text/);
  assert.deepEqual(await call('echo', {}), [true, 'echo: text is required.']);
  assert.deepEqual(await call('echo', { text: ' \n' }), [true, 'echo: text must not be empty.']);
  assert.deepEqual(await call('echo', { text: 'a'.repeat(11) }), [true, 'echo: text must have at most 10 characters; it has 11.']);
  assert.deepEqual(await call('echo', { text: 1, loud: 'yes', tone: 'mid' }), [true, 'echo: text must be text. loud must be true or false. tone must be one of: high, low.']);
});

test('it takes a saved port, reports a port in use, and ends its connections when it is disposed', { timeout: 10_000 }, async t => {
  assert.equal(validMcpToken(newMcpToken()), true);
  assert.equal(validMcpToken('short'), false);
  const { connection } = await serve(t);
  const options = { callerOf: () => undefined, failed: () => '', port: connection.port };
  await assert.rejects(startMcp('0.0.0', [], options), { code: 'EADDRINUSE' });
  await assert.rejects(startMcp('0.0.0', [], { ...options, port: 70_000 }), /port/);
  const open = raw(connection.port, ['POST /mcp HTTP/1.1', `Host: 127.0.0.1:${connection.port}`]);
  await open.until(/ 401 /);
  await connection.dispose();
  await open.closed;
  const again = await startMcp('0.0.0', [], options);
  t.after(() => again.dispose());
  assert.equal(again.url, connection.url);
});
