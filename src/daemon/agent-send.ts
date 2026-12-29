/**
 * Types messages into the terminals of agents, by the rules of part 4 of the spec. In a permission dialog Enter means yes, so an Enter is
 * written only right after a look that says idle, and only for text that was pasted in the same idle time.
 *
 * A message is pasted at most once, and Enter is pressed for it at most once. Its text that was not sent may stand in the input field; the
 * agent is then held (`left`), as it is while text of a person may stand there (`typed`).
 */
import type { AgentEvent, AgentEvents, AgentState, Hold, MessageSender, MessageState, Observed } from './agent-types';
import type { TerminalInput } from './pty-host';

/** From the end of the paste to the Enter, so the CLI has read the paste and the hook of a dialog had time to report it. */
export const settleMs = 150;
/** Without its `UserPromptSubmit` after this time a message is not delivered; a paste that is not confirmed is given up after it too. */
export const deliveryMs = 10_000;

export interface AgentSenderOptions {
  /**
   * Types into the terminal of the agent. It must write before it returns or refuse, never wait for a connection first: an Enter that comes
   * later than the look at the state can answer a dialog.
   */
  write(agent: string, data: string): Promise<void>;
  /** `refresh` may call `event` and `state` of this sender before it returns. */
  events: Pick<AgentEvents, 'refresh' | 'observed'>;
  /** `promptHash` of agent-events.ts: the same for a pasted text and for the prompt the CLI makes of it. */
  hash(text: string): string;
  /** Whether each key of a person is told with `typed`. While it is false every agent counts as typed in. */
  reportsTyping(): boolean;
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
  /** `go`: the person pressed Send now, and its Enter comes when the agent is idle. `released`: an `Interrupt` ended the hold. */
  is: 'held' | 'released' | 'go';
}

interface Line {
  waiting: Message[];
  flight?: Flight;
  left?: Left;
  /** The last message that was not seen as delivered. Its `UserPromptSubmit` may still come. */
  missed?: Typed;
  /** The last key of a person whose text may stand in the field. */
  typed?: TerminalInput;
  /** What was typed before this time does not count: the message was sent with it, the person pressed Send now, or the terminal is new. */
  clearedAt: number;
  /** The last Enter of a person outside a dialog, and the last prompt that can be theirs: the first with the second emptied the field. */
  enterAt: number;
  promptAt: number;
  /** The last time a dialog was open: a key in it answers the dialog and does not edit the field. */
  dialog?: { from: number; to: number };
  /** During Send now: it counts also with a pty host that does not report keys, for what can go out at that moment. */
  pass: boolean;
  /** The idle time in which Enter was pressed last. Nothing else is sent in it. */
  spent?: number;
  looking: boolean;
  told?: Hold;
}

const pasteBegin = '\x1b[200~', pasteEnd = '\x1b[201~', enter = '\r';

