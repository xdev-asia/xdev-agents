/**
 * What an agent is doing, from the events media/agent-event.cjs writes: the table of part 2 of the spec. No files and no clock here.
 *
 * `idle` lets the daemon type into the terminal, where Enter means yes while a permission dialog is open. So where the events leave a
 * doubt, the answer is a state that is not `idle`.
 */
import { ownPrompt } from './agent-prompt';
import { limits, type AgentEvent, type AgentState, type Observed } from './agent-types';

/** An event as the hook writes it, with what only this file needs. */
export interface HookEvent extends AgentEvent {
  /** The subagent the hook ran in; undefined for the agent itself. */
  agent?: string;
  /** The id of the prompt that began the turn. */
  turn?: string;
  /** What still runs in the background at a `Stop`, each as `<type>:<id>`. */
  background?: string[];
}

/** Longer than any line of the hook: 8,000 characters of a message, each at most six in JSON, and the short fields. */
export const maxEventLine = 128 * 1024;

const cut = (text: string, length: number) => text.length <= length ? text : text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '');
const oneLine = (text: string) => cut(text.slice(0, 2_000).replace(/\p{Cf}+/gu, '').replace(/[\s\p{Cc}]+/gu, ' ').trim(), 200);

/** A line of the file, which can hold anything, as an event; undefined when it is none. */
export function parseAgentEvent(line: string): HookEvent | undefined {
  if (line.length > maxEventLine) return undefined;
  let value: unknown;
  try { value = JSON.parse(line); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { at, event, type, tool, detail, session, turn, prompt, hash, last, model, agent, background } = value as Record<string, unknown>;
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || typeof event !== 'string' || !/^[A-Za-z]{1,64}$/.test(event)) return undefined;
  const result: HookEvent = { at, event };
  if (typeof type === 'string') result.type = cut(type, 200);
  if (typeof tool === 'string') result.tool = cut(tool, 200);
  if (typeof detail === 'string') result.detail = oneLine(detail);
  // The CLI gets it as an argument (`--resume`), so nothing that begins like an option.
  if (typeof session === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(session)) result.session = session;
  if (typeof prompt === 'string') result.prompt = cut(prompt, limits.promptStart);
  if (typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)) result.hash = hash;
  if (typeof last === 'string') result.last = cut(last, limits.lastMessage);
  if (typeof model === 'string' && oneLine(model)) result.model = cut(oneLine(model), limits.model);
  if (typeof turn === 'string' && turn) result.turn = cut(turn, 200);
  if (typeof agent === 'string' && agent) result.agent = cut(agent, 200);
  if (Array.isArray(background)) result.background = background.filter((task): task is string => typeof task === 'string').slice(0, 50).map(task => cut(task, 200));
  return result;
}

/** A question that is on the screen, or waits behind the one that is. */
interface Dialog {
  /** The subagent that asks. */
  agent?: string;
  /** Undefined when only a notification told of it. */
  tool?: string;
  detail?: string;
}

/** `Observed` with what the next event is read with. */
export interface Tracked extends Observed {
  /** What the agent does apart from the questions: `needs` is never in here. */
  turn: AgentState;
  dialogs: readonly Dialog[];
  /** The error that ended the last turn. */
  note?: string;
  /** The ids of the last prompts in the order they began, when the last of them did, and the ids of the last ones that ended. */
  begun: readonly string[];
  begunAt: number;
  over: readonly string[];
}

/** The dialogs a person has to answer, by the type of the notification. */
const questions = ['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog'];
/** Work in the background that ends by itself and then goes on in the agent. A shell may be a server that runs for days. */
const ownWork = ['subagent', 'workflow'];
const withoutQuestions = ['shell', 'monitor', 'MCP task'];
/** A tool that ends this long after the turn did is one of a new turn: the hooks of one moment are not that far apart. */
const newTurnMs = 1_000;
const dialogLimit = 50, turnLimit = 20;
const withTurn = (turns: readonly string[], turn: string | undefined) => turn === undefined || turns.includes(turn) ? turns : [...turns, turn].slice(-turnLimit);

export function tracked(observed: Observed): Tracked {
  const { turn, dialogs, note, begun = [], begunAt = 0, over = [] } = observed as Partial<Tracked>;
  const all = { ...observed, begun, begunAt, over };
  if (turn && dialogs) return { ...all, turn, dialogs, note };
  if (observed.state === 'needs') return { ...all, turn: 'working', dialogs: [{ detail: observed.detail }] };
  return { ...all, turn: observed.state, dialogs: [], note: observed.detail };
}

/** `Observed` alone, for the others. */
export function observedOf({ state, since, detail, session, last, ended, promptAt, model }: Observed): Observed {
  return {
    state, since, ...(detail ? { detail } : {}), ...(session ? { session } : {}), ...(last === undefined ? {} : { last }),
    ...(ended ? { ended } : {}), ...(promptAt === undefined ? {} : { promptAt }), ...(model ? { model } : {})
  };
}

