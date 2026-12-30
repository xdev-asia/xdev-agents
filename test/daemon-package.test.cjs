// The npm package: scripts/pack-npm.cjs builds it from dist/. Copied to a folder whose node_modules holds only the pty library, the
// packed daemon starts, answers and opens a terminal.
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { builtinModules } = require('node:module');
const { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } = require('node:fs');
const { request } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { test, describe, before, after } = require('node:test');
const { buildPackage, npmPack } = require('../scripts/pack-npm.cjs');
const { proof, token } = require('../dist/daemon/auth.js');
const { settingSchemas } = require('../dist/daemon/settings.js');

const run = promisify(execFile);
const root = join(__dirname, '..');

let skip = false;
try {
  require('@lydell/node-pty');
} catch (error) {
  skip = `@lydell/node-pty does not load here: ${error.message}`;
}

function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      host: '127.0.0.1', port, path, method,
      headers: { Host: `127.0.0.1:${port}`, ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }), ...headers },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json; try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: response.statusCode, headers: response.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** `xdev-agents open` and the page's trade: a session secret for the daemon on `port`. */
async function signIn(port, key) {
  const client = token();
  const hello = await call(port, '/local/hello', { method: 'POST', body: { challenge: client } });
  const code = await call(port, '/local/code', { method: 'POST', body: { challenge: hello.json.challenge, proof: proof(key, 'client', port, hello.json.challenge, client) } });
  const trade = await call(port, '/api/session', { method: 'POST', headers: { Origin: `http://127.0.0.1:${port}` }, body: { code: code.json.code } });
  assert.equal(trade.status, 200);
  return trade.json.secret;
}

