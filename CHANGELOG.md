# Changelog

## Unreleased

- The base of the app: the command `xdev-agents` starts a daemon that keeps terminals of Claude Code, Codex and Gemini CLI running, and a page with Terminals, Accounts (with the quota of Claude), Projects and Settings. It needs Node.js 22 or newer and no editor, keeps its data in `~/.xdev-agents`, and uses the ports 8840 and 8841 on this computer only.
