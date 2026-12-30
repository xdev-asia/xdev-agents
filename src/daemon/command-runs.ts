/**
 * Runs the commands of a project for an agent, and remembers how the last ones ended: the set-up of its worktree and the checks of its
 * work. Nobody watches them, so none can ask, each has an end, and what they started ends with them.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { variables } from '../names';
import { terminalProfileEnv, terminalProviders, type TerminalProvider } from '../terminal-profiles';
import { AgentsError, limits, type CommandRun, type RunCommand, type RunKind, type RunOutput } from './agent-types';
import { endTree } from './end-program';
import { repositoryVariables } from './git';
import { writePrivateFile } from './private-file';
import { terminalEnvironment } from './pty-protocol';

export const runsFolder = join('state', 'agent-runs');

export interface RunRequest {
  agent: string;
  kind: RunKind;
  /** Where the commands run. */
  folder: string;
  /** The folder of the project, which the commands can read in a variable. */
  project: string;
  commands: readonly string[];
  /** Runs with the same one come one after the other. */
  alone?: string;
  tip?: string;
  /** When its turn comes, which may be long after the request. A refusal ends the run without a command. */
  begin?(): { tip?: string } | void | Promise<{ tip?: string } | void>;
  /** After the last command and before the result is told: why the result does not count. */
  end?(run: CommandRun): Promise<string | undefined>;
}

export interface CommandRunsOptions {
  dataFolder: string;
  log(line: string): void;
  now?: () => number;
  /** How many runs there are at the same time (default 4). */
  atOnce?: number;
  /** How long a command may take (default 30 minutes). */
  commandMs?: number;
  /** How long the programs get to end after the signal, and how long a command that ended may keep its output open (default 2 s). */
  graceMs?: number;
  /** How many characters of the output of a run are kept (default `limits.runOutput`). */
  outputLength?: number;
}

const windows = process.platform === 'win32';
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const pause = (ms: number) => new Promise<void>(done => { setTimeout(done, ms); });

/** The variables of a command: those of the daemon, without what signs a CLI in or leads git to another repository. */
export function commandEnvironment(project: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const gone = [
    ...(Object.keys(terminalProviders) as TerminalProvider[]).flatMap(provider => Object.keys(terminalProfileEnv({ provider, configDir: '' }))),
    ...repositoryVariables, ...Object.values(variables)
  ];
  const own = terminalEnvironment(base, { ...Object.fromEntries(gone.map(name => [name, null])), [variables.project]: project }, process.platform);
  // The output goes into a file and not to a terminal.
  return { ...own, TERM: 'dumb', CI: own.CI || '1' };
}

/** The rest of a sequence for the terminal: of `ESC [`, and of another one that is short. */
const colour = /[0-?]*[ -/]*[@-~]/y, short = /[ -/]*[0-~]/y;

/**
 * The text without the sequences and the characters that steer a terminal. By hand, in one pass: `stripVTControlCharacters` of Node.js
 * needs many seconds for a line that is made for it, and the programs of an agent write what they like.
 */
function withoutControls(line: string): string {
  let plain = '';
  // A title or a link goes up to its end; one without an end hides nothing.
  const lastEnd = Math.max(line.lastIndexOf('\u0007'), line.lastIndexOf('\u009c'), line.lastIndexOf('\u001b\\'));
  const skip = (rest: RegExp, from: number) => {
    rest.lastIndex = from;
    return rest.test(line) ? rest.lastIndex : from;
  };
  for (let at = 0; at < line.length;) {
    const code = line.charCodeAt(at), next = line[at + 1];
    if (code === 0x9b) at = skip(colour, at + 1);
    else if (code !== 0x1b) {
      if (code === 9 || (code > 31 && (code < 127 || code > 159))) plain += line[at];
      at++;
    } else if (next === '[') at = skip(colour, at + 2);
    else if (next !== undefined && ']P^_X'.includes(next)) {
      at += 2;
      if (at > lastEnd) continue;
      while (line[at] !== '\u0007' && line[at] !== '\u009c' && !(line[at] === '\u001b' && line[at + 1] === '\\')) at++;
      at += line[at] === '\u001b' ? 2 : 1;
    } else at = skip(short, at + 1);
  }
  return plain;
}

