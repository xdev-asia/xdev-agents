# Guide

How to use xDev Agents, on your own computer and on a server. To install it, see [README.md](../README.md). `xdev-agents` below stands for the command; in a copy of the repository it is `node dist/daemon/cli.js`.

- [The first agent](#the-first-agent)
- [Accounts and the sign-in](#accounts-and-the-sign-in)
- [Tasks and notifications](#tasks-and-notifications)
- [A model for each agent](#a-model-for-each-agent)
- [Commands of a project: set-up and checks](#commands-of-a-project-set-up-and-checks)
- [Changes and merge](#changes-and-merge)
- [Files that git ignores](#files-that-git-ignores)
- [Knowledge: what the agents share](#knowledge-what-the-agents-share)
- [On a server](#on-a-server)
- [Many projects](#many-projects)
- [When something is wrong](#when-something-is-wrong)

## The first agent

While there is no agent, the Agents page shows one form.

1. **Folder of the project:** type its absolute path, or press **Browse…** and click your way through the folders. When there are projects already, choose one, or **Another folder…** to get the field.
2. **What is to be done:** the first line becomes the title of the task.
3. **Account:** one of the list, or the sign-in of this computer (`~/.claude`) when there is one.
4. Tick **I trust the files in this folder** when you know what is in it, and press **Start**.

The app adds and trusts the project, makes the agent, starts it and gives it the task. When a step fails, the form names it and keeps what you typed; **Start** goes on from there. The tick holds for one folder: with another folder you are asked again.

**Browse…** shows the folders of the computer that the daemon runs on, from the home folder on. It is a list in the page and not the window of your system, because a browser gives a page no path. Hidden folders are left out, except where you choose the folder of a sign-in. Of more than 500 folders it shows 500; type the path of another one.

In a git repository each agent works in a worktree of its own, on the branch `xdev/agent/<name>`.

## Accounts and the sign-in

**Accounts** shows **Signed in** or **Not signed in** for each Claude account.

- **Sign in** opens the sign-in of the CLI in a terminal of the page. The state is read again when that terminal ends.
- **Use a sign-in of this computer** takes a folder such as `~/.claude` where it is. Nothing is copied, and the folder stays when you remove the account.
- An agent whose account is not signed in says so in its row.
- Codex and Gemini CLI accounts show no state.

## Tasks and notifications

A task goes to its agent when that one is idle. It is in **Doing** while the agent works and in **To check** when the agent reports it done. You close it, or the leader that gave it.

**Notify me** on the Agents page gives a notification when an agent needs you and when a task comes to **To check**.

- The browser asks for permission the first time. If you refused, allow notifications for the address in the settings of the browser.
- The page or the desktop window has to be open; a minimized one is enough. While it is in front, no notification comes.
- A click opens the agent.

## A model for each agent

**Model** in **New agent**, and **Model…** in the menu of a Claude Code agent. So an easy task can run on a small model and a hard one on a large one, with one account.

- **As the account** is what the settings of the account say. **Opus**, **Sonnet**, **Haiku** and **Fable** take the newest one of that name. **Another…** takes a full name.
- A change counts from the next start on.
- A conversation that has begun keeps its last model when you go back to **As the account**. Choose a model by its name to change it.
- A wrong name is not refused at the start. The first turn ends with the message of Claude Code, and **Model…** repairs it.

## Commands of a project: set-up and checks

Open **Projects** and press **Commands…** in the row of a trusted project. Write one command on each line. They run one after the other, on the computer of the daemon and without asking. The first one that fails ends the run.

| | When | Example |
| --- | --- | --- |
| **Set-up** | Once in each new worktree, before its agent starts | `npm ci` |
| **Checks** | When you press **Run checks** in **Changes** | `npm run types`, `npm test` |

- A command runs in the folder that the agent works in. `XDEV_AGENTS_PROJECT` is the folder of the project, for example `cp "$XDEV_AGENTS_PROJECT/local.db" .`.
- Nothing can answer a question of a command. `CI=1` is set unless it has a value, and the keys and sign-ins of the CLIs are taken away.
- A command ends after 30 minutes. At most 4 runs go on at once, and the checks of one project run one after the other.
- **Checks run code that the agents wrote**, with your rights.
- The commands are kept in `~/.xdev-agents` and not in the repository, so another computer needs them typed again.

**Set-up.** The agent shows **Getting ready**, and starts and gets its task by itself when all commands passed. When one failed it shows **Needs you**: **Show output**, then **Try again**, which begins with the first command, or **Start anyway**. For a worktree that is there already, stop the agent and choose **Run set-up again…** in its menu. An agent that works in the folder of the project gets no set-up.

**Checks.** They run when the agent is idle or stopped and everything is committed. Messages for it wait until they are over.

| The pane says | It means |
| --- | --- |
| All of them passed for this commit | The question before the merge says so too |
| This is the result of an older commit | The agent made another one since. Run them again |
| Files that are in git were changed while they ran | Perhaps by a check itself, such as a formatter. The result does not count |
| main has 3 commits that web does not have | The checks did not see them. **Ask to bring in main**, then run the checks again: the merge then has exactly the files that were checked |

**Ask to fix** sends the failed command and the end of its output to the agent. You can merge when a check failed or did not run: the question says so, and the button is **Merge anyway**.

## Changes and merge

Open an agent and choose **Changes**. It lists the files that the agent changed since its branch left the branch of the project, with what is not committed yet. A click on the number of a line puts `src/cart.js:12` into the message field, so you can write a comment about it.

**Merge into `<branch>`** asks once, then makes a merge commit in the folder of the project. It pushes nothing and deletes nothing.

| The pane says | Do |
| --- | --- |
| The agent has work that is not committed | **Ask to commit** |
| It can be merged when the agent is done with this turn | Wait, or answer its question |
| The folder of the project has changes that are not committed | Commit them there, or put them away |
| The folder of the project is on no branch | Switch it to one |
| The files of a conflict | **Ask to resolve:** the agent merges your branch into its own. Then merge again |

After a conflict the folder of the project is as it was before. An agent without a worktree has no **Changes**: it works in the folder of the project itself.

## Files that git ignores

A new worktree has only what is in git, so `.env` is missing in it. Put a file `.worktreeinclude` at the top of the repository, in the syntax of `.gitignore`:

```gitignore
.env
config/*.local.json
```

- Each new worktree gets the files that it names **and** that git ignores. Worktrees that are there already do not change.
- A file that git does not ignore is not copied, because the agent could commit it. Links are not copied.
- Above 1,000 files or 100 MB nothing is copied, and the page says so.

It is the file that [Claude Code uses](https://code.claude.com/docs/en/worktrees.md), so one that is there already works.

## Knowledge: what the agents share

An agent knows what is in its worktree and what its own account remembers. With shared memory, what one agent learns reaches the agents of your other accounts too. It is for Claude Code agents.

1. Open **Knowledge**, choose the project, and press **Set up shared memory**.
2. Tick the accounts that take part. **What an agent of one account writes down is then sent to the providers of all the others that you tick.**
3. Start the agents again. One that runs already follows this from its next start.

| You see | It is |
| --- | --- |
| **To check** | What agents propose. **Accept**, **Correct…** or **Refuse**. The others get it only after you accept it |
| **From an older text** | Another text was accepted since. Look at both, then **Use this text**, **Keep both** or **Refuse** |
| **Check again** | Nobody said for 90 days that it is right. It goes on to count until you retire it |
| **For all projects** | Every project that shares memory gets it. Only you can write one: choose it under **Counts for** |
| **Retired** | No agent gets it. **Use it again** brings it back, **Delete for good…** takes its texts out of the history too |

- An agent gets the list, at most 8,000 characters, when its conversation begins, is cleared or is compacted. A conversation that goes on gets only what changed. When something is new while it works, its next task says so.
- **For these agents the memory of Claude Code is off in this project**, so that there are not two. What is in it stays, and it is used again when you turn sharing off. **Take over from Claude Code…** in the menu of the page copies what you choose from it.
- A text that looks like a password, a key or a token is refused. The check knows common forms and not all of them, so look before you accept.
- Open a memory for who wrote it, its earlier texts, and **Make a task…**, which asks an agent to put it into the documents of the project.
- The option to give new memories to the others before you check them makes one wrong memory reach every agent at once.

The files are in `~/.xdev-agents/knowledge`, one Markdown file for each memory, with a git repository of its own for the earlier texts. Nothing of it is written into your project. Without git the memories work and have no history.

A project that you moved to another folder shows **There is memory of a folder that is not in the list any more**; **Use it here** connects it.

## On a server

The daemon and the agents run on the server, and you use the page on your own computer through ssh. The daemon listens on `127.0.0.1` of the server only, so no port is opened to the network.

On the server, with Node.js 22 or newer, git and the CLIs:

```sh
xdev-agents start            # prints that no browser was started: there is no display
xdev-agents status           # prints the ssh command for your computer
xdev-agents open --print     # prints an address that is good once, for 60 seconds
```

On your computer, with the command that `status` printed:

```sh
ssh -N -L 8840:127.0.0.1:8840 -L 8841:127.0.0.1:8841 <user>@<server>
```

Then open the address from `open --print` in your browser.

- **Keep the port numbers the same on both sides.** The page and the terminals accept only their own address. With another number the daemon answers `421`.
- Forward both ports. The second one carries the terminals.
- A reverse proxy such as nginx with a name of its own does not work: the daemon answers `421` to any other host name. There is no access without ssh, and none from a phone yet.
- **Browse…** shows the folders of the server. A project on your own computer has to be on the server first, for example with `git clone`.
- When 8840 or 8841 is taken on your computer, start the daemon with `--port <port>`, set `terminalPort` on the Settings page, and run `status` again for the new command.

### Start with the server

On Linux with systemd:

```sh
xdev-agents service install --dry-run    # shows what it would do
xdev-agents service install
```

The daemon then starts with the computer and again after a crash. It asks before it lets your services run while you are signed out. `xdev-agents service remove` takes it back.

| What happens | The agents |
| --- | --- |
| You close the browser or the ssh connection | Go on |
| The daemon stops or starts again | Go on; the page finds them again |
| `stop --terminals`, or the server starts again | Stop. **Start** on an agent begins it again |

### Several people

Give each person an account of the operating system, with a daemon and ports of their own (`--port`, and `terminalPort` in the settings). The daemon has no users: who is in the page can do everything in it, with the rights of the account it runs under.

While a daemon is stopped and its agents go on, a program of another user could take its port and get the key of an agent. Stop the agents before you stop the daemon there.

## Many projects

One daemon has all projects. The agents of all projects are in one list.

- Each agent has a worktree of its own, so agents of one repository do not write to the same files.
- Two agents can still change the same lines. That shows as a conflict at the merge.
- Merges into one repository run one after the other.
- Ports, databases and other things outside the folder are shared. Two agents that both start a server on port 3000 get in each other's way; give each its own port in the task. The checks of one project run one after the other for that reason.

| Limit | |
| --- | --- |
| Terminals at once, those of agents included | 32. **Settings**, `terminals.limit`, takes 1 to 1,000 and is used at once |
| Agents, running or stopped | 100 |
| Tasks of one project | 1,000 |

### What it needs

Tried on 2026-12-29 on one Linux computer with 16 cores and Node.js 24: 12 small repositories with 3 agents each. **A stand-in took the place of Claude Code**, so these numbers are those of the app alone.

| | |
| --- | --- |
| 36 agents with worktrees made at once | 0.4 s |
| 32 agents started at once | 0.2 s; the other 4 were refused by the limit of 32 |
| Memory with 32 agents | 121 MB for the daemon, 82 MB for the terminals |
| 32 tasks at once | All came back to the right agent and project |
| Reading the lists meanwhile | 6 ms in the middle, 147 ms at worst |
| 32 merges at once into 12 projects | 0.8 s, all correct |

The CLIs need far more. On the same computer, ten running `claude` processes took 78 to 252 MB each. [Inference] For 32 of them plan about 8 GB, and more for the builds and tests that they run. The usage limit of the accounts is likely to be reached before the limits of the app. More than 32 agents at once were not tried.

## When something is wrong

| You see | Do |
| --- | --- |
| The page asks for a code | `xdev-agents open`, or `open --print` on a server |
| `This daemon answers only at its own address.` | Open `http://127.0.0.1:<port>/`, with the same port on both sides of the ssh connection |
| The page works and the terminals do not | Forward the second port too; `xdev-agents status` prints the whole command |
| An agent was never heard after its start | Open its terminal: it may ask for a sign-in |
| `At most 32 terminals can be open.` | Stop an agent, close a terminal, or raise `terminals.limit` under **Settings** when enough memory is free |
| **A part of the memory cannot be read** | The line names the file. Repair it, or move it away, and start the daemon again |
| `commands.json` cannot be read | No set-up and no checks run until it is repaired. Repair the file that the message names, or delete it and type the commands again |
| No notification comes | Allow them in the browser, press **Notify me**, and keep the page open behind another window |
