# xDev Agents design, part 1: one app for every agent, and tasks given to accounts

Status: approved by the owner on 2026-12-29, with the recommended answer to each of the three questions at its end. The same day the owner decided that it is an app of its own, with its own repository and nothing of VS Code in it; this text is the spec changed for that. The code plan is `docs/specs/2026-12-29-agents-app-plan.md`.

Asked for: an app like [amux](https://github.com/mixpeek/amux) in which one leader account gives tasks to several accounts; an SDLC workflow is not needed for it.

**Measured** marks what was tried on 2026-12-29 with Claude Code 2.1.358 on Linux. **[Inference]** marks what was neither read nor tried.

## Goal

A person opens one app, sees every agent and what it does, gives it a task, and answers it. A leader agent can give out tasks too. No editor is needed at any point.

## The app

A daemon on the person's computer, a page in the browser, and a desktop app that shows the same page. The command is `xdev-agents`, the data folder `~/.xdev-agents`, the ports 8840 (page) and 8841 (terminals), both on the loopback address only.

The code begins with what xDev AI's daemon has and an app like this needs: the terminal host, which keeps terminals running while the page and the daemon stop, the accounts with their quota, the sign-in of the page, projects with their trust, settings, and the start with the computer. That is about 33 of its 117 files. They are copied from `xdev-asia/vscode-ai-sdlc` at `fcbe302` (Apache-2.0, the same owner), cleaned of what only VS Code, Squad and the SDLC workflow need, and go their own way from then on.

| Way | Verdict |
| --- | --- |
| (A) A repository of its own that begins with those files | **Chosen by the owner.** The app stays small and has its own releases. The cost: a repair of a shared part has to be made in both |
| (B) A page inside xDev AI | Turned down by the owner: it stays tied to the extension |
| (C) A fork of amux | Turned down: MIT with the Commons Clause, which does not allow selling it; more than 5,500 files in Rust; its documents name macOS and Linux only |

Ideas are taken from amux, no code, text or pictures.

### Accounts

- An account is a name, a CLI and the folder with its sign-in. **New account** makes a folder of its own and opens the CLI's sign-in in a terminal.
- **Use a sign-in of this computer** links a folder that exists, such as `~/.claude`, so nobody has to sign in twice. The folder is used in place: nothing in it is copied, and removing the account does not delete it.
- The accounts of xDev AI in VS Code are not read or changed.

## Non-goals of part 1

- Use from a phone or another computer. That is part 2, after a security review: whoever reaches this page controls the computer.
- Schedules, and going on by itself when a usage limit resets (part 3). Messages between agents (part 4).
- Merge, push and deploy by the app for these agents.
- Agents on another computer.
- Workflows with stages and gates, a plan that needs approval, and anything of an editor.

## Design

### 1. An agent

An agent is a name, an account, a project, a folder and the id of its CLI session. It is kept in `<data>/state/agents.json`, without tokens.

- It runs as a terminal of the daemon, so the person can open it, watch it and type in it. It keeps running when the page or the daemon stops.
- **Start** after a stop or a restart of the computer opens the same Claude conversation with `--resume`.
- **Folder:** in a git repository a new agent gets a worktree of its own on the branch `xdev/agent/<name>`, so two agents do not write to the same files. The person can choose the project's folder instead.
- **Permissions:** the CLI asks as usual, except for the app's own six tools (part 5), which the settings file of each agent allows (decided by the owner on 2026-12-29): an agent that reports the end of its task would otherwise wait for the person. The bypass mode of the CLI can be chosen, under two conditions: a trusted project and a yes in a dialog.
- **Remove** closes the terminal. A worktree with changes or commits of its own is kept, and the page says where it is.

### 2. What an agent is doing

| State | Set by (Claude Code hook) |
| --- | --- |
| **Working** | `UserPromptSubmit`; `PostToolUse` after a permission |
| **Needs you** | `PermissionRequest`, or `Notification` of type `permission_prompt` or `elicitation_dialog` |
| **Idle** | `SessionStart`, `Stop`, `Interrupt` (a person pressed Escape or said no; no `Stop` comes then) |
| **Limit reached** | `StopFailure` for a rate limit, with the reset time from the account's quota |
| **Stopped** | `SessionEnd`, or the terminal ended |

- The hooks come in a file that `--settings` names, together with the status line that reads the quota. **Measured:** they ran beside a hook of the project's own settings, and each event above except the rate limit and the elicitation came. `PermissionRequest` was in the file 16 to 23 ms after the dialog was on the screen (four runs); the notification came 6 s later. Escape in a dialog and during work gave `Interrupt` only (three runs).
- The hook writes one line per event to a file of the agent in the data folder and ends. It is not an HTTP call, because agents go on while the daemon is stopped; the daemon reads the file when it starts. The file is readable by its owner only and is cut at 1 MB.
- When a project turns off hooks, or no event comes within 15 s after a start, the page says "State unknown" and shows the last output time.
- **Codex and Gemini CLI:** agents can be started and opened. Their state is "Output 3 s ago", from the terminal's activity. They get no automatic tasks in part 1.

### 3. Tasks

A task has a title, a text of up to 8,000 characters, a project, an agent or none, who made it, and a state. It is kept in `<data>/state/tasks.json`.

| Column | Meaning |
| --- | --- |
| To do | Not started. With an agent it waits its turn |
| Doing | The agent works on it |
| Needs you | The agent asked something, or its state is "Needs you" or "Limit reached" |
| To check | The turn ended. The card shows the agent's last message |
| Done | A person, or the leader that made the task, closed it |

- When an agent is idle and has no task in Doing or Needs you, it gets its next task from To do. A task in To check does not hold the next one back.
- A turn that ends is never "Done" by itself: the agent may have stopped halfway or asked a question in its text. The agent can say so with `xdev_task_report` (`done` or `blocked`, with a sentence); without it the card goes to To check.
- **Reply** on a card sends a message to the same agent and moves the card back to Doing.

### 4. Sending a message into a session

The daemon types the text as a paste and presses Enter. **Measured:** a text of two lines arrived as one message, and a message sent while the agent worked was taken too.

**The danger:** in a permission dialog Enter means yes. **Measured:** one Enter approved the `Write` that waited. A paste of digits and a new line without Enter answered nothing (three runs), but it stayed in the input field and was sent in front of the next message. So:

1. The daemon sends only when the agent is Idle, and looks at the state again between the paste and the Enter, at least 150 ms after the paste. When the state changed, it does not press Enter, and the card says that the text may stand in the input field.
2. A message for a working agent waits, is shown as waiting, and goes out when the turn ends.
3. It is never sent in the states Needs you, Limit reached, Stopped or unknown.
4. It waits while a person types in that terminal: after a key of theirs, until the next `UserPromptSubmit`, or until they press **Send now** on the card. Otherwise their half-written text would be sent with it. Text of its own that the daemon left in the field counts the same way. The answer to a permission dialog is no such text (decided by the owner on 2026-12-29): when one key was pressed in the dialog, or Enter was the last one, nothing waits for it.
5. The message counts as delivered when `UserPromptSubmit` comes with the same text. Without it after 10 s the card says "Not delivered" and nothing is sent again by itself.

The answer to a permission is given by the person in the terminal, which the card opens. Buttons for it are not in part 1.

### 5. The leader

Any Claude agent can be marked **Leader**. It then may use these tools; other agents get only the last one and their own task.

| Tool | Does |
| --- | --- |
| `xdev_agents_list` | Name, account name, state, current task and highest quota use of each agent of the project |
| `xdev_tasks_list` | The tasks of the project with their states and reports |
| `xdev_task_add` | A task, for an agent or for none |
| `xdev_task_reply` | A message on a task that the leader made |
| `xdev_task_close` | Done, or dropped, for a task that the leader made |
| `xdev_task_report` | `done` or `blocked` on the caller's own task |

- The daemon serves them on a loopback port of its own, for all projects, and passes them with `--mcp-config`. The project's files are not changed.
- Each agent has its own token, so a call is known by its agent. **[Inference]** This keeps honest agents apart, not hostile ones: all of them run as the same user of the computer.
- A leader cannot make or remove agents, change accounts or settings, or answer a permission.
- Against loops: at most 20 open tasks made by leaders in a project, and a leader cannot give a task to itself. The next one is refused with the reason.
- A task from a leader shows "from <name>". Its text is another agent's words, and the receiving agent is told so.

### 6. The page

```text
Agents                                    [New agent] [New task]
Needs you (1)
  backend    Needs you · 2 min   Allow "npm install"?      [Open]
Working (2)
  leader     Working · 40 s      Split the checkout work   [Open]
  web        Working · 3 min     Checkout page             [Open]
Idle (1)
  docs       Idle                2 tasks to check          [Open]
```

- Each row has the account, its quota, the project and the branch. Agents that need the person come first, and the page's title starts with their number.
- **Open** shows the terminal, a message field and the agent's tasks side by side; on a narrow window one below the other.
- **Tasks** is the second tab: the five columns, for one project or for all.
- The other pages are **Accounts**, **Projects** and **Settings**. A plain terminal of an account can still be opened from Accounts.
- The layout works from a width of 360 px on, so that part 2 is about access only.

## Order of the whole

| Part | Scope |
| --- | --- |
| 1 | This spec |
| 2 | The phone: a public `https` address after a security review, and a push notification when an agent needs the person |
| 3 | Go on after a usage limit resets; tasks on a schedule |
| 4 | Messages between agents |

Not planned: an app for the App Store, a hosted service, a CRM, email.

## Files

- From xDev AI, cleaned: `src/daemon/` (terminals, terminal host and its protocol, accounts, sign-in, projects, settings, service, web sockets, HTTP), `src/` (account usage, quota slots, terminal launch, profiles and restore), `media/claude-quota.cjs`, `src/web/` (the shell of the page, Accounts, Projects, Settings, the terminal view), and their tests.
- New: `src/daemon/agents.ts`, `agent-state.ts`, `agent-send.ts`, `agent-tasks.ts`, `agent-tools.ts`, `worktrees.ts`, `media/agent-event.cjs`, `src/web/AgentsPage.tsx`, `src/web/TasksTab.tsx`, `desktop/`.

## Acceptance checks

`npm test` and the browser suite pass, on Linux and in the CI on Windows and macOS, with tests that show:

1. An agent is made, started, stopped and started again with the same conversation, also after the daemon and the terminal host were stopped.
2. Two agents in one repository have their own worktrees. Removing one with changes keeps its files.
3. Each hook event gives the state of the table in part 2, also for events written while the daemon was stopped. A project that turns off hooks shows "State unknown".
4. A task goes to an idle agent, and the next one after it ended. A turn without a report ends in To check, not in Done.
5. No key reaches a terminal in the states Needs you, Limit reached, Stopped or unknown, also when a permission dialog opens between the paste and the Enter.
6. A message without `UserPromptSubmit` is shown as not delivered and is not sent twice. A message waits while a person has unsent text in the terminal.
7. A leader gives tasks to two agents on two accounts. An agent that is not a leader is refused, and so is the 21st open task.
8. A token of one agent cannot report on another agent's task. A wrong token gets 401.
9. Texts of tasks, reports and events are shown as text, never as HTML.
10. The page works at 360 px and at 1280 px, with the keyboard alone.
11. A linked sign-in folder is used in place and is still there after its account was removed.
12. Apart from `NOTICE`, nothing in the package names `vscode`, Squad or the SDLC workflow, and the app runs on a computer without VS Code and beside a running xDev AI daemon.

By hand, once: the real Claude Code, one leader and two agents in a temporary project, from one sentence to the leader up to all tasks in Done, with the time, the cost and every stop written down in the pull request.

## Risks

- **Hooks change with Claude Code.** The states depend on event names of another product. A test reads a recorded run, and "State unknown" is the fallback.
- **An agent that starts to work by itself** between the look at the state and the Enter. The second look makes the gap as short as the time a hook needs to report (about 20 ms on the computer where it was measured, longer on a busy one), and does not close it.
- **Several agents on one account** use up its quota faster. The row shows the quota; nothing is held back in part 1.
- **Work stays on branches** until the person or the agent merges it. Part 1 shows the branch and does not merge.

## Questions, answered on 2026-12-29 as recommended

1. **A worktree for each new agent in a git repository?** Recommended: yes. Agents in one folder overwrite each other's work. The cost: dependencies have to be installed in each.
2. **Does the next task start by itself while the last one waits in To check?** Recommended: yes. Otherwise the person is the brake. The next task may then build on work that was not checked.
3. **May a leader give out tasks without a question to the person?** Recommended: yes, since the person marks the leader, and the limit of 20 open tasks holds.
