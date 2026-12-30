/**
 * Types messages into the terminals of agents, by the rules of part 4 of the spec. In a permission dialog Enter means yes, so an Enter is
 * written only right after a look that says idle, and only for text that was pasted in the same idle time.
 *
 * A message is pasted at most once, and Enter is pressed for it at most once. Its text that was not sent may stand in the input field; the
 * agent is then held (`left`), as it is while text of a person may stand there (`typed`). The terminal host keeps what a daemon typed last,
 * so both hold for one that starts later too. The answer to a dialog is no such text: one key, or keys that end with an Enter.
 *
 * The state is only as good as the hooks that report it. When nothing at all is heard after an Enter, the agent is `silent`, and until
 * something is, no key goes to it: it may be in a turn, with a dialog open, while the state still says idle.
 */
import { ownPrompt } from './agent-prompt';
import type { AgentEvent, AgentEvents, AgentState, Hold, MessageSender, MessageState, Observed } from './agent-types';
import type { Judged, TerminalInput, TerminalKey, TypedMessage, Typing } from './pty-host';

/** From the end of the paste to the Enter, so the CLI has read the paste and the hook of a dialog had time to report it. */
export const settleMs = 150;
/** Without its `UserPromptSubmit` after this time a message is not delivered; a paste that is not confirmed is given up after it too. */
export const deliveryMs = 10_000;

export interface AgentSenderOptions {
  /**
   * Types into the terminal of the agent. It must write before it returns or refuse, never wait for a connection first: an Enter that comes
   * later than the look at the state can answer a dialog. False when nothing was typed because a person typed after `typing.after`.
   */
  write(agent: string, data: string, typing: Typing): Promise<boolean | void>;
  /** `refresh` may call `event` and `state` of this sender before it returns. */
  events: Pick<AgentEvents, 'refresh' | 'observed'>;
  /** `promptHash` of agent-events.ts: the same for a pasted text and for the prompt the CLI makes of it. */
  hash(text: string): string;
  /** Whether each key of a person is told with `typed`. While it is false every agent counts as typed in. */
  reportsTyping(): boolean;
  /** Tells the terminal host what the keys of a person mean, for a daemon that starts later. */
  judged?(agent: string, judged: Judged): void;
  log(line: string): void;
  now?(): number;
  /** Runs it once after a time; returns what takes it back. */
  after?(ms: number, run: () => void): () => void;
}

interface Message { id: string; text: string }
interface Typed {
  id: string;
  /** Of the text as it was pasted, and of it without the blanks around it, in case the CLI takes them off. */
  hashes: readonly string[];
  /** When its paste began. */
  from: number;
}

/** The one message that is on its way into an agent. */
interface Flight extends Typed {
  /** The begin of the idle time it was pasted in. */
  since: number;
  /** When the whole paste was written. */
  writtenAt?: number;
  /** Something happened before the Enter, which is then not pressed. */
  upset: boolean;
  /** Nobody can have edited its text in the field. */
  untouched: boolean;
  /** Set when Enter was pressed. */
  enteredAt?: number;
  /** The person took it back while it was not known yet whether its paste is written. */
  dropped: boolean;
  /** The field was emptied after the paste: by a prompt of a person, or because the terminal ended. */
  emptied: boolean;
  cancel(): void;
}

/** Text of a message that may stand in the input field without having been sent. */
interface Left extends Typed {
  /** When the whole paste was written, or was given up. */
  to: number;
  /** It was pasted whole, Enter was not pressed, and nobody edited the field since. */
  stands: boolean;
  /** The person pressed Send now, and its Enter comes when the agent is idle. */
  go: boolean;
  /** Of a daemon before this one, which pressed Enter then: a prompt from after that is taken for this one. */
  enteredAt?: number;
}

/** A time in which one question was on the screen, as far as the events say. */
interface Dialog {
  from: number;
  to: number;
  detail?: string;
  /** How many keys were pressed in it. */
  keys: number;
  /** One of them was no arrow. It may have closed the dialog, and what came after it was then for the field. */
  answered?: boolean;
  /** The last one, when they are not plainly an answer: some of them may have come after the dialog closed and stand in the field. */
  doubt?: TerminalKey;
}

