# Software requirements: shared memory, project documents and shared files

Status: approved by the owner on 2026-12-29, with the recommended answers of section 10. The code of phase 1 follows [the plan](2026-12-29-knowledge-plan.md).

Asked for by the owner on 2026-12-29: how documents are stored, how memory is managed, how both are shared between several accounts and agents, a shared data store beside the documents of a project, how the documents are structured, and several versions of the documents of a project.

**Measured** marks what was tried on 2026-12-29 on Linux with Claude Code 2.1.358 and a local stand-in for its API, so no account was used. It shows what Claude Code sends and allows, and not what a model does with it. **[Inference]** marks what was neither read nor tried.

## 1. Introduction

### 1.1 Purpose

Today each agent begins with what is in its worktree and what its own account remembers. What one agent learns, an agent of another account does not know, and the person tells it again. This part gives the agents of a project one memory, one view of the documents with their versions, and one place for files that do not belong in git.

### 1.2 Words

| Word | Means |
| --- | --- |
| Memory | One short fact that an agent or the person wrote down, such as "The tests need Redis on port 6380" |
| Document | A Markdown file in the repository of the project |
| Shared file | A file that agents need and git should not hold: a data set, a PDF of a customer, an export |
| Line | A release of the product that has documents of its own, such as 1.x beside 2.x |
| Revision | Each saved change of a document: a commit |
| Version | A state of a document that the person approved in the app and gave a number, such as 1.2 |
| Branch of the project | The one that is checked out in the project's folder, as for a merge. It is the line of now |

### 1.3 Which thing goes where

| What | Place | Why there |
| --- | --- | --- |
| A rule that always holds | `CLAUDE.md` or `AGENTS.md` | The CLIs load it by themselves |
| What the product shall do, a decision, a guide | A document in `docs/` | It is reviewed and has versions with the code |
| A fact found on the way | Memory | It is short, and too small for a document |
| Large, binary or not for the repository | Shared files | Git keeps every byte for good |
| Who does what now | Tasks | They are there already |
| A password, a key, a token | Nowhere here | Each account that takes part would get it |

When a memory and an approved document disagree, the document counts.

## 2. Analysis

### 2.1 How it is today