describe('the xdev-agents package', () => {
  let folder, packed;
  before(async () => {
    folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-package-')));
    packed = await buildPackage({ out: join(folder, 'package') });
  });
  after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  test('its package.json names the package, the command, and the one dependency', () => {
    const manifest = JSON.parse(readFileSync(join(packed, 'package.json'), 'utf8'));
    const rootManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.equal(manifest.name, 'xdev-agents');
    assert.equal(manifest.version, rootManifest.version);
    assert.deepEqual(manifest.bin, { 'xdev-agents': 'dist/daemon/cli.js' });
    assert.equal(manifest.engines.node, '>=22');
    assert.equal(manifest.license, 'Apache-2.0');
    assert.ok(manifest.repository.url);
    assert.deepEqual(manifest.dependencies, { '@lydell/node-pty': rootManifest.dependencies['@lydell/node-pty'] }, 'the pty library, at the version the repository tests');
    assert.equal(manifest.dependencies['@lydell/node-pty'], '1.2.0-beta.19');
    assert.ok(!manifest.private && !manifest.scripts, 'it can be published and runs no script at install');
  });

  test('the command starts with a shebang and the bundles require nothing but Node and the pty libraries', () => {
    assert.match(readFileSync(join(packed, 'dist', 'daemon', 'cli.js'), 'utf8'), /^#!\/usr\/bin\/env node\n/);
    const allowed = new Set([...builtinModules, ...builtinModules.map(name => `node:${name}`), '@lydell/node-pty', 'node-pty', 'bufferutil', 'utf-8-validate']);
    for (const file of ['dist/daemon/cli.js', 'dist/daemon/main.js', 'dist/daemon/pty-host-main.js']) {
      // A `require` inside a text is not one the file runs: ajv holds some, for the code it can write out.
      const source = readFileSync(join(packed, file), 'utf8');
      for (const [, name] of source.matchAll(/(?<!['`])\brequire\("([^"]+)"\)/g)) assert.ok(allowed.has(name), `${file} requires ${name}, which the package does not hold`);
    }
  });

  test('npm pack takes the page, the media, the licenses and the notices of what is bundled, and nothing else', () => {
    const files = npmPack(packed, { dryRun: true }).files.map(file => file.path.replace(/\\/g, '/'));
    for (const file of ['package.json', 'README.md', 'LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES.txt', 'dist/daemon/cli.js', 'dist/daemon/main.js', 'dist/daemon/pty-host-main.js',
      'dist/web/app.js', 'dist/web/app.css', 'dist/web/app.js.LICENSE.txt', 'media/claude-quota.cjs', 'media/claude-quota-settings.json', 'media/claude-quota-settings-powershell.json']) {
      assert.ok(files.includes(file), `${file} is in the package`);
    }
    assert.deepEqual(files.filter(file => !/^(dist|media)\//.test(file)).sort(), ['LICENSE', 'NOTICE', 'README.md', 'THIRD-PARTY-NOTICES.txt', 'package.json']);
    assert.deepEqual(files.filter(file => file.startsWith('dist/')).filter(file => !/^dist\/(daemon\/(cli|main|pty-host-main)\.js|web\/app\.(js|css|js\.LICENSE\.txt))$/.test(file)), []);
    const size = npmPack(packed, { dryRun: true });
    console.log(`xdev-agents: ${size.size} bytes packed, ${size.unpackedSize} unpacked, ${size.entryCount} files`);
    const notices = readFileSync(join(packed, 'THIRD-PARTY-NOTICES.txt'), 'utf8');
    for (const name of ['ws', 'jsonc-parser', '@xterm/headless', '@xterm/addon-serialize']) assert.match(notices, new RegExp(`^${name}$`, 'm'), `the notices name ${name}`);
    // Each bundled package's entry holds a license text with its copyright line, also the xterm.js packages that ship no LICENSE file.
    const entries = new Map(notices.split('\n\n---\n\n').map(entry => [entry.split('\n')[0], entry]));
    for (const name of ['ws', 'jsonc-parser', '@xterm/headless', '@xterm/addon-serialize']) {
      assert.match(entries.get(name) ?? '', /^Copyright /m, `the entry of ${name} holds a Copyright line`);
      assert.doesNotMatch(entries.get(name) ?? '', /^License: /m, `the entry of ${name} is a license text, not only its name`);
    }
    assert.match(entries.get('@xterm/headless'), /The xterm\.js authors/);
    assert.match(entries.get('@xterm/addon-serialize'), /Permission is hereby granted, free of charge/);
  });

  test('apart from NOTICE, nothing in it names an editor, Squad or the SDLC workflow', () => {
    const named = (text, pattern) => { const found = pattern.exec(text); return found && text.slice(Math.max(0, found.index - 60), found.index + 60); };
    const files = npmPack(packed, { dryRun: true }).files.map(file => file.path).filter(file => file !== 'NOTICE');
    assert.ok(files.length > 10);
    for (const file of files) {
      // xterm.js, which the page bundles, has the name of the editor in its own code; the sources of the page are looked at below.
      const pattern = file.startsWith('dist/web/') ? /vs code|\bsquad\b|sdlc|xdev[- ]?ai\b/i : /vscode|vs code|\bsquad\b|sdlc|xdev[- ]?ai\b/i;
      assert.equal(named(readFileSync(join(packed, file), 'utf8'), pattern), null, file);
    }
    const sources = readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
    assert.ok(sources.length > 40);
    for (const file of sources) assert.equal(named(readFileSync(file, 'utf8'), /vscode|vs code|\bsquad\b|sdlc/i), null, file);
  });

  describe('the packed daemon beside node_modules that hold only the pty library', { skip }, () => {
    let data, cli, port, secret;
    before(async () => {
      // Under the temporary folder, so no node_modules of this repository is found by walking up.
      const modules = join(packed, 'node_modules');
      mkdirSync(join(modules, '@lydell'), { recursive: true });
      for (const name of ['node-pty', `node-pty-${process.platform}-${process.arch}`]) {
        const from = join(root, 'node_modules', '@lydell', name);
        if (existsSync(from)) cpSync(from, join(modules, '@lydell', name), { recursive: true, dereference: true });
      }
      cli = join(packed, 'dist', 'daemon', 'cli.js');
      data = join(folder, 'data');
    });
    after(async () => {
      try { await run(process.execPath, [cli, 'stop', '--terminals', '--data', data], { cwd: folder, timeout: 60_000 }); } catch { /* not running */ }
    });

    test('node_modules holds only @lydell packages', () => {
      assert.deepEqual(readdirSync(join(packed, 'node_modules')), ['@lydell']);
    });

    test('start brings up the daemon, which serves the page and answers /api/health', async () => {
      const started = await run(process.execPath, [cli, 'start', '--data', data, '--port', '0', '--no-open'], { cwd: folder, timeout: 60_000 });
      assert.match(started.stdout, /Started the xDev Agents daemon on port (\d+)/);
      port = Number(/port (\d+)/.exec(started.stdout)[1]);
      const key = readFileSync(join(data, 'daemon.key'));
      secret = await signIn(port, key);
      const headers = { Origin: `http://127.0.0.1:${port}`, Authorization: `Bearer ${secret}` };
      assert.deepEqual((await call(port, '/api/health', { headers })).json, { ok: true });
      assert.equal((await call(port, '/')).status, 200);
      const app = await call(port, '/web/app.js');
      assert.equal(app.status, 200);
      assert.ok(app.text.length > 100_000, 'the page bundle');
      const settings = await call(port, '/api/settings', { headers });
      assert.equal(settings.status, 200);
      assert.deepEqual(settings.json.settings.map(setting => setting.key), [...settingSchemas.keys()]);
      const status = await run(process.execPath, [cli, 'status', '--data', data], { cwd: folder, timeout: 60_000 });
      assert.match(status.stdout, /runs at http:\/\/127\.0\.0\.1:\d+\//);
    });

    test('the packed pty host opens a terminal with @lydell/node-pty', async () => {
      const headers = { Origin: `http://127.0.0.1:${port}`, Authorization: `Bearer ${secret}` };
      const opened = await call(port, '/api/terminals/open', { method: 'POST', headers, body: { shellPath: process.execPath, shellArgs: ['-e', 'setTimeout(() => {}, 20000)'], name: 'packed' } });
      assert.equal(opened.status, 200, opened.text);
      const listed = await call(port, '/api/terminals', { headers });
      assert.ok(listed.json.terminals.some(terminal => terminal.id === opened.json.id), 'the terminal is listed');
      assert.equal((await call(port, '/api/terminals/close', { method: 'POST', headers, body: { terminal: opened.json.id } })).status, 200);
    });

  });
});