/** A line as it would stand on the screen at its end. */
function plainLine(line: string): string {
  // Not with an expression: a line of nothing but returns would take it many seconds.
  let end = line.length;
  while (end > 0 && line[end - 1] === '\r') end--;
  return withoutControls(line.slice(end > 0 ? line.lastIndexOf('\r', end - 1) + 1 : 0, end));
}

/** The output of a program as text, without colours and without what it wrote over again. */
export const plainOutput = (text: string): string => text.split('\n').map(plainLine).join('\n');

/** The output of the commands of a run: the last `most` characters of all of them together. */
class Output {
  readonly parts: { command: string; text: string; cut?: true }[] = [];
  private length = 0;
  /** What came after the last new line, by stream: the rest of a line, a colour or a letter comes with the next piece. */
  private readonly rests = new Map<string, string>();

  constructor(private readonly most: number) {}

  begin(command: string): void {
    this.flush();
    this.parts.push({ command, text: '' });
  }

  add(stream: string, piece: string): void {
    const text = (this.rests.get(stream) ?? '') + piece, end = text.lastIndexOf('\n') + 1;
    if (end) this.append(plainOutput(text.slice(0, end)));
    let rest = text.slice(end);
    // A line that is written over again all the time, or that never ends.
    if (rest.length > 16_384) rest = rest.slice(rest.lastIndexOf('\r', rest.length - 2) + 1);
    if (rest.length > this.most) {
      this.append(plainLine(rest));
      rest = '';
    }
    this.rests.set(stream, rest);
  }

  /** Nothing more comes of this command. */
  flush(): void {
    for (const rest of this.rests.values()) if (rest) this.append(plainLine(rest));
    this.rests.clear();
  }

  read(): RunOutput[] {
    const parts = this.parts.map(part => ({ ...part })), last = parts.at(-1);
    if (last) for (const rest of this.rests.values()) last.text += plainLine(rest);
    return trimmed(parts, this.most);
  }

  private append(text: string): void {
    const part = this.parts.at(-1);
    if (!part || !text) return;
    part.text += text;
    this.length += text.length;
    // Not at each piece: each time all that is kept is copied.
    if (this.length <= 2 * this.most) return;
    trimmed(this.parts, this.most);
    this.length = this.parts.reduce((sum, { text: kept }) => sum + kept.length, 0);
  }
}

/** Takes from the beginning what is too much, up to the end of a line. */
function trimmed(parts: { command: string; text: string; cut?: true }[], most: number): RunOutput[] {
  let much = parts.reduce((sum, { text }) => sum + text.length, 0) - most;
  for (const part of parts) {
    if (much <= 0) break;
    const { length } = part.text, line = part.text.indexOf('\n', much - 1) + 1;
    part.text = part.text.slice(much >= length ? length : line > 0 && line < length ? line : much).replace(/^[\uDC00-\uDFFF]/, '');
    much -= length - part.text.length;
    if (length) part.cut = true;
  }
  return parts;
}

interface Active {
  request: RunRequest;
  run: CommandRun;
  output: Output;
  begun: boolean;
  stopped: boolean;
  /** Ends the command that runs now. */
  end?: () => void;
  /** Process groups of commands that ended, with programs in them that did not. */
  left: number[];
  done: Promise<CommandRun>;
  finish(run: CommandRun): void;
}

type Kept = Partial<Record<RunKind, CommandRun>>;

const runStates = ['waiting', 'running', 'passed', 'failed', 'stopped'];

