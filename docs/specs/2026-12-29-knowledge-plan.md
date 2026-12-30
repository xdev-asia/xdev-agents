# Shared memory (phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agents of several accounts on one project share memories that the person accepted, and find, read and propose them.

**Architecture:** One class in the daemon, `SharedMemory`, holds all memories in memory and is the only writer of `<data>/knowledge/`. Each change is a synchronous write of one file, so callers cannot get between; the commit into the git history of the folder follows in a queue. A `SessionStart` hook prints a text that the daemon wrote for the agent. The page and the tools use the same class.

**Tech Stack:** What is there: Node.js 22 or later, TypeScript, git, React 19 with `@xdev-asia/ui`, `node --test`. No new dependency.

**Spec:** [2026-12-29-knowledge-srs.md](2026-12-29-knowledge-srs.md)

## Global Constraints

- The start text has at most 8,000 characters. A memory: name at most 64, description 200, text 4,000 characters. At most 500 memories of a project and 20 waiting proposals of an agent.
- A proposal is given to no other agent before the person accepted it, unless the project says otherwise. Then it is marked "not checked".
- The writer is what the token of the call says.
- Files 0600, folders 0700. Links are not followed. A file name comes only from `slug()`.
- Nothing of a refused text is logged.
- When the memory fails, an agent still starts.
- Agents whose account takes no part are started as before, with the same settings file.
- A commit is made only when the owner asks, so the steps have none.

## Review Focus

1. Two agents propose the same new name: the second accept must not overwrite the first without the person seeing it. (Task 2)
2. `/clear` and a compaction in a session that runs: the agent gets the whole text again, as it is now. (Task 3)
3. A file in the folder that was edited by hand and cannot be read: it is named on the page and all others go on. (Task 1)
4. git is missing, or the person's git signs commits or changes line ends: memories are kept, and only the history may be missing. (Task 1)
5. A project is removed and added again, also with a slash at its end: its memory is there. (Task 2)

## Files

| File | Has |
| --- | --- |
| `src/daemon/memory-types.ts` | Shapes and limits, shared with the page |
| `src/daemon/memory-file.ts` | `readMemory`, `writeMemory`, `slug`, `versionOf` |
| `src/daemon/memory-text.ts` | `fold`, `searchMemories`, `similar`, `secretIn`, `startText`, `changedText` |
| `src/daemon/memory-history.ts` | The git repository of a memory folder: `keep`, `revisions`, `forget` |
| `src/daemon/shared-memory.ts` | `SharedMemory`: who takes part, proposals, judging, what each agent was told |
| `media/agent-memory.cjs` | The hook that prints the start text |
| `src/daemon/agent-tools.ts` | Three more tools |
| `src/daemon/agent-settings.ts`, `agent-parts.ts`, `agent-tasks.ts`, `http.ts`, `main.ts` | The wiring |
| `src/web/KnowledgePage.tsx`, `src/web/knowledge-view.ts`, `src/web/KnowledgeDialogs.tsx` | The page |

### Task 1: The file of a memory and its history

**Interfaces, produced:**

- `slug(name: string): string` — `Hoàn tiền: cách làm` gives `hoan-tien-cach-lam`; at most 64 characters; never a name that Windows keeps for devices; `''` when nothing is left.
- `writeMemory(memory: Memory): string`, `readMemory(text: string, name: string): Memory | undefined`
- `versionOf(memory: Pick<Memory, 'description' | 'type' | 'text' | 'state'>): string` — 12 hexadecimal characters.
- `class MemoryHistory { constructor(run: RunGit, folder: string); keep(what: string, by: string): Promise<void>; revisions(name: string): Promise<Revision[]>; forget(name: string): Promise<void> }`

- [x] `test/memory-file.test.cjs`: what is written is read back, with `---`, quotes, colons, a line that begins with `#`, and Vietnamese; a file of Claude Code (plain scalars, `metadata:`) is read; one without a head is `undefined`.
- [x] `test/memory-history.test.cjs`: three changes give three revisions, the newest first, with who and the text; `forget` leaves no object with the text (`git cat-file --batch-all-objects`) and keeps the revisions of the others; the person's `commit.gpgSign=true` and `core.autocrlf=true` change nothing; without git `keep` fails with a `GitFailure`.

### Task 2: The rules

**Interfaces, produced:** `class SharedMemory` with

- for the page: `overview()`, `project(path)`, `settings(body)`, `save(body)`, `judge(body)`, `retire(body)`, `delete(body)`, `history(body)`, `found(body)`, `connect(body)`
- for agents: `takesPart(agent: Agent): boolean`, `search(agent, words)`, `read(agent, id)`, `remember(agent, input)`
- for the start: `launch(agent): string | undefined` (the file for the hook), `news(agentId): string | undefined`, `forget(agentId)`
- `onChange: ((project?: string) => void) | undefined`

- [x] `test/shared-memory.test.cjs`, a test for each: MEM-1 to MEM-13, AGT-1 to AGT-3, AGT-7, AGT-9, SEC-3, SEC-4, SEC-6, NFR-2 (32 agents propose, the person accepts all, 32 memories after a new start), NFR-3 (a leftover `.tmp` is ignored), NFR-4 (a folder that cannot be read), NFR-5 (500 memories of 4,000 characters: start text at most 8,000 characters, search under 200 ms).

### Task 3: What an agent gets

- `agentSettings` takes `memory?: true`: `autoMemoryEnabled: false`, and a second `SessionStart` handler that is waited for (`timeout: 10`). Files `agent-settings-memory.json` and `agent-settings-memory-quota.json`.
- `media/agent-memory.cjs` reads the source from its input and the file from `XDEV_AGENTS_MEMORY_FILE`, `{full, changed, told}`: prints `changed` for `resume`, else `full`, as `additionalContext`, then writes `told` to `<file>.told`. It prints nothing when anything fails, and ends with 0.
- [x] `test/daemon-agent-memory.test.cjs`: the hook with `startup`, `resume`, `clear`, `compact`, no file, a bad file; the settings with and without; tools listed only for those that take part; an agent of the wired daemon gets the files, one of another account does not.

### Task 4: The page

- [x] `test/web-knowledge.test.cjs`: off, empty, waiting, stale, several at once, correct, refuse, retire, delete, bring back, search, a memory for all projects, the number in the navigation, one notification for the first one, texts of agents as text.

### Task 5: The limit of terminals

- `terminals.limit` in `settingSchemas` (1 to 1,000, default 32), sent with the control request `settings` at each connection and after each change. The refusal names the setting.
- [x] Tests in `daemon-settings` and `daemon-terminals`, there with a real pty host.

### Task 6: All of it

- [x] A browser run of the page with a daemon and the stand-in for Claude Code: two accounts, one proposes, the person accepts, the other finds it.
- [x] The real Claude Code against the local stand-in for its API: the start text arrives, its own memory is off.
- [x] Guide, README, CHANGELOG, a review, and all checks.
