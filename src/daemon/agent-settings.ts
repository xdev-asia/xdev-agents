/**
 * The Claude Code settings an agent is started with (`--settings`): the hooks that tell what it is doing (part 2 of the spec), the app's
 * own tools allowed, and, when it holds a quota slot, the status line that reads the quota. No path stands in a command: the programs
 * come from the variables of `agentEnvironment`, so nothing has to be quoted for a shell.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitBash } from '../git-bash';
import { commandName, variables } from '../names';
import { quotaSettingsFile } from '../quota-slots';
import { writePrivateFile } from './private-file';

const { eventHook, eventFile, memoryHook, memoryFile, node } = variables;

/**
 * For `sh`, which Claude Code runs hooks with on Linux and macOS, and for Git Bash. The daemon's own Node.js comes first: the one on the
 * PATH may be the old one of a project. The program for the events prints nothing; what a shell says about a missing one is not for Claude
 * Code either. What the one for the memory prints is what the agent is told.
 */
const shellCommand = (hook: string, silent = '>/dev/null 2>&1') => `if [ -n "$${hook}" ]; then n=node; if [ -x "$${node}" ]; then n="$${node}"; fi; `
  + `NODE_OPTIONS= ELECTRON_RUN_AS_NODE=1 "$n" -e "require(process.env.${hook})"; fi ${silent}; exit 0`;

const powershellCommand = (hook: string, silent = '') => `if ($env:${hook}) { $n = 'node'; if ($env:${node} -and (Test-Path -LiteralPath $env:${node})) { $n = $env:${node} }; `
  + `$env:NODE_OPTIONS = ''; $env:ELECTRON_RUN_AS_NODE = '1'; try { & $n -e "require(process.env.${hook})" ${silent}} catch { } }; exit 0`;

/** The events, each with the matcher of the ones that count. */
const events: Record<string, string | undefined> = {
  SessionStart: undefined, UserPromptSubmit: undefined, PermissionRequest: undefined, PostToolUse: undefined, PostToolUseFailure: undefined,
  Notification: 'permission_prompt|elicitation_dialog|elicitation_url_dialog', SubagentStop: undefined, Stop: undefined, StopFailure: undefined,
  Interrupt: undefined, SessionEnd: undefined
};

/**
 * Every tool of the server that `--mcp-config` names after the app, and no other: an agent that reports the end of its task would
 * otherwise wait for the person. Everything else is asked for as usual.
 */
const ownTools = `mcp__${commandName}__*`;

export interface HookHandler {
  type: 'command';
  command: string;
  shell: 'bash' | 'powershell';
  async?: true;
  timeout?: number;
  onFailure?: 'continue';
}

export interface AgentSettings {
  permissions: { allow: string[] };
  hooks: Record<string, { matcher?: string; hooks: HookHandler[] }[]>;
  [setting: string]: unknown;
}

/**
 * `bash` is what `gitBash` finds on Windows. `quota` is the content of the file that `quotaSettingsFile` names. `memory`: the agent takes part
 * in the shared memory, so it is told of that when it starts, and Claude Code keeps none of its own: there would be two.
 */
export function agentSettings(input: { platform: string; bash?: string; quota?: Record<string, unknown>; memory?: boolean }): AgentSettings {
  const powershell = input.platform === 'win32' && !input.bash;
  // Named, so that the command is never run by the shell it is not written for. On Linux and macOS `bash` means `sh`.
  const run = { type: 'command', command: powershell ? powershellCommand(eventHook) : shellCommand(eventHook), shell: powershell ? 'powershell' : 'bash' } as const;
  const hooks: AgentSettings['hooks'] = {};
  for (const [event, matcher] of Object.entries(events)) {
    // That of a permission is waited for, so its line is there before the ones that follow; the dialog does not wait for it. Without
    // `onFailure` a hook that fails would refuse the tool on Windows without Git Bash. Claude Code runs `Interrupt` as if it were not async.
    const handler: HookHandler = event === 'PermissionRequest' ? { ...run, timeout: 5, onFailure: 'continue' }
      : { ...run, async: true, ...(event === 'Interrupt' ? { timeout: 5 } : {}) };
    hooks[event] = [{ ...(matcher ? { matcher } : {}), hooks: [handler] }];
  }
  if (input.memory) {
    // Waited for: the text belongs to the beginning of the conversation.
    hooks.SessionStart[0].hooks.push({ ...run, command: powershell ? powershellCommand(memoryHook, '2>$null ') : shellCommand(memoryHook, '2>/dev/null'), timeout: 10 });
  }
  return { ...input.quota, ...(input.memory ? { autoMemoryEnabled: false } : {}), permissions: { allow: [ownTools] }, hooks };
}

/**
 * The file for `--settings`. There are four for all agents, with and without the quota and the shared memory, since they have nothing of an
 * agent in them. One is written only when its content is another one, because the running agents watch it.
 */
export function writeAgentSettings(options: { dataFolder: string; mediaFolder: string; quota: boolean; memory?: boolean }): string {
  const bash = gitBash(process.env);
  const quota = options.quota
    ? JSON.parse(readFileSync(join(options.mediaFolder, quotaSettingsFile(process.platform, bash)), 'utf8')) as Record<string, unknown> : undefined;
  const text = `${JSON.stringify(agentSettings({ platform: process.platform, bash, quota, memory: options.memory }), null, 2)}\n`;
  const folder = join(options.dataFolder, 'state');
  const path = join(folder, `agent-settings${options.memory ? '-memory' : ''}${options.quota ? '-quota' : ''}.json`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  let written: string | undefined;
  try { written = readFileSync(path, 'utf8'); } catch { /* the first one */ }
  if (written !== text) writePrivateFile(path, text);
  return path;
}

/** The variables of the terminal of an agent. `hook` is media/agent-event.cjs, `file` is what `AgentEvents.file` gives. `memory`: the same
 * for the shared memory, media/agent-memory.cjs and what `SharedMemory.launch` gives. */
export function agentEnvironment(input: { hook: string; node: string; file: string; memory?: { hook: string; file: string } }): Record<string, string> {
  return { [eventHook]: input.hook, [node]: input.node, [eventFile]: input.file, ...(input.memory ? { [memoryHook]: input.memory.hook, [memoryFile]: input.memory.file } : {}) };
}