/** A run of the file. One that was open when the daemon was gone is a stopped one. */
function keptRun(value: unknown): CommandRun | undefined {
  const run = value as CommandRun | null | undefined;
  if (!run || typeof run !== 'object' || !runStates.includes(run.state) || typeof run.at !== 'number' || !Array.isArray(run.commands)) return undefined;
  if (!run.commands.every(command => command && typeof command === 'object' && typeof command.text === 'string' && typeof command.state === 'string')) return undefined;
  return run.state === 'waiting' || run.state === 'running' ? closed({ ...run, state: 'stopped' }) : run;
}

/** Of a run that is over, no command waits or runs. */
function closed(run: CommandRun): CommandRun {
  const commands = run.commands.map((command): RunCommand => {
    if (command.state === 'running') return { ...command, state: 'stopped' };
    return command.state === 'waiting' ? { ...command, state: 'skipped' } : command;
  });
  return { ...run, commands };
}

/**
 * Whether there is still a program in the group. On Windows a group is not known. EPERM is a group with programs that take no signal from here: on
 * macOS also those that ended a moment ago, until the system has put them away.
 */
function groupLives(pid: number): boolean {
  if (windows) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); } catch { /* It is gone. */ }
}

export class CommandRuns {
  /** A run began, went on to another command, or ended. */
  onChange: ((agent: string, kind: RunKind) => void) | undefined;

  private readonly folder: string;
  private readonly now: () => number;
  private readonly graceMs: number;
  private readonly outputLength: number;
  /** In the order they were asked for. One for each agent. */
  private readonly open = new Map<string, Active>();
  /** What is in the files, as far as it was read. */
  private readonly kept = new Map<string, Kept>();
  private disposed = false;

  constructor(private readonly options: CommandRunsOptions) {
    this.folder = join(options.dataFolder, runsFolder);
    this.now = options.now ?? Date.now;
    this.graceMs = options.graceMs ?? 2_000;
    this.outputLength = options.outputLength ?? limits.runOutput;
  }

  /** Resolves when the run is over, however it ended. */
  async run(request: RunRequest): Promise<CommandRun> {
    const { agent, kind, commands, tip } = request;
    if (this.disposed) throw new AgentsError(503, 'The daemon is stopping.');
    if (this.open.has(agent)) throw new AgentsError(409, 'Commands for this agent run already.');
    const run: CommandRun = { kind, state: 'waiting', at: this.now(), commands: commands.map(text => ({ text, state: 'waiting' })), ...(tip === undefined ? {} : { tip }) };
    let finish!: (run: CommandRun) => void;
    const done = new Promise<CommandRun>(resolve => { finish = resolve; });
    this.open.set(agent, { request, run, output: new Output(this.outputLength), begun: false, stopped: false, left: [], done, finish });
    this.changed(agent, run);
    this.next();
    return done;
  }

  /** The kind of the run that waits or runs for the agent now. */
  active(agent: string): RunKind | undefined {
    return this.open.get(agent)?.request.kind;
  }

  last(agent: string, kind: RunKind): CommandRun | undefined {
    const run = this.of(agent)[kind];
    return run && structuredClone(run);
  }

  /** What each command of the last run wrote so far; empty when there was none. */
  output(agent: string, kind: RunKind): RunOutput[] {
    const active = this.open.get(agent);
    if (active?.request.kind === kind) return active.output.read();
    const value = this.read(this.outputFile(agent, kind)) as { parts?: unknown } | undefined;
    const good = (part: unknown): part is RunOutput => !!part && typeof part === 'object' && typeof (part as RunOutput).command === 'string' && typeof (part as RunOutput).text === 'string';
    return Array.isArray(value?.parts) && value.parts.every(good) ? value.parts : [];
  }

  /** Ends the run of the agent, if it has one (of this kind), and resolves when its programs have ended. */
  async stop(agent: string, kind?: RunKind): Promise<void> {
    const active = this.open.get(agent);
    if (!active || (kind && active.request.kind !== kind)) return;
    active.stopped = true;
    if (active.begun) active.end?.();
    else this.over(active, 'stopped');
    await active.done;
  }

  /** The agent is removed: nothing of it stays. */
  async forget(agent: string): Promise<void> {
    await this.stop(agent);
    this.kept.delete(agent);
    for (const file of [this.file(agent), this.outputFile(agent, 'setup'), this.outputFile(agent, 'checks')]) rmSync(file, { force: true });
  }

