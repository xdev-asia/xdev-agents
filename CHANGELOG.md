# Changelog

## Unreleased

- The base of the app: the command `xdev-agents` starts a daemon that keeps terminals of Claude Code, Codex and Gemini CLI running, and a page with Terminals, Accounts (with the quota of Claude), Projects and Settings. It needs Node.js 22 or newer and no editor, keeps its data in `~/.xdev-agents`, and uses the ports 8840 and 8841 on this computer only.
- Agents: each has a name, an account and a project, and in a trusted git repository a worktree of its own. The Agents page shows which one works, needs you, is idle or has reached its limit, with the question it asks. A stopped agent starts again with the same conversation, and a removed one leaves its worktree when there is work in it.
- The first agent starts from one form: the folder, what is to be done and the account. It adds and trusts the project, starts the agent and gives it the task.
- The folder of a project, of a terminal and of a sign-in is chosen from a list of the folders on this computer, or typed.
- Tasks: a board from To do to Done. A task goes to its agent when that one is idle, a message waits while the agent asks something or you type in its terminal, and nothing is Done before you, or the leader that gave the task, say so. States and tasks are for Claude Code agents.
- Changes: what an agent changed since its branch left the one of the project, file by file, and a merge into the project when you say so. A conflict is taken back, and the agent can be asked to resolve it. Nothing is pushed.
- Set-up: commands of a project, such as `npm ci`, that run once in each new worktree before its agent starts. When one fails the agent waits for you, with **Try again** and **Start anyway**.
- Checks: commands of a project, such as `npm test`, that you run on the last commit of an agent before a merge. The result is beside the changes and counts for that commit only, the question before the merge says what is known, and the agent can be asked to fix what failed.
- Model: each Claude Code agent can have a model of its own, under New agent and in its menu. It is used from the next start on.
- Notify me: a notification on this computer when an agent needs you or has a task to check, while the page is open and not in front.
- Accounts shows whether a Claude account is signed in, with the way to sign in, and an agent of one that is not says so.
- A new worktree gets the files that `.worktreeinclude` names and git ignores, such as `.env`.
- Knowledge: the agents of a project share a memory, also those of several accounts. You turn it on for a project and tick the accounts. An agent proposes a short fact, you accept, correct or refuse it, and the others start with it. Each change is kept, an earlier text can be brought back, and one that is deleted for good is taken out of the history too. What Claude Code noted for your accounts can be taken over.
- The setting `terminals.limit` says how many terminals can be open at once: 32 as before, up to 1,000.
- The terminals can be read by a screen reader; the switch is in the bar of the terminal.
- Leader: a Claude Code agent that may give tasks to the other agents of its project, answer them and close the tasks it gave, with tools of the app.
- An account can use a sign-in of this computer, such as `~/.claude`. The folder is used in place and stays when the account is removed.
- Packages for Linux, Windows and macOS (Intel and Apple) are made by the CI, with their SHA-256 sums in a release.
- The desktop app for Linux, Windows and macOS: the page in a window of its own. It finds the daemon or starts it, needs no Node.js on the computer, and the daemon with its terminals goes on when the window closes.