/** What the state is after this event. The events come in the order of their times; agent-events.ts sees to that. */
export function nextObserved(observed: Observed, event: HookEvent): Tracked {
  const before = tracked(observed);
  const { type, agent } = event;
  const own = agent === undefined;
  const set = (change: Partial<Tracked>): Tracked => {
    const next = { ...before, session: before.session ?? event.session, ...change };
    const state = next.dialogs.length ? 'needs' : next.turn;
    // The end of a turn whose begin was not seen yet: another idle time than the one before, though the agent was never seen at work.
    const anew = state === 'idle' && own && event.turn !== undefined && next.over !== before.over;
    return { ...next, state, detail: next.dialogs.length ? next.dialogs[0].detail : next.note, since: state === before.state && !anew ? before.since : event.at };
  };
  const session = event.session ?? before.session;
  /** An event of the session before, told late. */
  const former = !!event.session && !!before.session && event.session !== before.session;
  const ofSubagents = before.dialogs.filter(dialog => dialog.agent !== undefined);
  /**
   * The hooks of one moment run side by side, so the end of a turn can have an earlier time than its prompt, or a later one than the prompt
   * that came right after it. The ids tell which is which. An end that comes well after the last prompt counts, whatever its id is.
   */
  const over = withTurn(before.over, own ? event.turn : undefined);
  const older = event.turn !== undefined && before.begun.includes(event.turn) && before.begun.at(-1) !== event.turn && event.at - before.begunAt <= newTurnMs;
  const model = event.model ?? before.model;
  const endOfSubagent = () => set({ dialogs: before.dialogs.filter(dialog => dialog.agent !== agent) });

  switch (event.event) {
    case 'SessionStart':
      // Compacting the conversation starts a session too, also by itself in the middle of a turn.
      return type === 'compact' ? set({ session }) : set({ turn: 'idle', dialogs: [], note: undefined, session });

    case 'UserPromptSubmit': {
      // Also the report of a subagent, which can come while another one has a question on the screen.
      if (!own) return before;
      const promptAt = ownPrompt(event.prompt) ? before.promptAt : Math.max(before.promptAt ?? 0, event.at);
      if (event.turn !== undefined && before.over.includes(event.turn)) return set({ promptAt });
      return set({
        turn: 'working', dialogs: ofSubagents, note: undefined, ended: undefined, session, promptAt, begun: withTurn(before.begun, event.turn), begunAt: event.at
      });
    }

    case 'PermissionRequest': {
      const dialogs = [...before.dialogs, { agent, tool: event.tool ?? '', detail: event.detail }].slice(0, dialogLimit);
      return own ? set({ turn: 'working', dialogs, note: undefined, ended: undefined, session }) : set({ turn: before.turn === 'stopped' ? 'unknown' : before.turn, dialogs });
    }

    case 'Notification':
      // It comes some seconds after the dialog, which is mostly known by then.
      if (before.dialogs.length || before.turn === 'stopped' || !questions.includes(type ?? '')) return before;
      return set({ dialogs: [{ detail: event.detail }] });

    case 'PostToolUse':
    case 'PostToolUseFailure': {
      // Only the tool that was asked about: one that ran beside it, or ended just before, leaves the dialog where it is.
      const answered = before.dialogs.findIndex(dialog => dialog.agent === agent && dialog.tool !== undefined
        && (event.tool === undefined || event.tool === dialog.tool) && (event.detail === undefined || event.detail === dialog.detail));
      const index = answered >= 0 ? answered : before.dialogs.findIndex(dialog => dialog.tool === undefined);
      if (index >= 0) return set({ dialogs: before.dialogs.filter((_, at) => at !== index) });
      // A turn can begin without a prompt: after a typed `!` command, and when a hook of the project sends the agent on after its Stop.
      const ended = before.turn === 'idle' || before.turn === 'limit';
      if (own && (before.turn === 'unknown' || (ended && event.at - before.since > newTurnMs))) return set({ turn: 'working', note: undefined, ended: undefined, session });
      return before;
    }

    case 'SubagentStop':
      return own ? before : endOfSubagent();

    case 'Stop': {
      if (!own) return endOfSubagent();
      if (former || before.turn === 'stopped') return before;
      if (older) return set({ over, last: event.last, model });
      const types = event.background?.map(task => task.slice(0, task.indexOf(':')));
      // With a subagent in the background the agent goes on by itself when that one reports, and until then a dialog can open any moment.
      const goesOn = types?.some(name => ownWork.includes(name));
      return set({
        turn: goesOn ? 'working' : 'idle', ended: goesOn ? undefined : 'answer', over,
        dialogs: !types || types.some(name => !withoutQuestions.includes(name)) ? ofSubagents : [],
        note: undefined, last: event.last, model
      });
    }

    case 'StopFailure':
      if (!own) return endOfSubagent();
      if (former || before.turn === 'stopped') return before;
      if (older) return set({ over, last: event.last, model });
      return set({ turn: type === 'rate_limit' ? 'limit' : 'idle', ended: 'error', over, dialogs: ofSubagents, note: event.last && oneLine(event.last), last: event.last, model });

    case 'Interrupt': {
      if (former || before.turn === 'stopped') return before;
      if (older) return set({ over });
      // A no to a subagent's question answers the one that is on the screen.
      const denied = type === 'permission_denied' && ofSubagents.length === before.dialogs.length;
      return set({ turn: 'idle', ended: 'interrupt', over, dialogs: denied ? ofSubagents.slice(1) : ofSubagents, note: undefined });
    }

    case 'SessionEnd':
      // After `/clear` and `/resume` the same program goes on with another session, whose SessionStart comes next or came already.
      return former || type === 'clear' || type === 'resume' ? before : set({ turn: 'stopped', dialogs: [], note: undefined });

    default:
      return before;
  }
}
