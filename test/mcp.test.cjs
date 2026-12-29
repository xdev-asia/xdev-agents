// The MCP transport (src/mcp-transport.ts): one loopback port, a token before anything is read, and the tools it is given.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { newMcpToken, startMcp, validMcpToken } = require('../dist/mcp-transport.js');

const echo = {
  name: 'echo', description: 'Gives the text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  run: ({ text }) => { if (text === 'fail') throw new Error('No echo.'); return { text }; }
};

test('a request needs the token, no Origin, the right Host, the path /mcp and a body of at most 1 MB', { timeout: 10_000 }, async t => {
  const connection = await startMcp('0.0.0', [echo]);
  t.after(() => connection.dispose());
  assert.match(connection.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const post = async (headers, body, url = connection.url) => (await fetch(url, { method: 'POST', headers, body })).status;
  assert.equal(await post({}), 401);
  assert.equal(await post({ Authorization: `Bearer ${newMcpToken()}` }), 401);
  assert.equal(await post({ ...connection.headers, Origin: 'https://example.com' }), 403);
  assert.equal(await post(connection.headers, undefined, connection.url.replace('127.0.0.1', 'localhost')), 403, 'another name for the computer');
  assert.equal(await post(connection.headers, undefined, connection.url.replace('/mcp', '/')), 404);
  assert.equal((await fetch(connection.url, { headers: connection.headers })).status, 405);
  assert.equal(await post({ ...connection.headers, 'Content-Type': 'application/json' }, 'a'.repeat(1024 * 1024 + 1)), 413);
});

test('a client lists the tools and calls them; an error, an unknown tool and an unknown argument are answers', { timeout: 10_000 }, async t => {
  const connection = await startMcp('0.0.0', [echo]);
  t.after(() => connection.dispose());
  const client = new Client({ name: 'test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(connection.url), { requestInit: { headers: connection.headers } }));
  assert.equal(client.getServerVersion().name, 'xdev-agents');
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['echo']);
  const call = async (name, args) => { const { isError = false, content } = await client.callTool({ name, arguments: args }); return [isError, content[0].text]; };
  assert.deepEqual(await call('echo', { text: 'hi' }), [false, '{"text":"hi"}']);
  assert.deepEqual(await call('echo', { text: 'fail' }), [true, 'No echo.']);
  assert.deepEqual(await call('none', {}), [true, 'Unknown xDev Agents tool.']);
  const [refused, text] = await call('echo', { text: 'hi', txet: 'typo' });
  assert.equal(refused, true);
  assert.match(text, /echo does not take the argument "txet"\. Valid arguments: text/);
});

test('it keeps a saved token and port, and reports a port in use', { timeout: 10_000 }, async t => {
  const token = newMcpToken();
  assert.equal(validMcpToken(token), true);
  const first = await startMcp('0.0.0', [], { token });
  t.after(() => first.dispose());
  assert.equal(first.headers.Authorization, `Bearer ${token}`);
  await assert.rejects(startMcp('0.0.0', [], { port: Number(new URL(first.url).port), token }), { code: 'EADDRINUSE' });
  await assert.rejects(startMcp('0.0.0', [], { token: 'short' }), /not valid/);
});
