/**
 * Shared memory (docs/specs/2026-12-29-knowledge-srs.md): short facts that the agents of several accounts and the person wrote down. The
 * shapes that the API answers with and the page takes its types from.
 */

export const memoryLimits = {
  name: 64, description: 200, text: 4_000, reason: 400,
  /** Of a project, and of those for all projects. */
  memories: 500,
  /** Proposals of one agent that wait. */
  waiting: 20,
  /** What an agent is told when it starts: Claude Code cuts a longer text of a hook. */
  startText: 8_000,
  found: 20, revisions: 50, checkAgainDays: 90
} as const;

export const memoryTypes = ['project', 'feedback', 'reference', 'user'] as const;
export type MemoryType = typeof memoryTypes[number];

/** Who wrote it, by the key of the call and never by its text. `at` is a time in ISO form, or empty in a file that has none. */
export type MemoryWriter = { person: true; at: string; /** The account whose own memory it was in. */ takenFrom?: string } | { agent: string; account: string; /** The task it worked on, by its title. */ task?: string; at: string };

export interface Memory {
  /** The name of its file, unique in its folder. */
  name: string;
  /** One line: this is what an agent sees before it reads the whole. */
  description: string;
  type: MemoryType;
  state: 'accepted' | 'retired';
  by: MemoryWriter;
  /** The person changed the words of the agent when they accepted it. */
  corrected?: true;
  /** When the person last said that it is right. */
  checked?: string;
  /** Why it was retired. */
  reason?: string;
  text: string;
}

/** What an agent asks for. It is a file of its own, so the accepted text goes on to count. */
export interface Proposal {
  id: string;
  kind: 'new' | 'change' | 'retire';
  name: string;
  description: string;
  type: MemoryType;
  text: string;
  reason?: string;
  /** The version it was made from; absent for a new one. */
  from?: string;
  by: Extract<MemoryWriter, { agent: string }>;
}

export interface PublicMemory extends Memory { version: string; /** Nobody said for 90 days that it is right. */ checkAgain?: true }
/** `stale`: another text was accepted since it was made. `similar`: the names of accepted ones that may say the same. */
export interface PublicProposal extends Proposal { agentId: string; stale?: true; similar?: string[] }

export interface MemorySettings { on: boolean; /** The ids of the accounts that take part. */ accounts: string[]; /** Proposals are given to the others at once, marked "not checked". */ atOnce: boolean }

export interface ProjectKnowledge {
  project: string;
  settings: MemorySettings;
  memories: PublicMemory[];
  everyone: PublicMemory[];
  proposals: PublicProposal[];
  /** Files that could not be read, or why nothing is kept. */
  problems: string[];
  /** Memory of folders that are in the list no more, which this project can take when it has none. */
  lost: { id: string; path: string; memories: number }[];
}

export interface KnowledgeOverview { projects: { project: string; on: boolean; waiting: number }[]; waiting: number }

export interface Revision { commit: string; at: string; memory: Memory }

/** A memory that Claude Code keeps for an account. */
export interface FoundMemory { account: string; accountName: string; name: string; description: string; type: MemoryType; text: string; /** Why it cannot be taken over as it is. */ problem?: string; /** There is one with this name. */ known?: true }

/** `project`: absent when it is about those for all projects. */
export type KnowledgeEvent = { type: 'knowledge.changed'; project?: string };
