/**
 * The words of the commands of a project, as they run for an agent, and of its model. No React and no browser, so it is tested without a page.
 */
import { limits, modelName } from '../daemon/agent-types';
import type { CommandRun, PublicAgent, RunCommand } from './api-types';
import { span } from './quota';

// ---- A run

export const isActive = (run: CommandRun | undefined): boolean => run?.state === 'waiting' || run?.state === 'running';

export type RunTone = 'ok' | 'danger' | 'accent' | 'neutral';

/** What became of a command, and how long it took or runs by now. */
export function commandState({ state, at, ms, code, why }: RunCommand, now: number): { word: string; tone: RunTone; time?: string } {
  const took = ms ? { time: span(ms) } : {};
  switch (state) {
    case 'waiting': return { word: 'Waits', tone: 'neutral' };
    case 'running': return { word: 'Running', tone: 'accent', ...(at === undefined ? {} : { time: span(now - at) }) };
    case 'passed': return { word: 'Passed', tone: 'ok', ...took };
    case 'failed': return { word: why === 'late' ? 'Took too long' : why === 'signal' ? 'Ended by a signal' : why === 'start' ? 'Did not start' : `Failed, code ${code}`, tone: 'danger', ...took };
    case 'stopped': return { word: 'Stopped', tone: 'neutral', ...took };
    default: return { word: 'Not run', tone: 'neutral' };
  }
}

/** A command in a sentence. */
export function named(text: string): string {
  const letters = [...text];
  return `“${letters.length > 60 ? `${letters.slice(0, 59).join('')}…` : text}”`;
}

export const failedCommand = (run: CommandRun | undefined): RunCommand | undefined => run?.commands.find(command => command.state === 'failed');

/** Why a run failed, in a sentence without its full stop. */
export function failure(run: CommandRun): string {
  const command = failedCommand(run);
  if (!command) return run.why ?? 'It failed';
  const { why, code } = command;
  return `${named(command.text)} ${why === 'late' ? 'was ended because it took too long' : why === 'signal' ? 'was ended by a signal' : why === 'start' ? 'could not be started' : `ended with code ${code}`}`;
}

/** When the last command of a run ended; when the run began, where that is not known. */
export const endedAt = (run: CommandRun): number => run.commands.reduce((last, { at, ms }) => (at === undefined ? last : Math.max(last, at + (ms ?? 0))), run.at);

/** What the worktree of an agent that is not started yet waits for: its set-up, or a person after that. */
export function setupState({ setup }: PublicAgent): 'runs' | 'failed' | 'stopped' | undefined {
  if (!setup) return undefined;
  if (isActive(setup)) return 'runs';
  return setup.due && (setup.state === 'failed' || setup.state === 'stopped') ? setup.state : undefined;
}

// ---- The commands of a project

/** The commands in a text field: the lines that have something. */
export const commandLines = (text: string): string[] => text.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);

export function linesProblem(lines: readonly string[]): string | undefined {
  if (lines.length > limits.commands) return `At most ${limits.commands} commands; these are ${lines.length}.`;
  const long = lines.findIndex(line => line.length > limits.command);
  return long < 0 ? undefined : `Line ${long + 1} has more than ${limits.command.toLocaleString('en')} characters.`;
}

// ---- The model

/** The names that Claude Code takes for the newest model of a kind. */
export const modelNames: ReadonlyArray<{ id: string; name: string }> = [{ id: 'opus', name: 'Opus' }, { id: 'sonnet', name: 'Sonnet' }, { id: 'haiku', name: 'Haiku' }, { id: 'fable', name: 'Fable' }];

/** `pick`: '' for the model of the account, one of `modelNames`, or `other` for the one that is typed. */
export interface ModelChoice { pick: string; typed: string }

export function modelChoice(model: string | undefined): ModelChoice {
  if (model === undefined) return { pick: '', typed: '' };
  return modelNames.some(({ id }) => id === model) ? { pick: model, typed: '' } : { pick: 'other', typed: model };
}

export const chosenModel = ({ pick, typed }: ModelChoice): string | undefined => (pick === 'other' ? typed.trim() : pick || undefined);

export function modelProblem(choice: ModelChoice): string | undefined {
  const model = chosenModel(choice);
  if (model === undefined) return undefined;
  if (!model) return 'Enter the name of the model.';
  return model.length <= limits.model && modelName.test(model) ? undefined : `A name begins with a letter or a digit and has at most ${limits.model} characters, without spaces and quotes.`;
}

/** The model that an agent works with, as far as that is known: its last turn says it while it runs, and the choice says it of the next start. */
export function shownModel({ status, model, modelUsed }: PublicAgent): string | undefined {
  const shown = status.state === 'stopped' ? model ?? modelUsed : modelUsed ?? model;
  return modelNames.find(({ id }) => id === shown)?.name ?? shown;
}
