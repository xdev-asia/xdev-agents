// The recorded runs of test/fixtures/agent-hooks as the lines the real media/agent-event.cjs writes for them. Only the hooks that the
// settings of an agent have (src/daemon/agent-settings.ts) are run, as Claude Code would.
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const program = join(__dirname, '..', 'media', 'agent-event.cjs');

/** Runs the hook program once with this input. */
function runHook(input, file, env = {}) {
  return spawnSync(process.execPath, [program], {
    input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, ...(file === undefined ? {} : { XDEV_AGENTS_EVENT_FILE: file }), ...env }
  });
}

const recorded = name => readFileSync(join(__dirname, 'fixtures', 'agent-hooks', `${name}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line));

const matched = { SessionStart: 'source', Notification: 'notification_type' };
function hooked(hooks, input) {
  return (hooks[input.hook_event_name] ?? []).some(({ matcher }) => !matcher || matcher.split('|').includes(input[matched[input.hook_event_name] ?? 'tool_name']));
}

/** The lines of a recorded run, the first event at `from` and the others as long after it as they were. */
function recordedLines(name, from = 1_000_000) {
  const { agentSettings } = require('../dist/daemon/agent-settings.js');
  const { hooks } = agentSettings({ platform: 'linux' });
  const folder = mkdtempSync(join(tmpdir(), 'xdev-hook-lines-'));
  try {
    const file = join(folder, 'agent.jsonl');
    const runs = recorded(name).filter(({ input }) => hooked(hooks, input));
    for (const { input } of runs) runHook(input, file);
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    return lines.map((line, index) => JSON.stringify({ ...JSON.parse(line), at: from + runs[index].after }));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

module.exports = { program, recorded, recordedLines, runHook };
