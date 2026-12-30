/**
 * What the Changes pane shows: the lines of a diff with their numbers, the words of a merge, and what is written to the agent. No React and
 * no browser, so it is tested without a page.
 */
import { limits } from '../daemon/agent-types';
import { agentState, count, noMessagesReason } from './agents-view';
import type { AgentChanges, ChangedFile, CommandRun, MergeAnswer, PublicAgent, RunCommand } from './api-types';
import { failedCommand, isActive, named } from './runs-view';

// ---- The lines of a file

export interface DiffLine {
  /** `part`: the head of a part (`@@ … @@`). `note`: a word of git about the line before. */
  kind: 'same' | 'added' | 'removed' | 'part' | 'note';
  text: string;
  /** Its number before the change and after it, where it was there. */
  old?: number;
  new?: number;
}

/**
 * The lines of what `git diff` writes from the first `@@` on. The numbers in the head of a part say how many lines it has, so a line of the
 * file that looks like something else stays a line of the file. The last line of a text that was cut can be a part of one.
 */
export function diffLines(text: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let before = 0, after = 0, old = 0, now = 0;
  for (const line of text.split('\n')) {
    const mark = line[0], rest = line.slice(1);
    if (before > 0 || after > 0) {
      if (mark === '+' && after > 0) { lines.push({ kind: 'added', text: rest, new: now++ }); after--; continue; }
      if (mark === '-' && before > 0) { lines.push({ kind: 'removed', text: rest, old: old++ }); before--; continue; }
      // Git can be set to leave out the space of an empty line.
      if ((mark === ' ' || mark === undefined || line === '\r') && before > 0 && after > 0) {
        lines.push({ kind: 'same', text: mark === ' ' ? rest : line, old: old++, new: now++ });
        before--; after--;
        continue;
      }
    }
    if (mark === '\\') { lines.push({ kind: 'note', text: 'No new line at the end of the file' }); continue; }
    const head = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!head) continue;
    lines.push({ kind: 'part', text: line });
    [old, before, now, after] = [Number(head[1]), Number(head[2] ?? 1), Number(head[3]), Number(head[4] ?? 1)];
  }
  // In a file whose lines all end the way of Windows that says nothing; where only some do, it is a change that is not seen otherwise.
  const own = lines.filter(line => line.kind !== 'part' && line.kind !== 'note');
  if (own.length && own.every(line => line.text.endsWith('\r'))) for (const line of own) line.text = line.text.slice(0, -1);
  return lines;
}

/**
 * The text of a file or a path as it is, with a name in place of every character that is not seen or that turns the direction of the text:
 * with those a line can look like another one. Tabs stay.
 */
