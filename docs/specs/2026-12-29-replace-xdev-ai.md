# What is missing before xDev Agents takes the place of xDev AI

Status: draft. The owner chooses what is built and in which order. No code before that.

Asked for by the owner on 2026-12-29: control many agents, build applications with this app, and use it in place of xDev AI.

**[Unverified]** The column of xDev AI is read from its README and its settings, and was not tried for this list. What this app does was read in its code and is covered by its tests.

## 1. What this app has already

| Work | Here |
| --- | --- |
| Several agents at once, each in a worktree | Agents; they go on when the page closes |
| Several accounts, with the quota of Claude | Accounts |
| Give work, answer, check | Tasks, messages, a leader that gives tasks |
| See and take over what was done | Changes, merge into the branch of the project |
| Know when an agent needs you | Notifications |
| What one agent learned, for all | Knowledge |
| On a server | Daemon, ssh, start with the server |

An application can be built with this today: give the tasks, check the changes, merge. What follows is work that you still do by hand, or in xDev AI.

## 2. What is missing

| | What | xDev AI | Here today | Size |
| --- | --- | --- | --- | --- |
| 1 | **Get a worktree ready:** commands that run once in each new one, such as `npm ci` | `worktreeSetupCommands` | The agent does it, when it thinks of it | Small |
| 2 | **Checks before the merge:** commands such as `npm test`, with their result beside the changes | `verifyCommands` | You trust the report of the agent | Small to medium |
| 3 | **Answer a permission on the page:** Allow and Deny without the terminal | Auto approve; confirm from the phone | You open the terminal | Medium. A wrong key here means yes, so it needs a design of its own |
| 4 | **A model for each agent** | A model for each task | That of the account | Small |
| 5 | **Push and pull request** from an agent's branch | Release draft | In a terminal | Medium |
| 6 | **Documents with versions**, for the agents and for you | Knowledge repository, Notion | Approved, phase 2 of the [SRS](2026-12-29-knowledge-srs.md) | Large |
| 7 | **Files shared between accounts** | Artifacts | Approved, phase 3 of the SRS | Medium |
| 8 | **A service for the tests**, such as a database for each worktree | `services` | You give each agent its port in the task | Medium |
| 9 | **States and tasks for Codex and Gemini** | Codex workers | They run in a terminal only | Large |
| 10 | **From the phone or another computer** | Review from the phone | ssh with two ports | Large; needs a security review first |

## 3. Recommended order

1. **1, 2 and 4 together.** They close the way from a task to a merge that can be trusted, and are small. The [spec](2026-12-29-trusted-merge-design.md) is approved and built.
2. **3.** With many agents it saves the most trips to a terminal. [Inference]
3. **6 and 7**, which are approved already.
4. **5**, then **8**.
5. **9** and **10** when you miss them.

## 4. Not planned

| | Why |
| --- | --- |
| Going on under another account at a usage limit | Anthropic's Usage Policy forbids using several accounts to get around limits, as the README of xDev AI says itself. The app shows the limit and when it ends; you decide which agent goes on |
| The stages of the SDLC with an evidence file, Spec Kit | This app depends on no workflow (`CLAUDE.md`). Who needs the evidence keeps xDev AI for it |
| Chat with API providers, the board for a team, the operations web | They are products of their own. This app is for one person on one computer |

If one of these is something you use every week, say so: then it belongs in part 2.

## 5. When xDev AI can go

Not removed or stopped by this work. Before you remove it:

1. Do one real project here from the first task to the merge, with signed-in accounts. That was not done yet: all tries used stand-ins for the CLI or for its API.
2. Link the sign-ins that you use, under **Accounts**. A linked folder is used in place, so check first that the removal of xDev AI does not delete it. **[Unverified]** where xDev AI keeps each account and what its removal deletes.
3. Take over the memories of Claude Code that you want, under **Knowledge**.
4. End its open runs, and merge or push the branches of its worktrees.