interface Line {
  waiting: Message[];
  flight?: Flight;
  left?: Left;
  /** The last message that was not seen as delivered. Its `UserPromptSubmit` may still come. */
  missed?: Typed;
  /** The last message that this daemon pasted, and the last one of a daemon before it. */
  pasted?: string;
  former?: TypedMessage;
  /** The last key of a person outside of a dialog, whose text may stand in the field. */
  typed?: TerminalKey;
  /** The last ones, the open one at the end. */
  dialogs: Dialog[];
  /** The last key of a person that was reported, whether it counts or not. */
  known?: TerminalKey;
  /** What was typed before this time does not count: the message was sent with it, the person pressed Send now, or the terminal is new. */
  clearedAt: number;
  /** The last Enter of a person outside a dialog, and the last prompt that can be theirs: the first with the second emptied the field. */
  enterAt: number;
  promptAt: number;
  /**
   * The CLI keeps a prompt that was typed ahead, and an interrupt puts it back into the field. `aheadAt`: the last Enter that can have been
   * for one. `keptFrom`: the ones from before this time are gone. `idleFrom` and `begun`: the last event of the idle
   * time now, and of the one before the last prompt, with that prompt.
   */
  aheadAt: number;
  keptFrom: number;
  idleFrom?: number;
  begun?: { from: number; at: number };
  interruptAt: number;
  /** An Enter after the answer to a dialog, or the answer itself. It was for the field when another key comes after it. */
  entered?: number;
  /** The last prompt that was told as an event, and the last one that was only found in what the events add up to: it is from before. */
  toldAt: number;
  foundAt: number;
  /** The time of the last event, whatever it was, and that of an Enter since which there was none. */
  heardAt: number;
  silentSince?: number;
  /** During Send now: it counts also with a pty host that does not report keys, for what can go out at that moment. */
  pass: boolean;
  /** The idle time in which Enter was pressed last. Nothing else is sent in it. */
  spent?: number;
  looking: boolean;
  /** Something else uses the folder of the agent: nothing is sent, whatever the person says. */
  paused: boolean;
  told?: Hold;
  toldSilent: boolean;
  /** What the terminal host was told last. */
  judged?: Judged;
}

const pasteBegin = '\x1b[200~', pasteEnd = '\x1b[201~', enter = '\r';