  /** The daemon stops: the programs are its own, and end with it. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.open.keys()].map(agent => this.stop(agent)));
  }

  // ---- A run

  /** Begins the runs whose turn it is. */
  private next(): void {
    const running = [...this.open.values()].filter(({ begun }) => begun);
    for (const active of this.open.values()) {
      if (running.length >= (this.options.atOnce ?? 4)) return;
      const { alone } = active.request;
      if (active.begun || (alone !== undefined && running.some(other => other.request.alone === alone))) continue;
      active.begun = true;
      running.push(active);
      void this.perform(active);
    }
  }

  private async perform(active: Active): Promise<void> {
    const { request, run } = active;
    let state: 'passed' | 'failed' | 'stopped' = 'stopped';
    try {
      Object.assign(run, await request.begin?.());
      if (!active.stopped) {
        Object.assign(run, { state: 'running', at: this.now() });
        state = await this.commands(active);
      }
    } catch (error) {
      run.why = messageOf(error);
    }
    try {
      await Promise.all(active.left.map(pid => this.endGroup(pid)));
      if (state !== 'stopped' && request.end) {
        const spoiled = await request.end({ ...structuredClone(run), state });
        if (spoiled) run.spoiled = spoiled;
      }
    } catch (error) {
      run.spoiled = `It could not be looked at whether anything changed meanwhile: ${messageOf(error)}`;
    }
    this.over(active, active.stopped ? 'stopped' : state);
  }

  private async commands(active: Active): Promise<'passed' | 'failed' | 'stopped'> {
    const { request: { agent }, run } = active;
    for (const command of run.commands) {
      if (active.stopped) return 'stopped';
      Object.assign(command, { state: 'running', at: this.now() });
      active.output.begin(command.text);
      this.changed(agent, run);
      const { ms, ...ended } = await this.command(active, command.text);
      active.output.flush();
      Object.assign(command, ended, { ms });
      if (command.state !== 'passed') return command.state as 'failed' | 'stopped';
    }
    return 'passed';
  }

  /** One command, until its own program has ended, or all of its programs when it is stopped. */
  private command(active: Active, text: string): Promise<Pick<RunCommand, 'state' | 'code' | 'why'> & { ms: number }> {
    const { request: { folder, project }, output } = active, begun = performance.now(), since = Date.now();
    return new Promise(resolve => {
      let child: ChildProcess, ending: 'stopped' | 'late' | undefined, over = false;
      const timers: NodeJS.Timeout[] = [];
      const finish = (result: Pick<RunCommand, 'state' | 'code' | 'why'>) => {
        if (over) return;
        over = true;
        for (const timer of timers) clearTimeout(timer);
        active.end = undefined;
        // What a program that was left behind still writes is read by nobody.
        for (const stream of [child?.stdout, child?.stderr]) stream?.destroy();
        resolve({ ...result, ms: Math.round(performance.now() - begun) });
      };
      const failed = (error: unknown) => {
        output.add('error', `${messageOf(error)}\n`);
        finish({ state: 'failed', why: 'start' });
      };
      try {
        // A group of its own: ending only the shell leaves the command that it started running.
        child = spawn(text, { shell: windows ? true : '/bin/sh', cwd: folder, env: commandEnvironment(project), stdio: ['ignore', 'pipe', 'pipe'], detached: !windows, windowsHide: true });
      } catch (error) {
        failed(error);
        return;
      }
      const end = (why: 'stopped' | 'late') => {
        if (ending || over) return;
        ending = why;
        void (child.pid === undefined ? Promise.resolve() : this.endGroup(child.pid, since)).then(() => finish(why === 'late' ? { state: 'failed', why } : { state: 'stopped' }));
      };
      active.end = () => end('stopped');
      timers.push(setTimeout(() => end('late'), this.options.commandMs ?? 30 * 60_000));
      follow(child.stdout!, piece => output.add('out', piece));
      follow(child.stderr!, piece => output.add('err', piece));
      child.on('error', failed);
      const result = (code: number | null): Pick<RunCommand, 'state' | 'code' | 'why'> => (code === null ? { state: 'failed', why: 'signal' } : { state: code === 0 ? 'passed' : 'failed', code });
      child.on('exit', code => {
        if (ending) return;
        if (child.pid !== undefined && groupLives(child.pid)) active.left.push(child.pid);
        // `close` waits for the output, which a program that was left behind can keep open for ever.
        timers.push(setTimeout(() => finish(result(code)), Math.min(this.graceMs, 500)));
      });
      child.on('close', code => { if (!ending) finish(result(code)); });
      if (active.stopped) end('stopped');
    });
  }

