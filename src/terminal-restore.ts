import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { TerminalProfile } from './terminal-profiles';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The file Claude Code keeps the conversation of this session id in, in the account's sign-in folder; undefined before the first message. */
export async function claudeConversationFile(configDir: string, sessionId: string): Promise<string | undefined> {
  if (!uuid.test(sessionId)) return undefined;
  const root = join(configDir, 'projects');
  const folders = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const file = join(root, folder.name, `${sessionId}.jsonl`);
    if (await stat(file).then(found => found.isFile(), () => false)) return file;
  }
  return undefined;
}

/** True when Claude Code saved a conversation under this session id in the account's sign-in folder. */
export async function hasClaudeConversation(configDir: string, sessionId: string): Promise<boolean> {
  return await claudeConversationFile(configDir, sessionId) !== undefined;
}

async function hasCodexSessions(configDir: string): Promise<boolean> {
  return (await readdir(join(configDir, 'sessions')).catch(() => [])).length > 0;
}

/**
 * The CLI arguments that start or continue the session of a terminal.
 * - Claude Code starts under `sessionId`, and resumes it once a conversation was saved.
 * - Codex has no id to start under: a reopened terminal continues the most recent session of its folder. `latest`
 *   is false for the second terminal of the same account and folder, which starts a new session instead.
 * - Gemini CLI starts a new session.
 */
export async function sessionArguments(
  profile: Pick<TerminalProfile, 'provider' | 'configDir'>, sessionId: string | undefined, reopen: boolean, latest = true
): Promise<string[]> {
  if (profile.provider === 'claude' && sessionId) {
    return reopen && await hasClaudeConversation(profile.configDir, sessionId) ? ['--resume', sessionId] : ['--session-id', sessionId];
  }
  if (profile.provider === 'codex' && reopen && latest && await hasCodexSessions(profile.configDir)) return ['resume', '--last'];
  return [];
}
