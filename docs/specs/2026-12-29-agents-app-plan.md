# xDev Agents, part 1: plan

Spec: `docs/specs/2026-12-29-agents-app-design.md`. Branch: `feat/part-1`. Each step begins with a test that fails (step 1: with the copied tests), and ends with a commit, `npm test` green and the types clean.

## Shapes

```ts
type AgentState = 'working' | 'needs' | 'idle' | 'limit' | 'stopped' | 'unknown';
interface Agent {
  id: string; name: string; account: string; project: string; folder: string;
  worktree?: { repo: string; path: string; branch: string; base: string };
  leader: boolean; bypass: boolean; sessionId?: string; terminal?: string; createdAt: number;
}
type TaskColumn = 'todo' | 'doing' | 'needs' | 'check' | 'done';
interface AgentTask {
  id: string; project: string; title: string; text: string; agent?: string;
  by: { kind: 'person' } | { kind: 'agent'; id: string; name: string };
  column: TaskColumn; report?: { kind: 'done' | 'blocked' | 'last'; text: string; at: number };
  messages: { id: string; text: string; at: number; state: 'waiting' | 'sent' | 'delivered' | 'notDelivered' | 'withheld' }[];
  createdAt: number; changedAt: number; dropped?: true;
}
```

`/api/agents` and `/api/tasks` answer with these shapes without `sessionId`; the page gets `agent.changed` and `task.changed` on the `events` channel of `/ws`.

## Steps

| Step | What | Acceptance checks |
| --- | --- | --- |
| 1 | **The base.** Copy the files of the spec's first list with their tests from `vscode-ai-sdlc` at `fcbe302`; take out `Host`, the views, Squad, the workflow, the operations web and the VS Code paths; new names, ports, data folder and command; `package.json` with only what is used; build, types and tests run | 12 |
| 2 | **States.** The hook writes a line per event; a pure function turns lines into a state. Recorded runs are the fixtures | 3 |
| 3 | **Agents.** Make, start, stop, resume, remove; the settings file with the hooks and the status line; the reader of the event files; linked sign-in folders | 1, 3, 11 |
| 4 | **Worktrees.** A branch `xdev/agent/<name>` for each agent; one with changes or commits is kept | 2 |
| 5 | **Sending.** The five rules of part 4 of the spec, on a stand-in terminal that has a dialog; the terminal host reports that a person typed | 5, 6 |
| 6 | **Tasks.** The store, the columns, the next task of an idle agent, replies | 4 |
| 7 | **Leader.** A loopback port with a token for each agent; the six tools; the limits | 7, 8 |
| 8 | **The page.** Agents, one agent with terminal, message field and tasks, the board, the narrow layout | 9, 10 |
| 9 | **The desktop app** (Electron) for Linux, Windows and macOS, and the CI on GitHub for the three systems | 12 |
| 10 | **Documents and the run by hand** | by hand |

A review by an agent that did not write the code comes after step 8, for the engine and for the page. Its findings are repaired before the first merge into `main`.

## Working side by side

After step 1 the parts of steps 2 to 9 are written at the same time, each in a worktree and on a branch `work/<part>` of its own, against the interfaces of `src/daemon/agent-types.ts`. They are put on `feat/part-1` one by one, with all tests run after each.

| Route | Body | Answer |
| --- | --- | --- |
| `GET /api/agents` | | `{agents}` |
| `POST /api/agents/add` | `{name, account, project, worktree?, leader?, bypass?}` | `{agent}` |
| `POST /api/agents/start`, `/stop` | `{agent}` | `{agent}` |
| `POST /api/agents/change` | `{agent, name?, leader?}` | `{agent}` |
| `POST /api/agents/remove` | `{agent}` | `{removed, kept?}` |
| `POST /api/agents/send-now` | `{agent}` | `{agent}` |
| `GET /api/tasks` | | `{tasks}` |
| `POST /api/tasks/add` | `{project, title, text, agent?}` | `{task}` |
| `POST /api/tasks/assign` | `{task, agent}` | `{task}` |
| `POST /api/tasks/reply` | `{task, text}` | `{task}` |
| `POST /api/tasks/close` | `{task, dropped?}` | `{task}` |
| `POST /api/accounts/link` | `{provider, name, path}` | the account, with `linked: true` |

The message field of an agent replies on its task in Doing, Needs you or To check, the newest first; without one it makes a task whose title is the first line.

## Choices made here

| # | Question | Choice | Instead of |
| --- | --- | --- | --- |
| 1 | How an event reaches the daemon | A line in `<data>/state/agent-events/<agent>.jsonl`, mode 0600, appended in one write | An HTTP hook: agents go on while the daemon is stopped, and the events would be lost |
| 2 | Order of events | The time in the line, then the position in the file. The hook is async for all events except `PermissionRequest`, which is written before the dialog can be answered by the daemon | All async |
| 3 | What an event line holds | Time, event, type, tool name, session id, the first 200 characters of the prompt with a hash of the whole, the last message up to 8,000 characters | The whole input of the hook |
| 4 | "Delivered" | The hash of the text equals the hash in `UserPromptSubmit` | Comparing the visible text |
| 5 | A person types | The terminal host sends `typed` at most once a second for input of a tab. A host that does not know the event is treated as if a person typed: messages wait for **Send now** | A new protocol number, which would end the open terminals at an update |
| 6 | Text left in the field by the daemon | The agent is held until a prompt of the person sends it, or until they press **Send now**. An interrupt does not end it: the text still stands there | Deleting the text with keys, which may delete a person's text |
| 7 | Codex and Gemini agents | They have no state but the last output, and a task given to them is refused with the reason | Sending without knowing the state |
| 8 | Permission mode of a new agent | Normal, or bypass after a yes in a trusted project | A third mode |
| 9 | A project that is not trusted | Its agents cannot be started | Starting them without hooks |
| 10 | Where the tools listen | One loopback port for all agents, a free one at each start, given in the file of `--mcp-config` (mode 0600) that is written at each start of an agent. After a restart of the daemon it takes the same port again when that is free; otherwise the page says which agents have to be started again to reach the tools | A setting for the port |
| 11 | Limits | 100 agents, 1,000 tasks for each project (the oldest done ones go first), 20 open tasks of leaders for each project | None |
| 12 | Language and tools | TypeScript, Node.js 22 or newer, React and `@xdev-asia/ui`, xterm.js, node-pty, as the copied files use them | A rewrite in another language: it would throw the tested terminal host away |
| 13 | Name | `xdev-agents` is a working name; it stands in one file of constants and in `package.json` | A name in many places |
| 14 | Texts of the page | English, as in the copied pages | Vietnamese first |
