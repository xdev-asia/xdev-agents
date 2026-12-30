# xDev Agents

One app for all your coding agents: give tasks to Claude Code, Codex and Gemini CLI agents on several accounts, see what each one does, and answer the ones that wait for you. It runs on your own computer. No editor is needed.

Status: version 0.1.0, part 1. Published packages are under [Releases](https://github.com/xdev-asia/xdev-agents/releases). Spec: [docs/specs/2026-12-29-agents-app-design.md](docs/specs/2026-12-29-agents-app-design.md).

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

1. **Start:** choose the folder of a project, say what is to be done, and press **Start**. The first agent gets the task. In a git repository it has a worktree on a branch `xdev/agent/<name>`, so two agents do not write to the same files.
2. The list and the board show who works, who needs you and what is to be checked. **Notify me** tells you while the page is behind another window.
3. **Changes** shows what an agent changed, runs the checks of the project on it, and merges it into the branch of the project when you say so.

[docs/guide.md](docs/guide.md) has the rest: accounts, models, set-up and checks, the shared memory, files such as `.env`, a server that you reach by ssh, and many projects.

- **Knowledge:** what one agent learns about a project, the agents of your other accounts start with, once you accepted it. It is off until you turn it on for a project.
- **Commands…** of a project: what gets each new worktree ready, such as `npm ci`, and what checks it before a merge, such as `npm test`. They run on this computer without asking.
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

## Releases

`.github/workflows/ci.yml` tests every pull request on Linux, Windows and macOS. After a push to `main` it also makes the packages: AppImage and deb, the installer of Windows, a dmg for each kind of Mac, and the npm package for a server. They are under **Artifacts** of the run for 14 days.

1. Give `package.json` the new version (`npm version <version> --no-git-tag-version`), and rename **Unreleased** in `CHANGELOG.md` to `## <version>`.
2. When that is on `main`: `git tag v<version>` and `git push origin v<version>`.
3. The CI makes a draft of the release with the packages and their SHA-256 sums. Look at it on GitHub and press **Publish release**; before that only people who can write to the repository see it.

A tag that does not fit the version or has no text in the changelog stops at the first step. The packages are not signed with a key.

License: Apache-2.0.
