# Changelog

## Unreleased

- The base of the app: the command `xdev-agents` starts a daemon that keeps terminals of Claude Code, Codex and Gemini CLI running, and a page with Terminals, Accounts (with the quota of Claude), Projects and Settings. It needs Node.js 22 or newer and no editor, keeps its data in `~/.xdev-agents`, and uses the ports 8840 and 8841 on this computer only.
- Agents: each has a name, an account and a project, and in a trusted git repository a worktree of its own. The Agents page shows which one works, needs you, is idle or has reached its limit, with the question it asks. A stopped agent starts again with the same conversation, and a removed one leaves its worktree when there is work in it.
- Tasks: a board from To do to Done. A task goes to its agent when that one is idle, a message waits while the agent asks something or you type in its terminal, and nothing is Done before you, or the leader that gave the task, say so. States and tasks are for Claude Code agents.
- The terminals can be read by a screen reader; the switch is in the bar of the terminal.
- Leader: a Claude Code agent that may give tasks to the other agents of its project, answer them and close the tasks it gave, with tools of the app.
- An account can use a sign-in of this computer, such as `~/.claude`. The folder is used in place and stays when the account is removed.
- The desktop app for Linux, Windows and macOS: the page in a window of its own. It finds the daemon or starts it, needs no Node.js on the computer, and the daemon with its terminals goes on when the window closes.