/** The text as it is typed: without the marks of a paste and without control characters except new line and tab, so it cannot press a key. */
export function typedText(text: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/(?:\x1b\[|\x9b)20[01]~/g, '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  // After a backslash Enter makes a new line, and after a word with @ or / it can take a suggestion of the CLI: a blank ends both.
  return /(?:\\|(?:^|\s)[@/]\S*)$/.test(clean) ? `${clean} ` : clean;
}

/** Whether the CLI made this prompt by itself, as for the report of a background agent. It leaves the input field as it is. */
const ownPrompt = (prompt: string | undefined) => /^\s*<[a-z]+(?:-[a-z]+)+[\s>]/.test(prompt ?? '');

export class AgentSender implements MessageSender {
  private readonly lines = new Map<string, Line>();
  private readonly now: () => number;
  private readonly after: (ms: number, run: () => void) => () => void;
  onMessage: ((agent: string, message: string, state: MessageState) => void) | undefined;
  onHold: ((agent: string, hold: Hold | undefined) => void) | undefined;

  constructor(private readonly options: AgentSenderOptions) {
    this.now = options.now ?? Date.now;
    this.after = options.after ?? ((ms, run) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    });
  }

  send(agent: string, message: { id: string; text: string }): void {
    const line = this.line(agent);
    if (line.flight?.id === message.id || line.waiting.some(item => item.id === message.id)) return;
    line.waiting.push({ id: message.id, text: message.text });
    this.tellHold(agent, line);
    this.pump(agent, line);
  }

  drop(agent: string, message: string): boolean {
    const waiting = this.lines.get(agent)?.waiting ?? [];
    const index = waiting.findIndex(item => item.id === message);
    if (index >= 0) waiting.splice(index, 1);
    return index >= 0;
  }

  /**
   * Text of a message that is known to stand in the field is sent first and alone, by its Enter; the next message is a prompt of its own.
   * Otherwise the word of the person counts: what stands in the field, if anything, goes out in front of the next message.
   */
  sendNow(agent: string): void {
    const line = this.line(agent);
    this.cleared(line, this.now());
    if (line.left?.stands && this.options.reportsTyping()) line.left.is = 'go';
    else line.left = undefined;
    if (!line.flight) line.spent = undefined;
    line.pass = true;
    this.pump(agent, line);
    line.pass = false;
    this.tellHold(agent, line);
  }

  hold(agent: string): Hold | undefined {
    const line = this.lines.get(agent);
    if (line) return this.holdOf(line);
    return this.options.reportsTyping() ? undefined : 'typed';
  }

  event(agent: string, event: AgentEvent): void {
    const line = this.line(agent);
    if (event.event === 'UserPromptSubmit') this.prompted(agent, line, event);
    else if (event.event === 'Interrupt') {
      if (line.flight && line.flight.enteredAt === undefined) this.upset(agent, line, line.flight, true);
      else if (line.left?.is === 'held') line.left.is = 'released';
      this.pump(agent, line);
    }
    this.tellHold(agent, line);
  }

  state(agent: string, state: AgentState): void {
    const line = this.line(agent);
    if (state === 'needs') line.dialog = { from: this.options.events.observed(agent).since, to: Infinity };
    else if (line.dialog?.to === Infinity) line.dialog.to = this.now();
    if (state === 'idle') this.pump(agent, line);
    else {
      // The field went with the terminal; a new one begins empty.
      if (state === 'stopped') {
        if (line.flight) line.flight.emptied = true;
        this.cleared(line, this.now());
        line.left = line.spent = undefined;
      }
      if (line.flight && line.flight.enteredAt === undefined) this.upset(agent, line, line.flight, true);
    }
    this.tellHold(agent, line);
  }

  /** `input` comes from `onTyped` of terminals.ts, for a key of up to a second ago. Without it the next prompt ends the hold. */
  typed(agent: string, input: TerminalInput = { at: this.now(), open: false }): void {
    const line = this.line(agent);
    const { at } = input;
    if (at < line.clearedAt) return;
    line.typed = input;
    // It can be the answer to a dialog of which nothing was read yet.
    this.look(agent, line);
    const answer = !!line.dialog && at >= line.dialog.from && at <= line.dialog.to;
    if (!input.open && !answer) line.enterAt = at;
    // The prompt can be known before the report of its Enter.
    this.sent(line);
    if (!line.typed) this.pump(agent, line);
    if (line.typed) {
      const { flight, left } = line;
      // Neither an answer nor a key from before the paste edits its text.
      const untouched = (text: Typed) => answer || at < text.from;
      if (left && !untouched(left)) left.stands = false;
      if (flight && flight.enteredAt === undefined) this.upset(agent, line, flight, untouched(flight));
    }
    this.tellHold(agent, line);
  }

  /** The pty host came or went (see `onHost` of terminals.ts): whether it reports typing may have changed. */
  hostChanged(): void {
    for (const [agent, line] of [...this.lines]) {
      // A key can have been missed.
      if (line.flight && line.flight.enteredAt === undefined && !this.options.reportsTyping()) this.upset(agent, line, line.flight, false);
      this.pump(agent, line);
      this.tellHold(agent, line);
    }
  }

  forget(agent: string): void {
    const line = this.lines.get(agent);
    if (!line) return;
    line.flight?.cancel();
    line.flight = undefined;
    this.lines.delete(agent);
  }

  dispose(): void {
    for (const agent of [...this.lines.keys()]) this.forget(agent);
    this.onMessage = this.onHold = undefined;
  }

  private line(agent: string): Line {
    let line = this.lines.get(agent);
    if (!line) this.lines.set(agent, line = { waiting: [], clearedAt: -Infinity, enterAt: -Infinity, promptAt: -Infinity, pass: false, looking: false });
    return line;
  }

  private holdOf(line: Line): Hold | undefined {
    if (line.left?.is === 'held') return 'left';
    return line.typed || !(line.pass || this.options.reportsTyping()) ? 'typed' : undefined;
  }

  private tellHold(agent: string, line: Line): void {
    if (this.lines.get(agent) !== line) return;
    const hold = this.holdOf(line);
    if (hold === line.told) return;
    line.told = hold;
    this.onHold?.(agent, hold);
  }

  /** What the events say at this moment. The ones it finds come to `event` and `state` before it returns; whoever looks sends after it. */
  private look(agent: string, line: Line): Observed | undefined {
    line.looking = true;
    try {
      return this.options.events.refresh(agent);
    } catch (error) {
      this.options.log(`agents: the events of ${agent} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    } finally {
      line.looking = false;
    }
  }

  /** Writes at once; a refusal comes back as a rejection in every case. */
  private async type(agent: string, data: string): Promise<void> {
    await this.options.write(agent, data);
  }

  /** Sends the next thing, when there is one and nothing speaks against it. */
  private pump(agent: string, line: Line): void {
    const due = () => this.lines.get(agent) === line && !line.looking && !line.flight && !this.holdOf(line) && (line.left?.is === 'go' || !!line.waiting.length);
    if (!due()) return;
    if (this.options.events.observed(agent).state !== 'idle') return;
    const seen = this.look(agent, line);
    if (!due()) return;
    if (seen?.state !== 'idle' || seen.since === line.spent) return;
    const left = line.left;
    line.left = undefined;
    // Edited after Send now, it is not known to stand there any more.
    if (left?.is === 'go' && left.stands) {
      const { id, hashes, from, to } = left;
      line.flight = { id, hashes, from, since: seen.since, writtenAt: to, upset: false, untouched: true, emptied: false, cancel: () => undefined };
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
    const flight: Flight = { id: message.id, hashes, from: this.now(), since, upset: false, untouched: true, emptied: false, cancel: () => undefined };
    line.flight = flight;
    line.missed = undefined;
    line.pass = false;
    const failed = (reason: string) => {
      if (line.flight !== flight || flight.writtenAt !== undefined) return;
      this.options.log(`agents: a message for ${agent} was not typed: ${reason}`);
      flight.untouched = false;
      this.withhold(agent, line, flight);
    };
    flight.cancel = this.after(deliveryMs, () => failed('the terminal did not answer'));
    this.type(agent, `${pasteBegin}${text}${pasteEnd}`).then(() => {
      if (line.flight !== flight) return;
      flight.cancel();
      flight.writtenAt = this.now();
      if (flight.upset) this.withhold(agent, line, flight);
      else flight.cancel = this.after(settleMs, () => this.settled(agent, line, flight));
    }, error => failed(error instanceof Error ? error.message : String(error)));
  }

  /** The second look, right before the Enter. */
  private settled(agent: string, line: Line, flight: Flight): void {
    if (line.flight !== flight) return;
    const seen = this.look(agent, line);
    if (line.flight !== flight) return this.pump(agent, line);
    // The same idle time: a short turn in between would have taken the text, or have left it behind another prompt.
    if (seen?.state !== 'idle' || seen.since !== flight.since || line.typed) return this.withhold(agent, line, flight);
    this.press(agent, line, flight);
  }

  /** Only right after a look that said idle. */
  private press(agent: string, line: Line, flight: Flight): void {
    flight.enteredAt = this.now();
    line.spent = flight.since;
    // A refusal is no proof that the key did not arrive, so its `UserPromptSubmit` is waited for all the same.
    this.type(agent, enter).catch(error => this.options.log(`agents: Enter for ${agent} failed: ${error instanceof Error ? error.message : String(error)}`));
    flight.cancel = this.after(deliveryMs, () => this.overdue(agent, line, flight));
    this.onMessage?.(agent, flight.id, 'sent');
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
    this.tellHold(agent, line);
  }

  private overdue(agent: string, line: Line, flight: Flight): void {
    if (line.flight !== flight) return;
    this.look(agent, line);
    if (line.flight !== flight) return this.pump(agent, line);
    this.end(line, flight, false);
    this.onMessage?.(agent, flight.id, 'notDelivered');
    this.tellHold(agent, line);
    this.pump(agent, line);
  }

  /** The message is not on its way any more, and nobody saw it arrive. */
  private end(line: Line, flight: Flight, stands: boolean): void {
    flight.cancel();
    line.flight = undefined;
    line.missed = { id: flight.id, hashes: flight.hashes, from: flight.from };
    if (!flight.emptied) line.left = { ...line.missed, to: flight.writtenAt ?? this.now(), stands, is: 'held' };
  }

  private prompted(agent: string, line: Line, event: AgentEvent): void {
    const { flight, missed } = line;
    const { hash } = event;
    if (flight && hash !== undefined && flight.hashes.includes(hash)) {
      flight.cancel();
      line.flight = undefined;
      if (flight.enteredAt === undefined) this.prompt(line, event.at);
      else this.cleared(line, flight.enteredAt);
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
    if (enterAt > line.promptAt) return;
    if (typed && typed.at <= enterAt) line.typed = undefined;
    if (left && left.to < enterAt) line.left = undefined;
    if (flight?.writtenAt !== undefined && flight.writtenAt < enterAt) flight.emptied = true;
  }

  private cleared(line: Line, at: number): void {
    line.clearedAt = Math.max(line.clearedAt, at);
    if (line.typed && line.typed.at <= line.clearedAt) line.typed = undefined;
  }
}
