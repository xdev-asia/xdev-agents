// The Claude Code settings of an agent (src/daemon/agent-settings.ts): the hooks run in the shell they are for, and never get in the way.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test, describe, before, after } = require('node:test');
const { agentEnvironment, agentSettings, writeAgentSettings } = require('../dist/daemon/agent-settings.js');
const { gitBash } = require('../dist/git-bash.js');
const { program } = require('./agent-hook-lines.cjs');

const media = dirname(program);
const windows = process.platform === 'win32';
const handlers = settings => Object.entries(settings.hooks).flatMap(([event, groups]) => groups.flatMap(({ hooks }) => hooks.map(hook => [event, hook])));

describe('the settings', () => {
  test('have a hook for every event of the table, all in the background but the one of a permission', () => {
    const list = handlers(agentSettings({ platform: 'linux' }));
    assert.deepEqual(list.map(([event]) => event).sort(), ['Interrupt', 'Notification', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure', 'SessionEnd',
      'SessionStart', 'Stop', 'StopFailure', 'SubagentStop', 'UserPromptSubmit']);
    for (const [event, hook] of list) {
      assert.equal(hook.type, 'command');
      assert.equal(hook.async, event === 'PermissionRequest' ? undefined : true, event);
    }
    const [, permission] = list.find(([event]) => event === 'PermissionRequest');
    assert.deepEqual([permission.timeout, permission.onFailure], [5, 'continue'], 'a hook that hangs or fails never decides');
  });

  test("allow the app's own tools without a question, and nothing else", () => {
    const quota = JSON.parse(readFileSync(join(media, 'claude-quota-settings.json'), 'utf8'));
    for (const input of [{ platform: 'linux' }, { platform: 'win32' }, { platform: 'linux', quota }]) {
      assert.deepEqual(agentSettings(input).permissions, { allow: ['mcp__xdev-agents__*'] });
    }
  });

  test('name no path, and the shell the command is written for', () => {
    for (const [input, shell] of [[{ platform: 'linux' }, 'bash'], [{ platform: 'win32', bash: 'C:\\Git\\bin\\bash.exe' }, 'bash'], [{ platform: 'win32' }, 'powershell']]) {
      for (const [, hook] of handlers(agentSettings(input))) {
        assert.equal(hook.shell, shell);
        assert.doesNotMatch(hook.command, /[A-Za-z]:\\|\/home|\.cjs/);
      }
    }
  });
});

describe('the file for --settings', () => {
  let data;
  before(() => { data = mkdtempSync(join(tmpdir(), 'xdev-agent-settings-')); });
  after(() => rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  test('has the status line of the quota only for an agent that holds a slot', () => {
    const plain = writeAgentSettings({ dataFolder: data, mediaFolder: media, quota: false });
    const quota = writeAgentSettings({ dataFolder: data, mediaFolder: media, quota: true });
    assert.notEqual(plain, quota);
    const read = path => JSON.parse(readFileSync(path, 'utf8'));
    const name = windows && !gitBash(process.env) ? 'claude-quota-settings-powershell.json' : 'claude-quota-settings.json';
    assert.equal(read(plain).statusLine, undefined);
    assert.deepEqual(read(quota), { ...read(join(media, name)), ...read(plain) });
    if (!windows) assert.equal(statSync(plain).mode & 0o777, 0o600);
  });

  test('is written again only when it changed, since running agents watch it', () => {
    const path = writeAgentSettings({ dataFolder: data, mediaFolder: media, quota: false });
    const { ino, mtimeMs } = statSync(path);
    assert.equal(writeAgentSettings({ dataFolder: data, mediaFolder: media, quota: false }), path);
    assert.deepEqual([statSync(path).ino, statSync(path).mtimeMs], [ino, mtimeMs]);
    writeFileSync(path, '{}');
    writeAgentSettings({ dataFolder: data, mediaFolder: media, quota: false });
    assert.ok(JSON.parse(readFileSync(path, 'utf8')).hooks);
  });
});

describe('the command of a hook', () => {
  let folder, file;
  before(() => {
    folder = join(mkdtempSync(join(tmpdir(), 'xdev-agent-hook-')), "it's a $HOME `x` folder");
    mkdirSync(folder);
    copyFileSync(program, join(folder, 'agent-event.cjs'));
    file = join(folder, 'agent.jsonl');
  });
  after(() => rmSync(dirname(folder), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const bash = gitBash(process.env);
  const shells = windows
    ? [['PowerShell', { platform: 'win32' }, powershell, ['-NoProfile', '-Command']], ...(bash ? [['Git Bash', { platform: 'win32', bash }, bash, ['-c']]] : [])]
    : [['sh', { platform: 'linux' }, '/bin/sh', ['-c']], ['bash', { platform: 'linux' }, ['/bin/bash', '/usr/bin/bash'].find(existsSync) ?? '/bin/sh', ['-c']]];

  for (const [name, input, shell, args] of shells) {
    const run = (env, path = process.env.PATH) => {
      rmSync(file, { force: true });
      const [, hook] = handlers(agentSettings(input))[0];
      const result = spawnSync(shell, [...args, hook.command], {
        input: JSON.stringify({ hook_event_name: 'Stop', last_assistant_message: 'tiếng Việt 😀' }), encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, PATH: path, Path: path, ...env }
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
      return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
    };
    const environment = more => ({ ...agentEnvironment({ hook: join(folder, 'agent-event.cjs'), node: process.execPath, file }), ...more });

    test(`writes the event from ${name}`, () => {
      assert.equal(run(environment()).last, 'tiếng Việt 😀');
      assert.equal(run(environment({ NODE_OPTIONS: '--require ./no-such-file.cjs' }))?.event, 'Stop', 'NODE_OPTIONS of the project are not for it');
      if (!windows) assert.equal(run(environment(), '/nowhere')?.event, 'Stop', 'no Node.js on the PATH');
      assert.equal(run(environment({ XDEV_AGENTS_NODE: join(folder, 'gone') }), dirname(process.execPath) + (windows ? ';' : ':') + process.env.PATH)?.event, 'Stop', 'the Node.js of the daemon is gone');
    });

    test(`is silent from ${name} when something is missing`, () => {
      assert.equal(run(environment({ XDEV_AGENTS_EVENT_HOOK: join(folder, 'gone.cjs') })), undefined);
      assert.equal(run(environment({ XDEV_AGENTS_EVENT_HOOK: '' })), undefined);
      assert.equal(run(environment({ XDEV_AGENTS_EVENT_FILE: '' })), undefined);
      if (!windows) assert.equal(run(environment({ XDEV_AGENTS_NODE: '' }), '/nowhere'), undefined, 'no Node.js at all');
    });
  }
});
