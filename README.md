# xDev Agents

One app for all your coding agents: give tasks to Claude Code, Codex and Gemini CLI agents on several accounts, see what each one does, and answer the ones that wait for you. It runs on your own computer. No editor is needed.

Status: part 1, not released yet. Spec: [docs/specs/2026-12-29-agents-app-design.md](docs/specs/2026-12-29-agents-app-design.md).

## Start

It needs Node.js 22 or newer and git, and at least one of the CLIs. In a copy of this repository:

```sh
npm ci
npm run build
node dist/daemon/cli.js         # starts the daemon and opens the page
node dist/daemon/cli.js stop    # stops it; the terminals go on, --terminals ends them too
```

The desktop app shows the same page in a window of its own and starts the daemon by itself: [desktop/README.md](desktop/README.md).

## Use

1. **Accounts:** add an account and sign in with it, or use a sign-in of this computer, such as `~/.claude`.
2. **Projects:** add the folder of a project, and trust it when you know what is in it.
3. **Agents:** make an agent with an account and a project. In a git repository it gets a worktree on a branch `xdev/agent/<name>`, so two agents do not write to the same files.
4. Give it a task. The list and the board show who works, who needs you and what is to be checked.

- **Leader:** a Claude Code agent marked as leader can give tasks to the other agents of its project, answer them, and close the tasks it gave.
- **Messages** are typed only into an agent that is known to be idle. While it asks something, or while you have typed something in its terminal, they wait, and the page says why.
- **Codex and Gemini CLI** agents run in a terminal here, without states and tasks in part 1.
- An agent goes on when the page, the desktop app or the daemon stops.

## Data

Everything is in `~/.xdev-agents` (`--data <folder>` for another one). The page and the terminals listen on this computer only, on the ports 8840 and 8841, and the page asks for a one-time code.

On a computer that several people use: the agents reach the tools of the app on a port of this computer, with a key of their own. While the daemon is stopped and agents go on, a program of another user could take that port, get the key of an agent that calls a tool, and later give tasks in its name. Stop the agents before you stop the daemon there.

## Work on it

| Command | Does |
| --- | --- |
| `npm test` | Types, build and all tests |
| `npm run test:web` | The page in a Chrome or Chromium |
| `npm run desktop` | The desktop app from the repository, after `npm ci` in `desktop/` |

License: Apache-2.0.
