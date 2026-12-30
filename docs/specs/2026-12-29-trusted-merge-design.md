# xDev Agents design: from a task to a merge you can trust

Status: approved by the owner on 2026-12-29, with the recommended answer to each of the four questions. The plan is [2026-12-29-trusted-merge-plan.md](2026-12-29-trusted-merge-plan.md).

Asked for by the owner on 2026-12-29: set-up commands for a worktree, checks before the merge, and a model for each agent. They are rows 1, 2 and 4 of [what is missing](2026-12-29-replace-xdev-ai.md).

**Measured** marks what was tried on 2026-12-29 on Linux with Claude Code 2.1.358 and git 2.53. For the models the API was a stand-in on this computer, and Claude Code ran with `--print`, not with its screen. `e2e/run-real-claude.cjs` later tried the model with the screen too. **[Inference]** and **[Unverified]** mark what was not tried.

## Goal

1. A new agent finds a worktree that is ready to work in.
2. Before a merge you see whether the checks of the project pass, for exactly the commit that is merged.
3. An easy task runs on a cheap model and a hard one on a strong model, under one account.

## Today

| | What happens |
| --- | --- |
| Set-up | A new worktree has the files of git and those of `.worktreeinclude`. There is no `node_modules`: the agent installs it when it thinks of it |
| Checks | The pane **Changes** shows what changed. Whether the tests pass, only the report of the agent says |
| Model | That of the account. `/model` in the terminal of one agent also [becomes the default](https://code.claude.com/docs/en/model-config.md) for new conversations of its account, and so for its other agents |

## Approaches

**Where the commands are kept**

| Way | Verdict |
| --- | --- |
| (A) In the data folder of this app. You type them on the page, for each project | **Recommended.** What runs is what you wrote, and the settings have the same rule: no file of a project names a program to start. An agent has no tool to change it; it runs as you, so one in bad faith could still edit the file. Conductor [does it this way too](https://www.conductor.build/docs/core/scripts). The cost: another computer needs them typed again |
| (B) A file in the repository | Shared with a team. But an agent can change it in its branch, and each change would need your yes again, as xDev AI does it |
| (C) Read from `package.json` and lock files | Nothing to type. But a guess would run on its own |

**How they run**

| Way | Verdict |
| --- | --- |
| (A) As programs of the daemon, with their output kept | **Recommended.** The exit code decides, and nobody has to watch |
| (B) In a terminal | You could type in it. But it takes a place of `terminals.limit`, and its output does not pass the daemon today |
| (C) By the agent, from a message | It costs tokens, and the agent would again report on its own work |

## Design

### 1. The commands of a project

**Projects** has **Commands…** in each row:

```text
Commands of shop

Set-up, once in each new worktree        Checks, before a merge
┌──────────────────────────────┐        ┌──────────────────────────────┐
│ npm ci                       │        │ npm run types                │
│                              │        │ npm test                     │
└──────────────────────────────┘        └──────────────────────────────┘
One command on each line. They run one after the other, on this computer,
without asking. The first one that fails ends the run.
Checks run code that the agents wrote.
                                                    [Cancel] [Save]
```

- They can be set only in a trusted project, and trust is looked at again before each run. Removing the project removes them.
- Each line goes to `/bin/sh`, on Windows to `cmd.exe`. So `cd web && npm ci` works.
- They run in the folder that the agent works in. `XDEV_AGENTS_PROJECT` has the folder of the project, for one that copies something from there.
- Nothing can ask: there is no input, and `CI=1` is set unless it has a value. The variables with keys and sign-ins of the three CLIs are taken away, as they are for agents.
- At most 20 commands in a list and 1,000 characters in each.

### 2. Set-up

It runs at the first start of an agent with a new worktree: after the files of `.worktreeinclude` are there, before the CLI opens.

| Moment | The list shows | You can |
| --- | --- | --- |
| It runs | **Getting ready** · `npm ci` · 40 s | Show output, Stop |
| All passed | The agent starts by itself and gets its task | |
| One failed | **Needs you** · `npm ci` ended with code 1, with a notification | Show output, Try again, Start anyway |
| The daemon or you stopped it | **Stopped** · The set-up was stopped | Start, which runs it again |

- **Try again** begins with the first command, so each must be able to run twice.
- An agent that failed does not start by itself: it would use its quota to find out what is missing.
- After it passed it does not run again. **Run set-up again…** is in the menu of a stopped agent, also for one that was made before the commands were.
- An agent that works in the folder of the project gets no set-up: that folder is yours.
- A leader sees in `xdev_agents_list` that an agent is getting ready or that its set-up failed.

### 3. Checks

They stand in the pane **Changes**, above the merge:

```text
3 files  +120 −14                                      [Refresh]
Checks for 4f2a91c                        [Run checks] [Set checks…]
  ✓ npm run types                                 6 s
  ✗ npm test            code 1                   21 s  [Show output]
                                             [Ask to fix]
[Merge into main]
```

**What a result is worth**

- It belongs to one commit. When the agent makes another one, the result says that it is of an older commit, and counts no more.
- They run only when the agent is idle or stopped and everything is committed, as for a merge.
- While they run, messages for this agent wait, and they do not begin while one is on its way. No key goes to its terminal.
- When the agent worked meanwhile, or files that git knows were changed, the result is shown and does not count.
- They test the branch of the agent, not the merge. When the project has newer commits, the pane says so: "main has 3 commits that backend does not have", with **Ask to bring in main**. When it has none, the merge has exactly the files that were checked. **Measured:** both had the same tree.

**What it means for the merge.** You decide; the question says what is known:

| Checks | The question before the merge |
| --- | --- |
| None are set | As today |
| Passed, and the branch has all of `main` | "2 checks passed for this commit." |
| Passed, and `main` went on | "The checks passed without 3 newer commits of main." When it goes on after the question, the merge is refused and the list is read again |
| Not run for this commit, still running, or do not count | "The checks did not run for this commit.", with **Merge anyway** |
| One failed | "`npm test` failed.", with **Merge anyway** |

- **Ask to fix** sends the command and the end of its output to the agent, as an ordinary reply.
- They begin when you press the button. **They run code that the agent wrote**, such as a test or a script in `package.json`, without the question that the CLI would ask. The dialog **Commands…** says so.

### 4. Runs, for both

- At most 4 at once in the whole app; the others wait and say so. The checks of one project run one after the other, because tests often take a fixed port.
- A command ends after 30 minutes, or with **Stop**, together with every program it started. **Measured:** ending only the shell left its command running, and ending its process group did not.
- The daemon ends them when it stops. A run that a crash left open is shown as stopped.
- Of each agent the last set-up and the last checks are kept, with the last 200,000 characters of output, in the data folder, readable by you only. Output can hold secrets. It is deleted with the agent, and shown as text, never as HTML.
- Removing an agent ends its run first.

### 5. A model for each agent

**New agent** gets a field **Model**, and the menu of an agent gets **Model…**. It is for Claude Code.

| Choice | Start with |
| --- | --- |
| As the account (default) | Nothing added |
| Opus, Sonnet, Haiku, Fable | `--model opus` and so on: the newest one of that name |
| Another… | `--model <what you type>`, such as a full name |

- It is given at every start. **Measured:** `--model` wins over the settings file, over `ANTHROPIC_MODEL` and, with `--resume`, over the last model. It changes no file of settings.
- A change is used from the next start on. For an agent that runs, the dialog says so. The app does not type `/model`: that would change the account.
- **Back to "As the account" does not change a conversation that has begun.** **Measured:** without the option, `--resume` keeps the last model. The dialog says this, and to choose a model by name. `default` under **Another…** takes the default of Claude Code; **measured:** that is not the one in the settings of the account.
- The page shows the model of the last turn, so you also see one that was chosen in the terminal. **Measured:** the hooks `Stop` and `StopFailure` give it. When they do not, the page shows the choice.
- A wrong name is not refused at the start. **Measured:** the first turn ends with `model_not_found` and the text "There's an issue with the selected model". The page shows that text as it shows other errors today, and **Model…** repairs it.
- What is typed must begin with a letter or a digit, so that it cannot be read as another option, and has at most 100 characters without spaces.

## Not in it

| Left out | Because |
| --- | --- |
| A model for Codex and Gemini | Both document `--model`, and neither is installed here to try it. [Unverified] for a conversation that goes on |
| Checks that run by themselves | See question 3 |
| Checks of the merged result in a folder of its own | It would need its own set-up each time. **Ask to bring in main** gives the same answer |
| Checks for an agent without a worktree | It has no merge |
| Checks or a model chosen by a leader | First see how the checks do with a person |
| Ports and services for each worktree | Row 8 of the list |
| The effort level, commands for each agent, suggested commands | Can come later without changing this |

This changes [part 1b](2026-12-29-easier-design.md), which left a set-up script out.

## Files

| File | Change |
| --- | --- |
| `src/daemon/project-commands.ts`, new | The two lists of each project, in `<data>/commands.json` |
| `src/daemon/command-runs.ts`, new | Runs, their order, their end and their output, in `<data>/state/agent-runs/` |
| `agents.ts`, `agent-types.ts` | `model` and `setup` of an agent; the start waits for the set-up |
| `agent-changes.ts` | The checks of a commit, and how many commits the branch is behind |
| `agent-send.ts` | One more reason for messages to wait |
| `agent-state.ts`, `media/agent-event.cjs` | The model of the last turn |
| `agent-tools.ts`, `http.ts`, `main.ts`, `projects.ts` | Routes, the state for a leader, the end with the daemon and with the project |
| `src/web/` | `ProjectsPage`, `AgentDialogs`, `AgentParts`, `AgentsPage`, `AgentView`, `ChangesPane` |

An agent that was made before has no `model` and no `setup`, and starts as it does today.

## Acceptance checks

1. A new agent in a project with a set-up starts only after it passed, with `.env` there before it. Its first task arrives after that.
2. A set-up that fails starts nothing. **Try again** and **Start anyway** do what they say. The next start after a set-up that passed runs none.
3. No command runs in a project that is not trusted, also when the trust was taken away after the commands were saved.
4. **Stop**, the time limit, the removal of the agent and the end of the daemon leave no program of a run behind, on Linux, macOS and Windows.
5. A result counts only for its commit. One more commit, a turn during the run or a changed file, and it does not.
6. During the checks no key of the app reaches the terminal of the agent, also when a message was typed a moment before. Messages that waited go out afterwards.
7. Each row of the table for the merge gives its question. A merge without checks set is as it was.
8. With the project's commits in the branch, the merge has the same tree as the commit that was checked.
9. Two agents of one project have their checks one after the other. With 10 agents made at once, 4 set-ups run and 6 wait.
10. `--model` is in the start of an agent that has one and missing in the others, also after a stop. With the real Claude Code, the stand-in of the API is asked for that model.
11. A name of a model that begins with `-` or has a space is refused.
12. Output with HTML, with colours of a terminal, and longer than the limit is shown as plain text.
13. The page works at 360 px and 1280 px, with the keyboard alone.

By hand, once: a real project with a signed-in account, from the task to the merge, with a set-up and checks.

## Risks

- **Disk space.** Each worktree gets its own dependencies. They go when the agent is removed.
- **A check that changes files**, such as a snapshot that is written anew. Its result does not count, and the pane names the reason. The command has to be corrected.
- **Tests that need a fixed port** can still meet the app that you run yourself, or the tests that an agent runs. Row 8 is for that.
- **The names of the models** belong to another product. Those four are what Claude Code documents today; **Another…** takes any other.

## Questions, answered on 2026-12-29 as recommended

1. **Where are the commands kept?** Recommended: in this app, for each project. Not in the repository, where an agent could change them.
2. **May you merge when a check failed?** Recommended: yes, after a question that names it. A test can fail for a reason that has nothing to do with the work.
3. **Do the checks run by themselves when a task comes to To check?** Recommended: no, you press **Run checks**. They run code of the agent without asking. It can become a tick for each project later.
4. **Does an agent start when its set-up failed?** Recommended: no, it waits for **Try again** or **Start anyway**.