/** The text as it is typed: without the marks of a paste and without control characters except new line and tab, so it cannot press a key. */
export function typedText(text: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/(?:\x1b\[|\x9b)20[01]~/g, '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  // After a backslash Enter makes a new line, and after a word with @ or / it can take a suggestion of the CLI: a blank ends both.
  return /(?:\\|(?:^|\s)[@/]\S*)$/.test(clean) ? `${clean} ` : clean;
}

export class AgentSender implements MessageSender {
  private readonly lines = new Map<string, Line>();
  private readonly now: () => number;
  private readonly after: (ms: number, run: () => void) => () => void;
  private disposed = false;
  onMessage: ((agent: string, message: string, state: MessageState) => void) | undefined;
  onHold: ((agent: string, hold: Hold | undefined) => void) | undefined;
  /** `silent` of this agent is another now. */
  onSilent: ((agent: string) => void) | undefined;

  constructor(private readonly options: AgentSenderOptions) {
    this.now = options.now ?? Date.now;
    this.after = options.after ?? ((ms, run) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    });
  }

  send(agent: string, message: { id: string; text: string }): void {
    if (this.disposed) return;
    const line = this.line(agent);
    if (line.flight?.id === message.id || line.waiting.some(item => item.id === message.id)) return;
    if (line.former?.id === message.id) return this.alreadyTyped(agent, line, line.former);
    line.waiting.push({ id: message.id, text: message.text });
    this.tell(agent, line);
    this.pump(agent, line);
  }

  drop(agent: string, message: string): boolean {
    const line = this.lines.get(agent);
    if (line?.flight?.id === message) line.flight.dropped = true;
    const index = line?.waiting.findIndex(item => item.id === message) ?? -1;
    if (index >= 0) line?.waiting.splice(index, 1);
    return index >= 0;
  }

  /**
   * Text of a message that is known to stand in the field is sent first and alone, by its Enter; the next message is a prompt of its own.
   * Otherwise the word of the person counts: what stands in the field, if anything, goes out in front of the next message. For a silent
   * agent their word is not enough: it is about the field, and what may be open over it is not known.
   */
  sendNow(agent: string): void {
    if (this.disposed) return;
    const line = this.line(agent);
    this.found(line, this.options.events.observed(agent));
    if (line.silentSince !== undefined) this.look(agent, line);
    if (line.silentSince !== undefined) return this.tell(agent, line);
    this.cleared(line, this.now());
    if (!this.options.reportsTyping()) line.left = undefined;
    this.given(line);
    if (!line.flight) line.spent = undefined;
    line.pass = true;
    this.pump(agent, line);
    line.pass = false;
    this.tell(agent, line);
  }

  hold(agent: string): Hold | undefined {
    const line = this.lines.get(agent);
    if (!line) return this.options.reportsTyping() ? undefined : 'typed';
    this.found(line, this.options.events.observed(agent));
    return line.paused ? 'checks' : this.holdOf(line);
  }

  pause(agent: string): boolean {
    const line = this.line(agent);
    // Its Enter may come any moment, or was pressed and the turn is not known yet.
    if (this.disposed || line.flight) return false;
    line.paused = true;
    this.tell(agent, line);
    return true;
  }

  resume(agent: string): void {
    const line = this.lines.get(agent);
    if (!line?.paused || this.disposed) return;
    line.paused = false;
    this.pump(agent, line);
    this.tell(agent, line);
  }

  /** Whether nothing was heard of the agent since an Enter that is more than 10 s ago. Its state is not known then, whatever the events say. */
  silent(agent: string): boolean {
    const line = this.lines.get(agent);
    if (line) this.found(line, this.options.events.observed(agent));
    return line?.silentSince !== undefined;
  }

  /** `observed`: what the agent does after this event, whatever is known of later ones. */
  event(agent: string, event: AgentEvent, observed: Observed = this.options.events.observed(agent)): void {
    const line = this.line(agent), silent = line.silentSince !== undefined;
    this.heard(line, event.at);
    this.dialog(line, observed, event.at, event.event === 'PermissionRequest');
    const { idleFrom } = line;
    // Not `since`: when the begin of a turn was not told, its end comes within that time.
    line.idleFrom = observed.state === 'idle' ? event.at : undefined;
    if (event.event === 'UserPromptSubmit' && idleFrom !== undefined) this.began(line, { from: idleFrom, at: event.at });
    // An Enter of the person in that time was the answer to a dialog nobody had reported, unless a prompt is what came of it.
    if (silent && line.silentSince === undefined && event.event !== 'UserPromptSubmit') line.enterAt = -Infinity;
    if (event.event === 'UserPromptSubmit') {
      this.prompted(agent, line, event);
      // Its turn can be over already when it is read, and then no change of the state is told after it.
      this.pump(agent, line);
    } else if (event.event === 'SessionStart' && (event.type === 'startup' || event.type === 'resume')) {
      // The field is a new one. A key from before it was for something else, as the answer to the question whether the folder is trusted.
      this.cleared(line, event.at);
      line.keptFrom = Math.max(line.keptFrom, event.at);
      const { flight, left } = line;
      if (left && left.to < event.at) line.left = undefined;
      if (flight && flight.from < event.at) {
        flight.emptied = true;
        if (flight.enteredAt === undefined) this.upset(agent, line, flight, true);
      }
      this.pump(agent, line);
    } else if (event.event === 'Interrupt') {
      // Text that is left still stands there: the Escape was for the dialog or for the turn.
      line.interruptAt = event.at;
      this.putBack(line);
      if (line.flight && line.flight.enteredAt === undefined) this.upset(agent, line, line.flight, true);
    }
    this.tell(agent, line);
  }

  state(agent: string, state: AgentState): void {
    const line = this.line(agent);
    if (state === 'idle') this.pump(agent, line);
    else {
      // The field went with the terminal; a new one begins empty.
      if (state === 'stopped') {
        if (line.flight) line.flight.emptied = true;
        // Not up to now: this can be read late, when a person types in the next terminal already.
        const seen = this.options.events.observed(agent);
        if (seen.state === 'stopped') {
          this.dialog(line, seen, seen.since);
          this.cleared(line, seen.since);
        }
        this.heard(line, this.now());
        line.left = line.spent = line.pasted = line.former = undefined;
      }
      if (line.flight && line.flight.enteredAt === undefined) this.upset(agent, line, line.flight, true);
    }
    this.tell(agent, line);
  }

  /**
   * `input` comes from `onTyped` of terminals.ts, for keys of up to a second ago, and after a connection to the terminal host with the last
   * message in the terminal. Without it a person typed now, and the next prompt ends the hold.
   */
  typed(agent: string, input: TerminalInput = { at: this.now(), open: false }): void {
    const line = this.line(agent);
    if (input.message) this.recall(line, input.message);
    // After a connection its last key can be one that was judged already.
    if (input.at && (input.keys || input.at !== line.known?.at || input.open !== line.known.open)) this.keys(agent, line, input);
    this.tell(agent, line);
  }

  /** The pty host came or went (see `onHost` of terminals.ts): whether it reports typing may have changed. */
  hostChanged(): void {
    for (const [agent, line] of [...this.lines]) {
      // A key can have been missed.
      if (line.flight && line.flight.enteredAt === undefined && !this.options.reportsTyping()) this.upset(agent, line, line.flight, false);
      this.pump(agent, line);
      this.tell(agent, line);
    }
  }

  forget(agent: string): void {
    const line = this.lines.get(agent);
    if (!line) return;
    line.flight?.cancel();
    line.flight = undefined;
    this.lines.delete(agent);
  }

  /** A message that was pasted without its Enter is told as `withheld`, or a daemon that starts later would paste it again. */
  dispose(): void {
    this.disposed = true;
    for (const [agent, { flight }] of [...this.lines]) {
      this.forget(agent);
      if (flight && flight.enteredAt === undefined) this.onMessage?.(agent, flight.id, 'withheld');
    }
    this.onMessage = this.onHold = this.onSilent = undefined;
  }

  private line(agent: string): Line {
    let line = this.lines.get(agent);
    if (!line) {
      const never = -Infinity;
      this.lines.set(agent, line = {
        waiting: [], dialogs: [], clearedAt: never, enterAt: never, aheadAt: never, keptFrom: never, interruptAt: never,
        promptAt: never, toldAt: never, foundAt: never, heardAt: never,
        pass: false, looking: false, paused: false, toldSilent: false
      });
    }
    return line;
  }

  // ---- What is known of an agent

  private keys(agent: string, line: Line, { at, open, keys }: TerminalInput): void {
    line.known = { at, open };
    // They can be the answer to a dialog of which nothing was read yet.
    this.look(agent, line);
    const all = keys ?? [line.known];
    for (const key of all) this.key(line, key, !!keys);
    this.putBack(line);
    // The prompt can be known before the report of its Enter.
    this.sent(line);
    const { flight } = line, edited = !!flight && all.some(key => this.edits(line, key, flight));
    if (flight && flight.enteredAt === undefined && (this.typedIn(line) || edited)) {
      this.upset(agent, line, flight, !edited);
      if (at < line.clearedAt) this.given(line);
    }
    if (!this.holdOf(line)) this.pump(agent, line);
  }

  /** `counted`: every key is told, so the ones in a dialog can be judged. Without that each of them holds. */
  private key(line: Line, key: TerminalKey, counted: boolean): void {
    const dialog = this.dialogOf(line, key), counts = key.at >= line.clearedAt;
    if (line.entered !== undefined) line.aheadAt = Math.max(line.aheadAt, line.entered);
    line.entered = undefined;
    // Without the keys before it an Enter can have been among them, as for a daemon that starts later.
    if (!counted) line.aheadAt = Math.max(line.aheadAt, key.at);
    if (!key.open && !dialog) {
      line.enterAt = Math.max(line.enterAt, key.at);
      line.aheadAt = Math.max(line.aheadAt, key.at);
      // Its prompt can be known before it is.
      if (line.begun) this.began(line, line.begun);
    }
    if (dialog && counted && key.at > dialog.from) {
      dialog.keys++;
      // An Enter ends what was typed in the dialog, or sends what was typed after it.
      dialog.doubt = counts && dialog.keys > 1 && key.open ? key : undefined;
      if (dialog.answered) this.behind(line, key);
      dialog.answered ||= !key.arrow;
    } else if (counts && !(line.typed && line.typed.at > key.at)) line.typed = key;
    if (line.left && this.edits(line, key, line.left)) line.left.stands = false;
    if (line.flight && this.edits(line, key, line.flight)) line.flight.untouched = false;
  }

  /** It may have been for the field, though a dialog was open as far as the events say. */
  private behind(line: Line, { at, open }: TerminalKey): void {
    if (!open) line.entered = at;
    // Whether that text still stands there, and alone, only the person can see, also when they pressed Send now before.
    if (line.left && at >= line.left.from) line.left.stands = line.left.go = false;
    if (line.flight && at >= line.flight.from) line.flight.untouched = false;
  }

  /** A turn that began with an Enter of its idle time: what had been typed ahead went out before that. */
  private began(line: Line, begun: { from: number; at: number }): void {
    line.begun = begun;
    if (line.enterAt >= begun.from && line.enterAt <= begun.at) line.keptFrom = Math.max(line.keptFrom, begun.at);
  }

  private putBack(line: Line): void {
    const { interruptAt: at, typed } = line;
    if (line.aheadAt <= line.keptFrom || line.aheadAt >= at) return;
    line.keptFrom = at;
    if (at >= line.clearedAt && !(typed && typed.at > at)) line.typed = { at, open: true };
  }

  /** The person pressed Send now after what they did with the text that is left: it still counts. */
  private given(line: Line): void {
    if (line.left?.stands) line.left.go = true;
    else line.left = undefined;
  }

  /** The dialog that was open when the key was pressed. A paste answers none: its text stays in the field. */
  private dialogOf({ dialogs }: Line, { at, pasted }: TerminalKey): Dialog | undefined {
    return pasted ? undefined : dialogs.filter(({ from, to }) => at >= from && at <= to).at(-1);
  }

  /** Neither the answer to a dialog nor a key from before the paste edits its text. */
  private edits(line: Line, key: TerminalKey, text: Typed): boolean {
    return key.at >= text.from && !this.dialogOf(line, key);
  }

  /**
   * From `at` on there is another question on the screen, or none. A question that is asked begins a new count, because an Enter for it says
   * nothing of the keys before it. Two that wait at the same time are answered in one count until an event says that the first one is over.
   */
  private dialog(line: Line, { state, detail }: Observed, at: number, asked = false): void {
    const open = state === 'needs', last = line.dialogs.at(-1);
    if (last?.to === Infinity) {
      if (open && !asked && detail === last.detail) return;
      last.to = Math.max(at, last.from);
    }
    if (!open) return;
    // A key is told up to a second late, so the ones before are still needed.
    line.dialogs = [...line.dialogs.filter((dialog, index, all) => dialog.doubt || index >= all.length - 10), { from: at, to: Infinity, detail, keys: 0 }];
  }

  /** What a daemon before this one typed last. One that pasted something itself since knows better. */
  private recall(line: Line, message: TypedMessage): void {
    if (line.pasted !== undefined || line.former) return;
    const { id, hashes, at, enteredAt, over } = line.former = message;
    if (over) return;
    line.missed = { id, hashes, from: at };
    line.left = { ...line.missed, to: enteredAt ?? at, stands: enteredAt === undefined, go: false, enteredAt };
    if (enteredAt !== undefined && line.heardAt < enteredAt) line.silentSince = enteredAt;
    this.sent(line);
  }

  /** A daemon that ended before it could write down what became of a message gives it once more to the next one. */
  private alreadyTyped(agent: string, line: Line, { id, enteredAt }: TypedMessage): void {
    this.found(line, this.options.events.observed(agent));
    this.onMessage?.(agent, id, enteredAt === undefined ? 'withheld' : line.foundAt >= enteredAt ? 'delivered' : 'notDelivered');
  }

  private heard(line: Line, at: number): void {
    line.heardAt = Math.max(line.heardAt, at);
    if (line.silentSince !== undefined && line.heardAt >= line.silentSince) line.silentSince = undefined;
  }

  /** What the events add up to. It has also what they said before this daemon started, of which it is told nothing. */
  private found(line: Line, observed: Observed): void {
    const { state, since, promptAt = -Infinity } = observed;
    if (state !== 'unknown') this.heard(line, Math.max(since, promptAt));
    if (state === 'needs' && line.dialogs.at(-1)?.to !== Infinity) this.dialog(line, observed, since);
    if (promptAt <= line.toldAt || promptAt <= line.foundAt) return;
    line.foundAt = promptAt;
    this.prompt(line, promptAt);
  }

  private holdOf(line: Line): Hold | undefined {
    if (line.left && !line.left.go) return 'left';
    return this.typedIn(line) || !(line.pass || this.options.reportsTyping()) ? 'typed' : undefined;
  }

  private typedIn(line: Line): boolean {
    return !!line.typed || line.dialogs.some(({ doubt }) => doubt);
  }

  /** Tells of the hold and of the silence when they changed, and the terminal host of what the keys mean. */
  private tell(agent: string, line: Line): void {
    if (this.lines.get(agent) !== line) return;
    const hold = line.paused ? 'checks' : this.holdOf(line), silent = line.silentSince !== undefined;
    const changed = { hold: hold !== line.told, silent: silent !== line.toldSilent };
    line.told = hold;
    line.toldSilent = silent;
    if (changed.hold) this.onHold?.(agent, hold);
    if (changed.silent) this.onSilent?.(agent);
    this.judge(agent, line);
  }

  /** A daemon that starts later knows only what the terminal host has kept of the keys and the last message, so that one is told what they mean. */
  private judge(agent: string, line: Line): void {
    const { known, judged, dialogs, left } = line, at = known?.at ?? 0, typed = this.typedIn(line);
    // During a look the last keys are known and not judged yet.
    if (line.looking || line.flight || !this.options.reportsTyping() || (!known && !line.pasted && !line.former)) return;
    if (typed) {
      // An Enter of theirs is taken for the one that sent the text, unless it is known to have answered a dialog. Two keys of one moment can
      // come in two reports, and the first one was judged alone.
      const alone = judged?.at === at && !judged.typed;
      if (!known || (!alone && (known.open || line.enterAt >= at))) return;
    } else {
      // That somebody edited that text can only be seen from the key.
      if (left && !left.stands) return;
      // An interrupt can still put a prompt into the field.
      if (line.aheadAt > line.keptFrom) return;
      // The next key may be the second one in this dialog.
      const last = dialogs.at(-1);
      if (last?.to === Infinity && last.keys) return;
    }
    const all = { at, typed, left: !!left || line.silentSince !== undefined };
    if (judged && judged.at === at && judged.typed === typed && judged.left === all.left) return;
    line.judged = all;
    this.options.judged?.(agent, all);
  }

  /** What the events say at this moment. The ones it finds come to `event` and `state` before it returns; whoever looks sends after it. */
  private look(agent: string, line: Line): Observed | undefined {
    line.looking = true;
    try {
      const seen = this.options.events.refresh(agent);
      this.found(line, seen);
      return seen;
    } catch (error) {
      this.options.log(`agents: the events of ${agent} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    } finally {
      line.looking = false;
    }
  }

  // ---- Typing

  /** Writes at once; a refusal comes back as a rejection in every case, or as false when a person typed what is not known here yet. */
  private async type(agent: string, line: Line, data: string, message?: Typing['message']): Promise<boolean> {
    // Send now covers what was typed before it, but only for a paste: the Enter needs to know of every key that came after its text.
    const after = Math.max(line.known?.at ?? 0, message ? line.clearedAt - 1 : 0);
    return await this.options.write(agent, data, { after, ...(message ? { message } : {}) }) !== false;
  }

  /** Sends the next thing, when there is one and nothing speaks against it. */
  private pump(agent: string, line: Line): void {
    const due = () => this.lines.get(agent) === line && !line.paused && !line.looking && !line.flight && line.silentSince === undefined && !this.holdOf(line)
      && (!!line.left?.go || !!line.waiting.length);
    const before = this.options.events.observed(agent);
    this.found(line, before);
    if (!due() || before.state !== 'idle') return;
    const seen = this.look(agent, line);
    if (!due()) return;
    if (seen?.state !== 'idle' || seen.since === line.spent) return;
    const left = line.left;
    line.left = undefined;
    // Edited after Send now, it is not known to stand there any more.
    if (left?.go && left.stands) {
      const { id, hashes, from, to } = left;
      line.flight = { id, hashes, from, since: seen.since, writtenAt: to, upset: false, untouched: true, emptied: false, dropped: false, cancel: () => undefined };
      return this.press(agent, line, line.flight);
    }
    const message = line.waiting.shift();
    if (message) this.paste(agent, line, message, seen.since);
  }

  private paste(agent: string, line: Line, message: Message, since: number): void {
    const text = typedText(message.text);
    if (!text.trim()) {
      // Enter in an empty field would send what the CLI suggests there.
      this.onMessage?.(agent, message.id, 'notDelivered');
      return this.pump(agent, line);
    }
    const hashes = [text, text.trimEnd(), text.trim()].map(form => this.options.hash(form));
    const flight: Flight = {
      id: message.id, hashes, from: this.now(), since, upset: false, untouched: true, emptied: false, dropped: false, cancel: () => undefined
    };
    line.flight = flight;
    line.pasted = message.id;
    line.judged = undefined;
    line.pass = false;
    const { known } = line;
    const failed = (reason: string) => {
      if (line.flight !== flight || flight.writtenAt !== undefined) return;
      this.options.log(`agents: a message for ${agent} was not typed: ${reason}`);
      flight.untouched = false;
      this.withhold(agent, line, flight);
    };
    flight.cancel = this.after(deliveryMs, () => failed('the terminal did not answer'));
    this.type(agent, line, `${pasteBegin}${text}${pasteEnd}`, { id: message.id, hashes }).then(written => {
      if (line.flight !== flight) return;
      flight.cancel();
      if (!written) return this.takeBack(agent, line, flight, message, known);
      line.missed = undefined;
      flight.writtenAt = this.now();
      if (flight.upset) this.withhold(agent, line, flight);
      else flight.cancel = this.after(settleMs, () => this.settled(agent, line, flight));
    }, error => failed(error instanceof Error ? error.message : String(error)));
  }

  /** A person typed before the paste, which was not written then: the message waits as before. */
  private takeBack(agent: string, line: Line, flight: Flight, message: Message, known: TerminalKey | undefined): void {
    line.flight = undefined;
    if (flight.dropped) this.onMessage?.(agent, flight.id, 'notDelivered');
    else line.waiting.unshift(message);
    this.tell(agent, line);
    // The key is known by now, because it is reported ahead of the answer. If it is not, the same thing would only be refused again.
    if (line.known !== known) this.pump(agent, line);
  }

  /** The second look, right before the Enter. */
  private settled(agent: string, line: Line, flight: Flight): void {
    if (line.flight !== flight) return;
    const seen = this.look(agent, line);
    if (line.flight !== flight) return this.pump(agent, line);
    // The same idle time: a short turn in between would have taken the text, or have left it behind another prompt.
    if (seen?.state !== 'idle' || seen.since !== flight.since || this.typedIn(line)) return this.withhold(agent, line, flight);
    this.press(agent, line, flight);
  }

  /** Only right after a look that said idle. */
  private press(agent: string, line: Line, flight: Flight): void {
    flight.enteredAt = this.now();
    line.spent = flight.since;
    // An error is no proof that the key did not arrive, so its `UserPromptSubmit` is waited for all the same.
    this.type(agent, line, enter).then(written => { if (!written) this.notEntered(agent, line, flight); },
      error => this.options.log(`agents: Enter for ${agent} failed: ${error instanceof Error ? error.message : String(error)}`));
    flight.cancel = this.after(deliveryMs, () => this.overdue(agent, line, flight));
    // Told before the answer: a daemon that ends right now must not leave a message behind that seems to wait.
    this.onMessage?.(agent, flight.id, 'sent');
  }

  /** The terminal host did not press Enter: a person typed after the paste, and this daemon was too busy to hear of it. */
  private notEntered(agent: string, line: Line, flight: Flight): void {
    if (line.flight !== flight) return;
    flight.enteredAt = line.spent = undefined;
    // The keys are known by now, because they are reported ahead of the answer.
    const { known } = line;
    this.withhold(agent, line, flight);
    if (!known || known.at >= line.clearedAt || known.at < flight.from) return;
    this.given(line);
    this.tell(agent, line);
    this.pump(agent, line);
  }

  /** Something happened between the paste and the Enter. */
  private upset(agent: string, line: Line, flight: Flight, untouched: boolean): void {
    flight.upset = true;
    flight.untouched &&= untouched;
    // While the paste is being written it is not known yet whether its text arrives.
    if (flight.writtenAt !== undefined) this.withhold(agent, line, flight);
  }

  private withhold(agent: string, line: Line, flight: Flight): void {
    this.end(line, flight, flight.untouched);
    this.onMessage?.(agent, flight.id, 'withheld');
    this.tell(agent, line);
  }

  private overdue(agent: string, line: Line, flight: Flight): void {
    if (line.flight !== flight) return;
    this.look(agent, line);
    if (line.flight !== flight) return this.pump(agent, line);
    this.end(line, flight, false);
    if (flight.enteredAt !== undefined && line.heardAt < flight.enteredAt) line.silentSince = flight.enteredAt;
    this.onMessage?.(agent, flight.id, 'notDelivered');
    this.tell(agent, line);
    this.pump(agent, line);
  }

  /** The message is not on its way any more, and nobody saw it arrive. */
  private end(line: Line, flight: Flight, stands: boolean): void {
    flight.cancel();
    line.flight = undefined;
    line.missed = { id: flight.id, hashes: flight.hashes, from: flight.from };
    if (!flight.emptied) line.left = { ...line.missed, to: flight.writtenAt ?? this.now(), stands, go: false };
  }

  private prompted(agent: string, line: Line, event: AgentEvent): void {
    const { flight, missed } = line;
    const { hash } = event;
    line.toldAt = Math.max(line.toldAt, event.at);
    if (flight && hash !== undefined && flight.hashes.includes(hash)) {
      flight.cancel();
      line.flight = undefined;
      if (flight.enteredAt === undefined) this.prompt(line, event.at);
      else {
        this.cleared(line, flight.enteredAt);
        line.keptFrom = Math.max(line.keptFrom, event.at);
      }
      this.onMessage?.(agent, flight.id, 'delivered');
    } else if (missed && hash !== undefined && missed.hashes.includes(hash)) {
      line.missed = undefined;
      if (line.left?.id === missed.id) line.left = undefined;
      this.prompt(line, event.at);
      this.onMessage?.(agent, missed.id, 'delivered');
    } else if (ownPrompt(event.prompt)) {
      // Whoever typed something has not sent it.
    } else if (flight && flight.enteredAt === undefined) {
      // Typed before the paste, such as one the CLI had kept until the end of the turn. A key after it would have been told.
      this.upset(agent, line, flight, true);
    } else this.prompt(line, event.at);
  }

  private prompt(line: Line, at: number): void {
    line.promptAt = Math.max(line.promptAt, at);
    this.sent(line);
  }

  /**
   * Ends the holds when a person sent what stood in the field: they pressed Enter, and a prompt came. A prompt alone is no proof, because
   * the CLI keeps what was typed ahead and sends it when the turn ends, while the field holds something else.
   */
  private sent(line: Line): void {
    const { enterAt, flight, left, typed } = line;
    if (left?.enteredAt !== undefined && left.enteredAt <= line.foundAt) line.left = line.missed = undefined;
    if (enterAt > line.promptAt) return;
    // One of the same moment that is no Enter came after it, or the Enter would be the last key.
    if (typed && (typed.at < enterAt || (!typed.open && typed.at === enterAt))) line.typed = undefined;
    for (const dialog of line.dialogs) if (dialog.doubt && dialog.doubt.at < enterAt) dialog.doubt = undefined;
    if (left && left.to < enterAt) line.left = undefined;
    if (flight?.writtenAt !== undefined && flight.writtenAt < enterAt) flight.emptied = true;
  }

  private cleared(line: Line, at: number): void {
    line.clearedAt = Math.max(line.clearedAt, at);
    if (line.typed && line.typed.at <= line.clearedAt) line.typed = undefined;
    for (const dialog of line.dialogs) {
      if (!dialog.doubt || dialog.doubt.at > line.clearedAt) continue;
      // It may stand behind the text that is left, which is then not alone in the field.
      if (line.left && dialog.doubt.at >= line.left.from) line.left.stands = false;
      dialog.doubt = undefined;
    }
  }
}
