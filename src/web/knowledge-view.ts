/** What the page Knowledge shows, worked out without React: groups, words and what is new. */
import { searchMemories } from '../daemon/memory-search';
import { span } from './agents-view';
import type { KnowledgeOverview, Memory, MemoryType, MemoryWriter, ProjectKnowledge, PublicMemory, PublicProposal, Revision } from './api-types';

export const typeNames: Readonly<Record<MemoryType, string>> = { project: 'About the project', feedback: 'How to work', reference: 'Where to find something', user: 'About you' };

/** `everyone`: it is one for all projects. */
export interface MemoryPlace { everyone: boolean; name: string }
export const placeKey = ({ everyone, name }: MemoryPlace): string => `${everyone ? 'everyone' : 'memory'}:${name}`;

export interface KnowledgeView {
  /** Those of one memory stand together, in the order in which the first of each came. */
  proposals: PublicProposal[];
  again: PublicMemory[];
  own: PublicMemory[];
  everyone: PublicMemory[];
  retired: { memory: PublicMemory; everyone: boolean }[];
}

/** The parts of the page, and with words of the person only what has all of them. */
export function viewOf(knowledge: ProjectKnowledge, words = ''): KnowledgeView {
  const fits = <T extends Pick<Memory, 'name' | 'description' | 'text'>>(list: readonly T[]): T[] => {
    if (!words.trim()) return [...list];
    const found = new Set(searchMemories(list, words));
    return list.filter(item => found.has(item));
  };
  const together = new Map<string, PublicProposal[]>();
  for (const one of fits(knowledge.proposals)) together.set(one.name, [...together.get(one.name) ?? [], one]);
  const own = fits(knowledge.memories), everyone = fits(knowledge.everyone), counts = ({ state }: Memory) => state === 'accepted';
  return {
    proposals: [...together.values()].flat(), again: own.filter(({ checkAgain }) => checkAgain), own: own.filter(counts), everyone: everyone.filter(counts),
    retired: [...own.filter(memory => !counts(memory)).map(memory => ({ memory, everyone: false })), ...everyone.filter(memory => !counts(memory)).map(memory => ({ memory, everyone: true }))]
  };
}

/** Who wrote it, short: `web · Personal · on “Checkout page”`. */
export function writerLine(by: MemoryWriter): string {
  if ('person' in by) return by.takenFrom ? `You, from Claude Code of ${by.takenFrom}` : 'You';
  return `${by.agent} · ${by.account}${by.task ? ` · on “${by.task}”` : ''}`;
}

export function writerWords(by: MemoryWriter): string {
  if ('person' in by) return by.takenFrom ? `You, taken over from what Claude Code kept for ${by.takenFrom}` : 'You';
  return `${by.agent}, an agent of ${by.account}${by.task ? `, on the task “${by.task}”` : ''}`;
}

/** `3 d ago`; nothing for a file that has no time in it. */
export function ago(time: string | undefined, now: number): string | undefined {
  const at = Date.parse(time ?? '');
  return Number.isNaN(at) ? undefined : `${span(now - at)} ago`;
}

/** Texts that were there before, each once and without the one of now, the newest first. */
export function earlierTexts(revisions: readonly Revision[], now: Memory): Revision[] {
  const key = ({ description, text, type }: Memory) => JSON.stringify([description, text, type]), seen = new Set([key(now)]);
  return revisions.filter(({ memory }) => !seen.has(key(memory)) && seen.add(key(memory)));
}

/** The first proposal that came to a project that had none, for one notification. `key` is never used again. */
export interface KnowledgeNews { key: string; project: string }

export function newsOf(news: readonly KnowledgeNews[], before: KnowledgeOverview | undefined, after: KnowledgeOverview, now: number): KnowledgeNews[] {
  return after.projects.filter(({ waiting }) => waiting).flatMap(({ project }) => {
    const known = news.find(item => item.project === project);
    if (known) return [known];
    // What waited already when the page was opened is no news.
    return before && !before.projects.some(item => item.project === project && item.waiting) ? [{ key: `${project} ${now}`, project }] : [];
  });
}

/** The project the page begins with: one with something to check, one that shares, the one of an agent, or the first. */
export function firstProject(paths: readonly string[], overview: KnowledgeOverview | undefined, ofAgent?: string): string | undefined {
  const there = (path: string | undefined) => path !== undefined && paths.includes(path);
  return overview?.projects.find(({ project, waiting }) => waiting && there(project))?.project ?? overview?.projects.find(({ project, on }) => on && there(project))?.project ?? (there(ofAgent) ? ofAgent : paths[0]);
}

/** What an agent gets when a memory is to become a part of the documents or the rules of the project. */
export const taskText = ({ description, text }: Pick<Memory, 'description' | 'text'>): string =>
  `Put this into the document of this project where it belongs, or into its rules for agents (CLAUDE.md or AGENTS.md) when it is a rule. Keep the style of the file, look first whether it is there already, and commit it.\n\n${description}${text ? `\n\n${text}` : ''}`;
