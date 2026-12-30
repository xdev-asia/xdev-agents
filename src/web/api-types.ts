/** What the daemon's API answers, taken from the daemon's own types so the page and the routes cannot drift apart. Types only. */
import type { AccountList, PublicAccount } from '../daemon/accounts';
import type { FolderList } from '../daemon/folders';
import type { FoundMemory, KnowledgeOverview, Memory, MemorySettings, MemoryType, MemoryWriter, ProjectKnowledge, PublicMemory, PublicProposal, Revision } from '../daemon/memory-types';
import type { ProjectWarning, PublicProject } from '../daemon/projects';
import type { SettingView } from '../daemon/settings';
import type { PublicTerminalInfo } from '../daemon/terminals';
import type {
  AgentChanges, AgentChecks, AgentsEvent, AgentState, AgentStatus, AgentTask, ChangedFile, CommandLists, CommandRun, FileChanges, MergeAnswer, PublicAgent, RunCommand, RunKind, RunOutput, TaskColumn,
  TaskMessage, TasksEvent
} from '../daemon/agent-types';

export type { AgentChanges, AgentChecks, AgentsEvent, AgentState, AgentStatus, AgentTask, ChangedFile, FileChanges, MergeAnswer, PublicAgent, TaskColumn, TaskMessage, TasksEvent };
export type { CommandLists, CommandRun, RunCommand, RunKind, RunOutput };
export type { FoundMemory, KnowledgeOverview, Memory, MemorySettings, MemoryType, MemoryWriter, ProjectKnowledge, PublicMemory, PublicProposal, Revision };
export type { FolderList, ProjectWarning, PublicAccount, PublicProject, PublicTerminalInfo, SettingView };

export interface ProjectsAnswer { projects: PublicProject[]; warnings: ProjectWarning[] }
export type AccountsAnswer = AccountList;
export interface TerminalsAnswer { terminals: PublicTerminalInfo[] }
export interface OpenAnswer { terminal: PublicTerminalInfo; capture: boolean }
export interface TicketAnswer { terminal: string; ticket: string; port: number }
export interface SettingsAnswer { settings: SettingView[] }
export interface AgentsAnswer { agents: PublicAgent[] }
export interface AgentAnswer { agent: PublicAgent }
export interface AgentAddedAnswer { agent: PublicAgent; note?: string }
export interface ChangesAnswer { changes: AgentChanges }
export interface FileChangesAnswer { file: FileChanges }
export interface OutputAnswer { run?: CommandRun; output: RunOutput[] }
export interface AgentRemovedAnswer { removed: true; kept?: { path: string; branch: string } }
export interface TasksAnswer { tasks: AgentTask[] }
export interface TaskAnswer { task: AgentTask }
/** `note`: it was done, and this is worth knowing. `problems`: the proposals that were not decided, each with why. */
export interface KnowledgeAnswer { knowledge: ProjectKnowledge; note?: string; problems?: { proposal: string; text: string }[] }

export type Provider = 'claude' | 'codex' | 'gemini';
export type LaunchAction = 'open' | 'bypass' | 'signIn';

/** Names as `terminalProviders` in `../terminal-profiles.ts` has them (a test compares the two); that file uses node modules. */
export const providers: ReadonlyArray<{ id: Provider; name: string; note?: string }> = [
  { id: 'claude', name: 'Claude Code' },
  { id: 'codex', name: 'Codex' },
  { id: 'gemini', name: 'Gemini CLI', note: 'Paid API key, Vertex AI, or Gemini Code Assist Standard/Enterprise only' }
];
