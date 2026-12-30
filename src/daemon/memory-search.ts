/** The search of memories, the same for an agent and for the page: nothing of node here. */
import type { Memory } from './memory-types';

/** Without case and accents: `Hoàn tiền` is `hoan tien`. */
export const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[đĐ]/g, 'd').toLowerCase();

/** The memories that have all the words, those first that have them in the name, then in the description. */
export function searchMemories<T extends Pick<Memory, 'name' | 'description' | 'text'>>(memories: readonly T[], words: string): T[] {
  const wanted = fold(words).split(/\s+/).filter(Boolean);
  if (!wanted.length) return [];
  const found = memories.flatMap(memory => {
    const parts = [fold(memory.name), fold(memory.description), fold(memory.text)];
    let score = 0;
    for (const word of wanted) {
      const at = parts.findIndex(part => part.includes(word));
      if (at < 0) return [];
      score += [4, 2, 1][at];
    }
    return [{ memory, score }];
  });
  return found.sort((a, b) => b.score - a.score).map(({ memory }) => memory);
}