  /** Asks the programs of a group to end, makes them, and waits until they are gone. `since`: when the first of them was started, for Windows. */
  private async endGroup(pid: number, since?: number): Promise<void> {
    if (windows) {
      const late = await endTree(pid, since);
      if (late) this.options.log(`runs: ${late} of the programs of ${pid} began while the others were ended, and were ended after them`);
      return;
    }
    const gone = async (ms: number) => {
      for (const until = performance.now() + ms; groupLives(pid); await pause(10)) if (performance.now() > until) return false;
      return true;
    };
    signalGroup(pid, 'SIGTERM');
    if (await gone(this.graceMs)) return;
    signalGroup(pid, 'SIGKILL');
    if (!await gone(1_000)) this.options.log(`runs: a program of the group ${pid} did not end`);
  }

  private over(active: Active, state: 'passed' | 'failed' | 'stopped'): void {
    const { request: { agent, kind }, output } = active;
    if (this.open.get(agent) !== active) return;
    const run = active.run = closed({ ...active.run, state });
    this.write(this.outputFile(agent, kind), { version: 1, parts: output.read() });
    this.open.delete(agent);
    this.changed(agent, run);
    active.finish(structuredClone(run));
    if (!this.disposed) this.next();
  }

  // ---- What is kept

  private changed(agent: string, run: CommandRun): void {
    const runs = this.of(agent);
    runs[run.kind] = run;
    this.write(this.file(agent), { version: 1, ...runs });
    this.onChange?.(agent, run.kind);
  }

  private of(agent: string): Kept {
    let runs = this.kept.get(agent);
    if (!runs) {
      const value = this.read(this.file(agent)) as { setup?: unknown; checks?: unknown } | undefined, setup = keptRun(value?.setup), checks = keptRun(value?.checks);
      this.kept.set(agent, runs = { ...(setup ? { setup } : {}), ...(checks ? { checks } : {}) });
    }
    return runs;
  }

  private file(agent: string): string { return join(this.folder, `${agent}.json`); }
  private outputFile(agent: string, kind: RunKind): string { return join(this.folder, `${agent}.${kind}.json`); }

  private read(file: string): unknown {
    try {
      const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
      return value && typeof value === 'object' ? value : undefined;
    } catch {
      return undefined;
    }
  }

  /** A run does not end because the disk is full. */
  private write(file: string, value: unknown): void {
    try {
      mkdirSync(this.folder, { recursive: true, mode: 0o700 });
      writePrivateFile(file, JSON.stringify(value));
    } catch (error) {
      this.options.log(`runs: could not save ${file}: ${messageOf(error)}`);
    }
  }
}

/** Reads a stream, at most 1 MB in 50 ms: a command that writes without end would otherwise leave the daemon no time for anything else. */
function follow(stream: Readable, read: (piece: string) => void): void {
  let much = 0, timer: NodeJS.Timeout | undefined;
  stream.setEncoding('utf8');
  stream.on('error', () => undefined);
  stream.on('data', (piece: string) => {
    read(piece);
    much += piece.length;
    timer ??= setTimeout(() => {
      timer = undefined;
      much = 0;
      stream.resume();
    }, 50).unref();
    if (much > 256 * 1024) stream.pause();
  });
}
