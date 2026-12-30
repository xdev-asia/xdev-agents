# Set-up, checks and models Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new agent finds a ready worktree, a merge shows whether the checks passed for its commit, and each Claude agent can have a model.

**Architecture:** `ProjectCommands` keeps two lists for each project. `CommandRuns` is the only part that starts, ends and remembers programs. `DaemonAgents` asks it for the set-up before the CLI opens; `WorktreeChanges` asks it for the checks and says what a result is worth. The page hears of both through `agent.changed`.

**Tech Stack:** What is there: Node.js 22 or later, TypeScript, git, React 19 with `@xdev-asia/ui`, `node --test`. No new dependency.

**Spec:** [2026-12-29-trusted-merge-design.md](2026-12-29-trusted-merge-design.md)

## Global Constraints

- At most 20 commands in a list, 1,000 characters each, 4 runs at once, 30 minutes for a command, 200,000 characters of output for a run.
- Checks of one project one after the other. Nothing runs in a project that is not trusted, looked at when its turn comes.
- `CI=1` unless it is set. No input. `XDEV_AGENTS_PROJECT` is the folder of the project. No variable of an account.
- No key goes to a terminal. A command and everything it started end together.
- Output: file 0600, folder 0700, shown as text.
- A model: at most 100 characters, begins with a letter or a digit, no spaces. Only for Claude Code.
- An agent without `model` and `setup` starts as before.
- A commit is made only when the owner asks, so the steps have none.

## Review Focus

1. The agent is removed, stopped or loses its account or trust while its set-up runs or waits. Nothing starts afterwards. (Task 3)
2. The daemon ends or crashes in the middle of a run: no program stays, and the run is shown as stopped. (Task 2, 3)
3. A message is on its way, or a person types, when the checks begin or while they run. (Task 4)
4. A command that never ends, writes without end, leaves a program behind or ignores the signal. (Task 2)
5. `commands.json` cannot be read: no agent starts as if there were no set-up, and no merge looks as if there were no checks. (Task 3, 4)

## Files

| File | Has |
| --- | --- |
| `src/daemon/project-commands.ts` | `ProjectCommands`: `of(path)`, `set(path, lists)`, `forget(path)` |
| `src/daemon/command-runs.ts` | `CommandRuns`, `commandEnvironment`, `plainOutput` |
| `src/daemon/agent-types.ts` | `CommandRun`, `RunCommand`, `AgentChecks`, the limits, the new fields |
| `src/web/runs-view.ts` | The words for runs, checks, models and the question before a merge |
| `src/web/RunParts.tsx` | The dialogs for the commands and the output, the list of a run |

## Task 1: A model for each agent

**Interfaces:** `Agent.model?: string`; `PublicAgent.modelUsed?: string`; `Observed.model?: string`; `add` takes `model`, `change` takes `model: string | null`.

- [x] Tests in `daemon-agents`: `--model opus` stands in the start and after a stop; without one it is missing; refused for `-x`, `a b`, 101 characters and for Codex; `null` takes it away; an agent in the file with a bad model is not read.
- [x] Tests in `daemon-agent-event`, `daemon-agent-state`: `model` of `Stop` and `StopFailure` is written, read and kept until the next one.
- [x] Code in `agents.ts`, `agent-types.ts`, `agent-state.ts`, `media/agent-event.cjs`.

## Task 2: The commands and their runs

**Interfaces:**
`ProjectCommands.of(path): { setup: string[]; checks: string[] }`, throws 409 for a file that cannot be read.
`CommandRuns.run({ agent, kind, folder, commands, project, alone?, tip?, begin? }): Promise<CommandRun>` resolves at the end and throws only when the agent has a run already.
`last(agent, kind)`, `output(agent, kind)`, `busy(agent)`, `stop(agent)`, `forget(agent)`, `dispose()`, `onChange(agent)`.

- [x] Tests `project-commands`: kept, limits, control characters, not trusted, gone with the project, bad file.
- [x] Tests `command-runs` with real programs: order and first failure; code, time, output, colours and `\r` gone; no input, `CI`, `XDEV_AGENTS_PROJECT`, no key of an account; four at once and `alone`; stop, time limit and a program that ignores the signal end the whole group; a leftover of a command that passed; output cut; kept and read by the next one; a run that was open is `stopped`; `begin` that refuses.
- [x] Code, `projects.ts` (`commands`, `view`, `remove`), route `/api/projects/commands`.

## Task 3: Set-up

**Interfaces:** `Agent.setup?: 'due' | 'done'`; `PublicAgent.setup?: CommandRun`; `start` takes `anyway: true`; `setUp({ agent })`.

- [x] Tests `daemon-agents`: the first start waits and then opens; the second runs none; a failure starts nothing, **anyway** and a second start do; stop, remove, no trust, no account in between; `setUp` of a stopped agent does not start it; no worktree, none; an unreadable file refuses the start; a new daemon shows a stopped set-up.
- [x] Code in `agents.ts`, `agent-parts.ts`, `agent-tools.ts`, routes `/api/agents/setup` and `/api/agents/output`.

## Task 4: Checks

**Interfaces:** `AgentSender.pause(agent): boolean`, `resume(agent)`; `Hold` gets `'checks'`; `WorktreeChanges.check({ agent })`, `stopChecks({ agent })`, `event(agent, event)`; `AgentChanges.behind?: number`, `checks?: AgentChecks`.

- [x] Tests `daemon-agent-send`: paused, no key goes out and **Send now** does not help; resumed, the message goes; not paused while one is on its way.
- [x] Tests `agent-changes`: refused while it works, with uncommitted work, without commands or trust; counts only for its commit and its commands; an event, a changed file or a commit in between; behind; the same tree after the merge.
- [x] Code in `agent-changes.ts`, `agent-send.ts`, `agent-parts.ts`, routes `/api/agents/checks` and `/api/agents/checks/stop`.

## Task 5: The page

- [x] Tests `web-runs` for the words and, with the stand-in, for each dialog and state.
- [x] `ProjectsPage` (**Commands…**), `AgentDialogs` (**Model**, set-up hint), `AgentParts`, `AgentsPage`, `AgentView`, `ChangesPane`, `notifications.ts`.
- [x] Audit of XDev UI, 360 px and 1280 px, keyboard.

## Task 6: Proof

- [x] `e2e/run-checks-web.cjs`: the real daemon in Chrome, from a project with commands to the merge.
- [x] `e2e/run-real-claude.cjs`: the model that the real Claude Code asks for.
- [x] Suite, types, desktop tests, all browser runs, review, `CHANGELOG`, `README`, guide.
