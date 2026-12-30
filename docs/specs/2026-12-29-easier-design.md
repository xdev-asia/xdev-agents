# xDev Agents design, part 1b: easier to start, to notice and to finish

Status: approved by the owner on 2026-12-29, all five features, with a merge when the person presses the button.

Asked for on 2026-12-29: more features, simple ones that work.

**Measured** marks what was tried on 2026-12-29 on Linux with Claude Code 2.1.358 and git 2.53. **[Inference]** marks what was neither read nor tried.

## What others have

| App | Has, and part 1 has not |
| --- | --- |
| [Conductor](https://www.conductor.build/llms-full.txt) | Changes of a workspace with comments that go back to the agent; merge and pull requests; copies of ignored files such as `.env`; a setup script; checkpoints |
| [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) | Changes with comments, pull requests, a preview. Its company [closed](https://www.vibekanban.com/blog/shutdown): most users were free ones, and it found no business model |
| [Claude Squad](https://github.com/smtg-ai/claude-squad) | A tab with the changes; one key to commit and push |
| [amux](https://github.com/mixpeek/amux) | The number of agents that need the person in the menu bar; schedules; going on after a limit |
| [Claude Code](https://code.claude.com/docs/en/worktrees.md) | `.worktreeinclude`: which ignored files a new worktree gets |

Two gaps matter most. A person cannot see here what an agent changed, and has to watch the page to know that one waits. The first run with the real Claude Code showed a third: three agents stood in front of a sign-in, and the page did not say so.

## Features

### 1. Start with one form

While there is no agent, the Agents page shows one form instead of three steps on three pages: the folder of the project, what is to be done, the account, and the box "I trust the files in this folder".

- The folder is typed, or chosen with **Browse…**: a list of the folders on this computer below the field, from the home folder on, where a click goes into a folder. The same field is in Add a project, in Open terminal and in Use a sign-in of this computer. (Asked for by the owner on 2026-12-29.)
- A browser gives a page no path of a folder, so the daemon reads the names (`POST /api/folders`, with the session): names of folders only, at most 500, and hidden ones only for the folder of a sign-in, such as `.claude`, and 2 s for a folder that does not answer. The desktop app uses the same list.
- **Start** adds and trusts the project, makes an agent in a worktree of its own, starts it and gives it the task.
- Without an account the form offers the sign-in of this computer (`~/.claude`) when there is one, and otherwise leads to Accounts.
- When a step fails, the form names it and keeps what was typed. What was made before it stays, and **Start** goes on from there.

### 2. Signed in or not

Accounts shows "Signed in" or "Not signed in" for each Claude account, with **Sign in** beside the second. An agent of an account that is not signed in says so in its row instead of "State unknown".

- It comes from `claude auth status` with the variables of the account. **Measured:** 0.05 s, JSON with `loggedIn`, exit code 1 when not signed in. Only `loggedIn` is read and kept.
- It informs and stops nothing: an answer that does not come, or a start with another kind of sign-in, changes nothing.
- Codex and Gemini show nothing.

### 3. A notification on this computer

**Notify me** on the Agents page asks the browser once. From then on there is a notification when an agent needs the person (a question, an error, a limit) and when a task comes to To check.

- It has the name of the agent and one line. A click opens the agent. A new one of the same agent takes the place of the last.
- Nothing comes while the page is in front.
- It needs an open page or desktop window; a minimized one is enough. Notifications on the phone stay in part 2.

### 4. Changes, and merge

An agent with a worktree has a third pane, **Changes**: the files with the lines added and removed, and the text of each. It compares with the commit where its branch left the branch of the project, and has what is not committed yet, new files too.

- A click on a line number puts `src/cart.js:12` into the message field, so a comment is an ordinary reply.
- **Merge into `<branch>`** asks once, naming both branches, and then runs `git merge --no-ff` in the project's folder. It does nothing else: no push, no pull request, no deletion.
- It is offered only when the agent is idle or stopped, everything of it is committed, and the project's folder has a branch and no changes in files that git knows. Otherwise the pane says what is missing. For work that is not committed it has **Ask to commit**, a message to the agent.
- On a conflict the merge is taken back (**measured:** `git merge --abort` left the folder as it was), the files are named, and **Ask to resolve** gives the agent the task to merge the branch of the project into its own.
- As for worktrees, no hook of the repository runs, and git is given a time limit.
- The text of one file is cut at 200 KB and the list at 1,000 files. Both are shown as text, never as HTML.

This changes part 1, which left the merge to the person ("Merge, push and deploy by the app" is a non-goal there). Push and deploy stay non-goals.

### 5. Files that git ignores

A new worktree gets the files that `.worktreeinclude` in the project names and git ignores, such as `.env`. It is the file and the rule of Claude Code, so a project that has one needs nothing more.

- Without the file nothing is copied. New agent says so in its hint.
- **Measured:** `git ls-files --others --ignored` with this file as the list gives the names. Two of these lists are compared, so that a file git does not ignore is never copied.
- Links are not followed. At most 1,000 files and 100 MB; above that nothing is copied and the page says why.

## Not in it

| Left out | Because |
| --- | --- |
| **Allow** and **Deny** in the list | The hook can decide ([documented](https://code.claude.com/docs/en/hooks)), but what the open dialog does then is not. It needs a measurement with a signed-in Claude Code, and is the first thing after this part |
| Going on after a limit, schedules | Part 3. The state after a limit was never seen with the real CLI |
| The phone | Part 2, after a security review |
| Pull requests, a setup script, checkpoints, a preview | An agent can do the first two when it is asked; the others are large |

## Acceptance checks

1. From an empty data folder to a task in Doing with one form. A step that fails is named, and a second **Start** makes nothing twice.
2. An account that is not signed in shows it on Accounts and on its agents, and one whose check fails shows nothing.
3. A question gives one notification, with the page behind another window, and none with the page in front. In the browser and in the desktop app.
4. Changes shows committed work, work that is not committed, new, deleted and renamed files and binary ones. Looking changes nothing in the worktree or its index.
5. Merge gives a merge commit in the project. With a conflict, with changes in the project's folder, or with an agent that works, the project's folder is as it was.
6. A name of a file or a line with HTML in it is shown as text.
7. `.worktreeinclude` copies `.env` and leaves a file that git does not ignore, and a link.
8. A folder is chosen with the mouse alone and with the keyboard alone. A folder that cannot be read or does not answer says so and leaves the list usable.
9. The page works at 360 px and 1280 px, with the keyboard alone.