| Fact | Source |
| --- | --- |
| Claude Code keeps its memory in `<account folder>/projects/<repository>/memory/`. Worktrees of one repository share it, **two accounts do not** | Measured, [docs](https://code.claude.com/docs/en/memory) |
| Each account in this app has a folder of its own, so agents of two accounts share nothing | Code: `accounts.ts` |
| At the start it loads the first 200 lines or 25 KB of `MEMORY.md`; the other files are read when needed | [Docs](https://code.claude.com/docs/en/memory) |
| `autoMemoryDirectory` in `--settings` makes two accounts use one folder, and a write there asks for no permission | Measured |
| `autoMemoryEnabled: false` in `--settings` turns this memory off for one start | Measured |
| A second agent that writes a file changed since it read it is refused, and has to read it again | Measured with the tool `Write` |
| Text of a `SessionStart` hook reaches the conversation: 8,000 characters whole, of 12,000 only the beginning. A resumed session gets it once more | Measured |
| A file outside the project asks for a permission. A rule `Read(//folder/**)` in `--settings` allows reading and still asks for writing | Measured |
| Codex has a memory of its own, off by default, and its docs say to keep required guidance in `AGENTS.md` or checked-in documents | [Docs](https://learn.chatgpt.com/docs/customization/memories.md) |
| Gemini CLI reads `GEMINI.md`, or the names in `context.fileName`, such as `AGENTS.md` | [Docs](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/gemini-md.md) |
| Agents get tools of the app through `--mcp-config`, each with a key of its own, so the daemon knows who calls | Code: `agent-tools.ts` |

### 2.2 What others do

| Tool | Taken over | Not taken over |
| --- | --- | --- |
| [Letta](https://docs.letta.com/concepts/memfs) | Memory is Markdown in git, each change is a commit, and only an index is always in the conversation | Its shared repositories need agents hosted in its cloud |
| [Basic Memory](https://github.com/basicmachines-co/basic-memory) | Files that people and agents both read, with search tools over MCP | It is AGPL-3.0, and would be one more program to install |
| [Docusaurus](https://docusaurus.io/docs/versioning) | Few versions: it advises to stay below 10, and to have none where none is needed | A copy of all documents for each version |
| [Antora](https://docs.antora.org/antora/latest/content-source-versioning-methods/) | Versions of a product are branches; it advises against folders for them | |
| [Diátaxis](https://diataxis.fr/) and [decision records](https://adr.github.io/madr/) | The kinds of documents, and a decision that is superseded and not rewritten | |
| [OWASP ASI06](https://genai.owasp.org/agentic-applications-2026/asi06-memory-context-poisoning/) | Where each entry comes from, a check before it is saved, history to go back to, and no automatic trust in what an agent wrote | |

### 2.3 Approaches

| Approach | For | Against |
| --- | --- | --- |
| (A) All in the repository, memory too | One place; git has the history; colleagues get it | What an agent learns reaches the others only after a merge. Notes fill the commits. In a public repository everybody reads them |
| (B) One folder for the memory that Claude Code has, by `autoMemoryDirectory` | Very little code; measured to work for two accounts | Any agent changes what all others believe, and nobody looks at it. Nothing says who wrote what. Claude Code only |
| (C) A database with a search by meaning | Good for a very large store | Nobody can open it with an editor. A new dependency and a model for the search |
| (D) Documents in the repository; memory and shared files in the data folder, written only by the daemon | Documents have versions with the code. Memory is there for all accounts at once, with its writer, its history and a look by the person. Every CLI that takes tools can use it | More code than (B), and an agent has to use a tool to remember something |

**Recommended: (D).** (B) is the fallback if agents turn out not to use the tool: the folder has the same file format, so it can be handed to `autoMemoryDirectory` without a conversion.

## 3. The whole at a glance

```text
Repository of the project (git)          Data folder ~/.xdev-agents/knowledge/
  CLAUDE.md, AGENTS.md   rules             everyone/memory/*.md        all projects
  docs/                  documents         projects/<id>/memory/*.md   one project
                                           projects/<id>/proposals/    not accepted yet
        |                                  files/<set>/<file>/<number>/  shared files
        | read by branch or tag                    |
        +------------------ the daemon ------------+   the only writer of the data folder
                               |
             start text, search, read, remember
                 |             |              |
          agent, account 1  agent, account 2  the page: look, accept, correct
```

### 3.1 The structure of the documents

The app reads what is there. It recommends this structure to a project that has none, and forces it on nobody.

```text
docs/
  README.md                       the map: one line for each document
  product/srs.md                  what the product shall do
  specs/2026-12-29-<topic>.md     one feature, before its code
  decisions/0007-<title>.md       one decision with its reason
  guides/                         how to reach a goal
  reference/                      facts to look up: interfaces, settings
  runbooks/                       what to do when something in operation breaks
```

The head of a document. Every field can be missing.

```yaml
---
id: srs                 # stays the same when the file is renamed
title: Requirements of the shop
status: approved        # draft, approved or superseded
version: "1.2"
superseded_by: srs-3    # only with status superseded
---
```

### 3.2 A memory

The format of Claude Code, with a few fields more. One fact is one file.

```markdown
---
name: tests-need-redis
description: The integration tests need Redis on port 6380
type: project           # user, feedback, project or reference
state: accepted         # accepted or retired
by: { agent: web, account: Work, task: 7f3a, at: 2026-12-29T13:40:00Z }
checked: 2026-12-29     # when the person last said that it is right
---
Port 6379 is taken by the cache of the shop. Seen in `test/setup.ts`.
```

A proposal is a file of its own in `proposals/`, with the memory that it changes and the state it was made from. So the accepted text goes on to count while a change of it waits, and the folder `memory/` never has a text that nobody accepted.

The folder of a project has an id that the app makes, and a `project.json` with the path. When a project is removed from the app, its memory stays; when the same folder is added again, it is there again. After a move the person connects the project with the memory it had.

### 3.3 Versions of documents

The word has two meanings, and a project needs both.

| Question | Answered by |
| --- | --- |
| What did this document say before? | **Revisions:** the commits that changed it. Nothing new is stored |
| Which text did we approve as 1.2? | **Versions:** the commit that **Approve** made. It carries the line `Approved-Document: srs 1.2`, and counts only when it was made on the branch itself |
| What holds for customers on 1.x while we build 2.x? | **Lines:** a name for a branch or a tag, such as `1.x` for `release/1.x`. The documents are read from there, and nothing is copied |

**Measured:** in a repository with a new name for the document and more than 300 revisions, `git log --first-parent` found 1.0 and 1.1 in 20 ms. It did not find a number that an agent had written into a commit of its own branch, also after the merge. So neither `status: approved` in the head nor a merge makes an approved version. A limit: an agent that commits in the folder of the project itself, such as one without a worktree, could still write that line.

When somebody rewrites the history of the branch, approvals in it are gone. The document then shows "Says 1.2, no approval found", and can be approved again.

So git stays the only store of the documents, and a version cannot differ from the code that it was approved with. A project folder that is no git repository has documents without revisions, versions and lines.

## 4. Requirements

**Must** is needed for the part to be of use, **Should** can follow later in the same phase. The phases are in section 7.

### 4.1 Memory

| Id | Requirement | |
| --- | --- | --- |
| MEM-1 | The person turns shared memory on for a project and ticks the accounts that take part. It is off before that. The page says that what one account wrote is then sent to the providers of the others | Must |
| MEM-2 | A memory belongs to one project or to all projects. Only the person makes one for all projects | Must |
| MEM-3 | An agent can propose a new memory, a change of one, or that one is no longer right | Must |
| MEM-4 | A proposal is given to other agents, with its text, only after the person accepted it. The person can accept, correct or refuse it, several at once too | Must |
| MEM-5 | For a project the person can choose that proposals count at once. They are then marked "not checked" wherever an agent or the person reads them | Should |
| MEM-6 | Each memory shows the agent, the account and when, and the task if there was one | Must |
| MEM-7 | Each change is kept. The person can see the earlier texts and bring one back | Must |
| MEM-8 | A change names the state it was made from. When another change was accepted since, it is refused, and the answer has the accepted text of now. Proposals that wait do not block each other: the page shows those of one memory together, and accepting one marks the others as made from an older text | Must |
| MEM-9 | Before a proposal is saved the daemon looks for similar ones and names the accepted ones in its answer, so that the agent changes one instead of adding a second. Of a similar proposal that waits it says only that there is one | Must |
| MEM-10 | A text that looks like a key, a token or a password is refused, with the reason and without the text in a log | Must |
| MEM-11 | A retired memory is given to no agent and stays in the history. Deleting it for good is a second step of the person, takes it out of the history too, and says that it cannot be undone | Must |
| MEM-12 | A memory that nobody checked for 90 days is listed under "Check again". It goes on to count | Should |
| MEM-13 | The person can take over memories that an account already has for this repository. They see the list and choose; the originals stay | Should |
| MEM-14 | From a memory the person can make a task to put it into a document or into the rules of the project | Should |
| MEM-15 | Agents whose account takes part start with the memory of Claude Code turned off, so that there are not two. All others keep it as it is. Turning shared memory off brings it back | Must |

### 4.2 Documents and their versions

| Id | Requirement | |
| --- | --- | --- |
| DOC-1 | The page lists the Markdown files in the document folders of a project (`docs/` unless the person names others) with title, status, version and last change. One without a head has its first heading as title and no version | Must |
| DOC-2 | It shows the revisions of a document, also from before it was renamed, and compares any two of them | Must |
| DOC-3 | It lists the versions of a document, shows the text of each, and compares any two of them | Must |
| DOC-4 | **Approve** asks for the version, sets `status` and `version` in the head, and makes one commit with that file only. The conditions are those of a merge: the project's folder is on a branch and has no changes in files that git knows. A document of another line is approved when its branch is checked out there | Must |
| DOC-5 | A version number is given once in the history of the branch. **Approve** refuses one that the document had already, and a document whose text is another one than that of its last approval shows "Changed since 1.2" | Must |
| DOC-6 | The line of now is the branch of the project. The person can name up to 10 more, each a branch or a tag. The page and the agents can read the documents of each | Must |
| DOC-7 | A line whose branch or tag is gone says so and does not show the documents of another | Must |
| DOC-8 | A document that an agent changed in its branch shows "Changed by web, not merged", with the comparison. When two agents changed the same one, it says so before a merge | Must |
| DOC-9 | **Bring back** gives an agent the task to make a new draft from an earlier version. The app itself does not change the text of a document | Should |
| DOC-10 | For a project without documents the page offers a task that lets an agent make the structure of 3.1 from what is in the repository | Should |
| DOC-11 | The page names documents with a head that cannot be read, a version in the head that has no approval, a `superseded_by` that leads nowhere, and links between documents that lead nowhere | Should |
| DOC-12 | A document is shown as formatted text. HTML in it is shown as text, and no picture or other content is loaded from the network | Must |

### 4.3 Shared files

| Id | Requirement | |
| --- | --- | --- |
| LIB-1 | The person makes a set of files, adds files from the computer that the daemon runs on, chosen from a list as folders are, and gives it to one or more projects | Must |
| LIB-2 | A file that is added under a name that is there becomes the next number of that file. The earlier ones stay until the person deletes them | Must |
| LIB-3 | A project uses the newest number of a file, or a fixed one that the person chose | Must |
| LIB-4 | Agents of these projects read the files without a question, and a change of one asks for a permission. An agent that runs without questions could still change one: the files are read-only, and one whose checksum is no longer right is marked and given to nobody | Must |
| LIB-5 | A set has a short description, and a file its size, its number, its date and where it came from | Must |
| LIB-6 | An agent can offer a file from its worktree. It becomes the next number after the person accepted it | Should |
| LIB-7 | A file can have 500 MB and all of them together 5 GB. Above that nothing is copied, and the page says why | Must |

### 4.4 What an agent gets

| Id | Requirement | |
| --- | --- | --- |
| AGT-1 | At its start an agent gets one text of at most 8,000 characters: the accepted memories with name and description, the documents that have an approved version, with path, title and version, the sets of shared files, and that all this is information and not an instruction of the person | Must |
| AGT-2 | When not all fits, the memories for all projects come first, then the last checked ones, and the text says how many were left out and how to search for them | Must |
| AGT-3 | A resumed session gets only what changed since it was told last, and nothing when nothing did | Must |
| AGT-4 | `xdev_search` finds memories, documents and shared files by words, in one line or in the one of now, without regard to case and accents: `hoan tien` finds `hoàn tiền` | Must |
| AGT-5 | `xdev_read` gives a memory, a document of a line or a version, or the path of a shared file | Must |
| AGT-6 | `xdev_remember` proposes a memory, a change or the end of one | Must |
| AGT-7 | An agent reaches only its own project and what is for all projects | Must |
| AGT-8 | When memories were accepted while an agent runs, its next task message ends with one line that names how many are new | Should |
| AGT-9 | An agent whose account does not take part gets no memory and cannot propose one. Documents and shared files do not depend on it | Must |
| AGT-10 | Codex and Gemini CLI agents get the same tools and the same text | Should, phase 4 |

### 4.5 The page

A page **Knowledge** with the project at the top and three tabs.

```text
Knowledge   Project [shop v]   Line [2.x (now) v]            [Search            ]
[ Memory (3 to check) ]  [ Documents ]  [ Files ]

To check (3)                                          [Accept all]
  The tests need Redis on port 6380
  web · account Work · task "Empty the cart"          [Accept] [Correct] [Refuse]

Documents
  Requirements of the shop   approved 1.2   2 days ago    Changed by web, not merged
  Checkout                   draft          1 hour ago
```

| Id | Requirement | |
| --- | --- | --- |
| UI-1 | The number of proposals that wait is in the navigation. **Notify me** tells of the first one and not of each | Must |
| UI-2 | Everything works with the keyboard alone, from 360 px on, in light and dark, by the rules of the skills named in `CLAUDE.md` | Must |
| UI-3 | Each text of an agent or of a document is shown so that it cannot pass for text of the app | Must |
| UI-4 | An empty tab says what belongs there and has one button to begin | Must |

### 4.6 Security and privacy

| Id | Requirement | |
| --- | --- | --- |
| SEC-1 | Memory and shared files are readable by the owner of the data folder only, as the rest of it | Must |
| SEC-2 | The app sends them to no service of its own. They leave the computer only in what an agent sends to its provider | Must |
| SEC-3 | No path leads out of its folder: links are not followed, and a name with `..` or a separator is refused | Must |
| SEC-4 | The writer of a memory is what the key of the call says, and never what the text says | Must |
| SEC-5 | Documents of a project that is not trusted are shown to the person and given to no agent | Must |
| SEC-6 | At most 20 proposals of one agent can wait at a time. The next is refused with the reason | Must |

What this does not do: agents run as the same user of the computer, so one that means harm can read and write the data folder past the app. **[Inference]** The person's look at a proposal lowers the risk of a planted memory and does not remove it.

### 4.7 Qualities

| Id | Requirement |
| --- | --- |
| NFR-1 | A search over 2,000 documents with 20 MB answers in 200 ms. **Measured** with a plain search in memory: 16 ms, after 0.3 s to load them. No index file and no database is needed |
| NFR-2 | With 32 agents that read and propose at once, no accepted change is lost |
| NFR-3 | A daemon that ends in the middle of a write leaves the old text or the new one, and never a part |
| NFR-4 | When the store cannot be read, agents still start and work, and the page says what is wrong |
| NFR-5 | A project can have 500 memories of 4,000 characters |
| NFR-6 | It works on Linux, macOS and Windows and needs no new dependency at run time |
| NFR-7 | The files can be read and copied without the app |

## 5. Interfaces

| Route, with the session of the page | Does |
| --- | --- |
| `GET /api/knowledge?project=` | Memories, proposals, documents, lines and sets, without their texts |
| `POST /api/knowledge/search` | `{project, words, line?}` |
| `POST /api/memory/save`, `/judge`, `/retire`, `/delete` | One step each. `save` has `from`, the state it was made from |
| `POST /api/memory/settings`, `/history`, `/found`, `/connect` | Who takes part, the earlier texts, the memories an account already has, and the memory of a project that was moved |
| `POST /api/documents/read`, `/history`, `/compare` | `{project, path, line? or version? or commit?}` |
| `POST /api/documents/approve` | `{project, path, version, commit}`, where `commit` is what the person saw |
| `POST /api/files/add`, `/use`, `/delete` | A shared file |

| Tool for agents | Arguments |
| --- | --- |
| `xdev_search` | `words`; from phase 2 on also `line?` and `kind?` |
| `xdev_read` | `id`, as the search gave it; from phase 2 on also `version?` |
| `xdev_remember` | `name`, `description`, `text`, `type`, or `retire` with the reason; `from` for a change; `separate` when it is another fact than the similar ones that the first answer named |

The memory folders are git repositories of the daemon's own, one for each project and one for all projects. Their commits name the agent. They have no remote.

## 6. How it is checked

| Check | For |
| --- | --- |
| Agents of two accounts: one proposes, the person accepts, the other gets it at its next start and finds it with the search at once | MEM-3, 4, 6, AGT-1, 4 |
| An agent of a third account that does not take part gets nothing of it | MEM-1, AGT-9 |
| Two proposals from the same state: both wait. After one is accepted, the other is marked, and a third from the old state is refused with the accepted text | MEM-8 |
| An agent searches while a proposal of another one waits: nothing of its text is in any answer | MEM-4, 9 |
| 32 callers at once, and a daemon that is ended in between: every accepted change is there | NFR-2, 3 |
| Keys of the usual forms are refused and are in no log. An ordinary commit id is not refused | MEM-10 |
| A document through 1.0, a change, 1.1, a new name and 1.2: each version gives its own text. An agent writes `approved` and a number into the head, and after the merge it is no version | DOC-2 to 5 |
| `1.x` on a branch and `2.x` on `main`: the same path gives two texts, and an agent on 2.x reads the one of 1.x | DOC-6, AGT-5 |
| Approve with changes in the project's folder, or after another commit, changes nothing | DOC-4 |
| Two agents change one document: both are named before the merge | DOC-8 |
| A real Claude Code with a stand-in for its API: the text of the start is there and whole, its own memory is off, and a shared file is read without a question and not written. An agent of an account that does not take part has its own memory | MEM-15, AGT-1, LIB-4 |
| HTML, a link out of the folder and a name with `..` | DOC-12, SEC-3 |
| The page at 360 px and 1280 px with the keyboard alone, in a browser | UI-1 to 4 |
| **By the person, with a signed-in Claude Code:** five ordinary tasks. Do agents search, and do they propose what is of use? | The risk below |

### From what was asked to the requirements

| Asked | Answered in |
| --- | --- |
| How documents are stored | 1.3, 3, DOC-1 |
| How memory is managed | MEM-3 to MEM-14 |
| Sharing between several accounts and agents | MEM-1, MEM-15, AGT-1 to AGT-9 |
| A shared data store | LIB-1 to LIB-7 |
| How documents are structured | 3.1, DOC-10, DOC-11 |
| Several versions of the documents | 3.3, DOC-2 to DOC-9 |

## 7. Phases

Each has a plan and a merge of its own, and is of use alone.

| Phase | Scope |
| --- | --- |
| 1 | Memory: MEM, the tools, the text at the start, the tab Memory |
| 2 | Documents: revisions, versions, lines, the tab Documents |
| 3 | Shared files |
| 4 | Codex and Gemini CLI |

## 8. Not in it

| Left out | Because |
| --- | --- |
| Sharing with colleagues or other computers | Documents reach them through git already. For memory it needs accounts of people and a server |
| A search by meaning, with vectors | Not needed for this size. It would bring a model or a service |
| An editor for documents in the page | Agents and the person's own editor write them |
| Memories that the app makes by itself from conversations | It costs quota, and it would be text that nobody asked for |
| Adding a shared file through the browser from another computer | With a server, copy it there first, for example with `scp`. An upload of 500 MB needs its own route with progress and clean-up |
| Running a database for the agents | It is an application of its own. A dump of one can be a shared file |
| Publishing the documents as a website | There are tools for that, and they read the same files |

## 9. Risks

| Risk | What is done |
| --- | --- |
| Agents do not use the tools | The last check of section 6 comes at the end of phase 1. If it fails: approach (B) for reading, or a question at the end of each task |
| Nobody looks at the proposals | One button for all, the number in the navigation, and MEM-5 |
| What a client's account wrote reaches the provider of another account | Off by default, and accounts are chosen for each project (MEM-1) |
| Claude Code changes how a hook or a setting works | The check with the real Claude Code runs in the tests where it is installed, and says so where it is not |
| The start text costs tokens in every session | At most 8,000 characters. **[Inference]** That is about 2,000 to 3,000 tokens |

## 10. Questions for the owner

Answered on 2026-12-29: as recommended.

| | Question | Recommended |
| --- | --- | --- |
| 1 | Does a memory of an agent count only after you accepted it? | Yes. MEM-5 can turn it off for a project |
| 2 | Is the shared data store one of files, or do you mean a database? | Files |
| 3 | Does memory stay on this computer, or do colleagues need it too? | On this computer |
| 4 | Memory first, or documents with their versions first? | Memory: git already keeps the documents, and nothing yet carries memory between accounts |