export function plainText(text: string): string {
  return text.replace(/[\p{Cc}\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu, character => {
    if (character === '\t') return character;
    return character === '\r' ? '␍' : `[U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`;
  });
}

export const lineWord = (line: DiffLine): string => (line.kind === 'added' ? `Line ${line.new}, added` : line.kind === 'removed' ? `Line ${line.old} before the change, removed` : `Line ${line.new}`);

/** `src/cart.js:12 ` for the message field. A line that was removed has only the number it had, in the file as it was called then. */
export function mention(file: Pick<ChangedFile, 'path' | 'from'>, line: DiffLine): string {
  const gone = line.new === undefined, path = gone ? file.from ?? file.path : file.path;
  return `${/[\s"\p{Cc}]/u.test(path) ? JSON.stringify(path) : path}:${line.new ?? line.old}${gone ? ' (before the change)' : ''} `;
}

/** `words` at the end of what was typed: in the same line after a space, else in a line of its own, so each comment has one. */
export const withMention = (text: string, words: string): string => `${text}${text && !/\s$/.test(text) ? '\n' : ''}${words}`;

// ---- The list

export const kindWords: Record<ChangedFile['kind'], string> = { added: 'New', changed: 'Changed', deleted: 'Deleted', renamed: 'Renamed' };

/** What there is to say of a file whose text has no line. */
export function noLines(file: ChangedFile): string {
  if (file.binary) return 'This is a binary file, so there are no lines to show.';
  if (file.kind === 'renamed') return 'Only its name changed.';
  if (file.kind === 'added' || file.kind === 'deleted') return 'The file is empty.';
  return 'No line changed, only something about the file, such as whether it can be run.';
}

// ---- The merge

/** Whether the branch can be merged now, or the sentence that says why not. `commit`: the agent can be asked to commit. */
export function mergeOffer(agent: PublicAgent, { noMerge, into }: AgentChanges): { into: string } | { text: string; commit?: true } {
  if (noMerge) return { text: noMerge.text, ...(noMerge.why === 'commit' ? { commit: true } : {}) };
  // The agent may have begun something after its changes were read.
  switch (agentState(agent)) {
    case 'idle': case 'stopped': return into === undefined ? { text: 'The folder of the project is on no branch.' } : { into };
    case 'working': case 'needs': return { text: `It can be merged when ${agent.name} is done with this turn.` };
    default: return { text: `Stop ${agent.name} to merge its work: what it does now is not known.` };
  }
}

// ---- The checks

/** The last run of the checks: the one of the list, or one that the page heard of since. */
export function latestRun({ checks: { run } }: AgentChanges, { checks: heard }: Pick<PublicAgent, 'checks'>): CommandRun | undefined {
  // Of one run the page hears each step, until the list has its end.
  return heard && (!run || heard.at > run.at || (heard.at === run.at && isActive(run))) ? heard : run;
}

/** The changes with the last run of the checks. What the list says of the run before it is not said of a newer one. */
export function withLatestRun(changes: AgentChanges, agent: Pick<PublicAgent, 'checks'>): AgentChanges {
  const run = latestRun(changes, agent), { commands, problem, noRun } = changes.checks;
  if (run === changes.checks.run) return changes;
  return { ...changes, checks: { commands, ...(problem ? { problem } : {}), ...(noRun ? { noRun } : {}), run } };
}

/** What the question before a merge says of the checks; undefined when none are set. `anyway`: they did not say yes. */
export function checkQuestion({ checks: { commands, problem, passed, old, run }, behind, into }: AgentChanges): { text: string; anyway?: true } | undefined {
  if (problem) return { text: 'The checks of the project could not be read.', anyway: true };
  if (!commands.length) return undefined;
  if (passed) return { text: behind ? `The checks passed without ${count(behind, 'newer commit')} of ${into === undefined ? 'the project' : plainText(into)}.` : `${count(commands.length, 'check')} passed for this commit.` };
  const failed = !old && run?.state === 'failed' ? failedCommand(run) : undefined;
  return { text: failed ? `${named(failed.text)} failed.` : 'The checks did not run for this commit.', anyway: true };
}

/** The task of the agent after a check that failed, with the end of what it wrote as far as a message has room, from a whole line on. */
export function fixWords({ text, code, why }: RunCommand, output: string): string {
  const how = why === 'late' ? 'took too long and was ended' : why === 'signal' ? 'was ended by a signal' : why === 'start' ? 'could not be started' : `ended with code ${code}`;
  const begin = `The check \`${text}\` failed for your last commit: it ${how}. Find out why, repair it, run the check again until it passes, and commit.`;
  const all = output.trimEnd(), room = limits.text - begin.length - 60;
  if (!all) return begin;
  let end = all;
  if (all.length > room) {
    end = all.slice(-room);
    const line = end.indexOf('\n');
    if (line >= 0 && line < end.length - 1) end = end.slice(line + 1);
  }
  return `${begin} The end of what it wrote:\n\n\`\`\`\n${end}\n\`\`\``;
}

/** The task of the agent when the project has commits that its branch does not have. */
export const bringInWords = (into: string): string =>
  `Merge ${into} into your branch, so that it has the newest commits of the project. Solve conflicts so that the purpose of both sides stays, run the tests, and commit.`;

export const commitWords = 'Commit all your work in this worktree, with a message that says what it does.';

type Conflict = Extract<MergeAnswer, { conflict: unknown }>['conflict'];

/** The task of the agent after a conflict; the names of the files as far as a message has room. */
export function resolveWords({ files, branch, into }: Conflict): string {
  const begin = `Your branch ${branch} cannot be merged into ${into}: there is a conflict in\n`;
  const end = `\nMerge ${into} into your branch, solve the conflicts so that the purpose of both sides stays, run the tests, and commit.`;
  const named: string[] = [];
  let room = limits.text - begin.length - end.length - 40;
  for (const file of files) {
    room -= file.length + 3;
    if (room < 0) break;
    named.push(`- ${file}`);
  }
  if (named.length < files.length) named.push(`- ${named.length ? `${files.length - named.length} more` : count(files.length, 'file')}`);
  return `${begin}${named.join('\n')}${end}`;
}

/** How the person gives the agent a text that this page cannot send; undefined when it can. */
export function byHand(agent: PublicAgent): { text: string; type: boolean } | undefined {
  if (!noMessagesReason(agent)) return undefined;
  if (agent.accountName === undefined) return { text: `The account of ${agent.name} was removed, so nobody can ask it. Do it yourself in ${agent.worktree?.path ?? agent.folder}.`, type: false };
  return { text: agentState(agent) === 'stopped' ? `Start ${agent.name} and type this in its terminal:` : `Type this in the terminal of ${agent.name}:`, type: true };
}
