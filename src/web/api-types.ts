/** What the daemon's API answers, taken from the daemon's own types so the page and the routes cannot drift apart. Types only. */
import type { AccountList, PublicAccount } from '../daemon/accounts';
import type { ProjectWarning, PublicProject } from '../daemon/projects';
import type { SettingView } from '../daemon/settings';
import type { PublicTerminalInfo } from '../daemon/terminals';
import type { AgentChanges, AgentsEvent, AgentState, AgentStatus, AgentTask, ChangedFile, FileChanges, MergeAnswer, PublicAgent, TaskColumn, TaskMessage, TasksEvent } from '../daemon/agent-types';

export type { AgentChanges, AgentsEvent, AgentState, AgentStatus, AgentTask, ChangedFile, FileChanges, MergeAnswer, PublicAgent, TaskColumn, TaskMessage, TasksEvent };
export type { ProjectWarning, PublicAccount, PublicProject, PublicTerminalInfo, SettingView };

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
export interface AgentRemovedAnswer { removed: true; kept?: { path: string; branch: string } }
export interface TasksAnswer { tasks: AgentTask[] }
export interface TaskAnswer { task: AgentTask }

export type Provider = 'claude' | 'codex' | 'gemini';
export type LaunchAction = 'open' | 'bypass' | 'signIn';

/** Names as `terminalProviders` in `../terminal-profiles.ts` has them (a test compares the two); that file uses node modules. */
export const providers: ReadonlyArray<{ id: Provider; name: string; note?: string }> = [
  { id: 'claude', name: 'Claude Code' },
  { id: 'codex', name: 'Codex' },
  { id: 'gemini', name: 'Gemini CLI', note: 'Paid API key, Vertex AI, or Gemini Code Assist Standard/Enterprise only' }
];
