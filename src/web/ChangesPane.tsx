import { memo, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Banner, Button, DiffStat, EmptyState, Icon } from '@xdev-asia/ui';
import { useAgents } from './agents-data';
import { agentState, count, messageRequest, messageTarget, projectName, sendHint, shortName } from './agents-view';
import type { AgentChanges, AgentState, ChangedFile, ChangesAnswer, FileChanges, FileChangesAnswer, MergeAnswer, OutputAnswer, PublicAgent, RunCommand } from './api-types';
import {
  bringInWords, byHand, checkQuestion, commitWords, diffLines, fixWords, kindWords, lineWord, mention, mergeOffer, noLines, plainText, resolveWords, withLatestRun, type DiffLine
} from './changes-view';
import { ChecksPart, type Offer } from './ChecksPart';
import { ConfirmDialog, Loaded, messageOf, notify, useApi, useLoad, type ConfirmRequest } from './common';
import { CommandsDialog, OutputDialog } from './RunParts';
import { failedCommand, isActive } from './runs-view';

/** How many lines of a file are drawn at a time: one can have a hundred thousand of them. */
const linesShown = 1_000;

/** One line of a file. It is drawn again only when it changes, or when the way with the arrow keys comes to it or leaves it. */
const Line = memo(function Line({ line, index, id, stop, pick }: { line: DiffLine; index: number; id: string; /** Tab stops at this one. */ stop: boolean; pick: boolean }): ReactNode {
  if (line.kind === 'part' || line.kind === 'note') return <div className="app-diff-line" data-kind={line.kind}><span className="app-text app-diff-rest">{plainText(line.text)}</span></div>;
  const numbers = <><span className="app-diff-old">{line.old}</span><span className="app-diff-new">{line.new}</span></>;
  const text = `${id}-${index}`;
  return (
    <div className="app-diff-line" data-kind={line.kind}>
      {pick
        ? <button type="button" className="app-diff-number" data-line={index} tabIndex={stop ? 0 : -1} aria-label={lineWord(line)} aria-describedby={text}>{numbers}</button>
        : <span className="app-diff-number">{numbers}</span>}
      <span className="app-diff-sign" {...(pick || line.kind === 'same' ? { 'aria-hidden': true } : { role: 'img', 'aria-label': line.kind })}>{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ''}</span>
      <span className="app-text app-diff-text" id={text}>{plainText(line.text)}</span>
    </div>
  );
});

/** The lines of a file. Its numbers are one stop for Tab; the arrows go from line to line, and Enter or a click writes about one. */
const FileLines = memo(function FileLines({ file, text, onMention }: { file: ChangedFile; text: string; onMention?: (words: string) => void }): ReactNode {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => diffLines(text), [text]);
  const [most, setMost] = useState(linesShown);
  const [at, setAt] = useState(-1);
  const stops = useMemo(() => lines.slice(0, most).flatMap((line, index) => (line.new ?? line.old) === undefined ? [] : [index]), [lines, most]);
  const digits = useMemo(() => String(lines.reduce((highest, line) => Math.max(highest, line.old ?? 0, line.new ?? 0), 0)).length, [lines]);
  const stop = stops.includes(at) ? at : stops[0];
  if (!lines.length) return <p className="app-muted app-file-note">{noLines(file)}</p>;

  function move(event: KeyboardEvent): void {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || !(event.target as Element).closest('[data-line]')) return;
    const here = stops.indexOf(stop), last = stops.length - 1;
    const to = { ArrowDown: here + 1, ArrowUp: here - 1, PageDown: here + 20, PageUp: here - 20, Home: 0, End: last }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = stops[Math.min(last, Math.max(0, to))];
    setAt(next);
    box.current?.querySelector<HTMLElement>(`[data-line="${next}"]`)?.focus();
  }
  function choose(event: MouseEvent): void {
    const index = Number((event.target as Element).closest<HTMLElement>('[data-line]')?.dataset.line ?? NaN);
    if (!onMention || !lines[index]) return;
    setAt(index);
    onMention(mention(file, lines[index]));
  }
  return (
    <>
      <div ref={box} role="group" aria-label={`Lines of ${plainText(file.path)}`} className="app-diff" style={{ '--digits': digits } as CSSProperties} onKeyDown={move} onClick={choose}>
        {lines.slice(0, most).map((line, index) => <Line key={index} line={line} index={index} id={id} stop={index === stop} pick={!!onMention} />)}
      </div>
      {lines.length > most ? (
        <p className="app-file-note"><Button size="sm" onClick={() => setMost(value => value + linesShown)}>{`Show ${Math.min(linesShown, lines.length - most).toLocaleString('en')} more of ${lines.length.toLocaleString('en')} lines`}</Button></p>
      ) : null}
    </>
  );
});

/** The text of one file, read when it opens and again with each new list (`look`). */
function FileText({ agent, file, look, onMention }: { agent: PublicAgent; file: ChangedFile; look: AgentChanges; onMention?: (words: string) => void }): ReactNode {
  const api = useApi();
  const { path, from } = file;
  const { state, reload } = useLoad<FileChanges>(async () => (await api.post<FileChangesAnswer>('/api/agents/changes/file', { agent: agent.id, path, ...(from === undefined ? {} : { from }) })).file, [path, from]);
  const read = useRef(look);
  useEffect(() => { if (read.current !== look) { read.current = look; reload(); } }, [look, reload]);
  return (
    <Loaded state={state} reload={reload} what="text of this file">
      {({ text, cut, binary }) => (
        <>
          {cut ? <p className="app-muted app-file-note">This is only the beginning: the changes of this file are too long for this page. All of them are in <span className="app-mono app-path">{agent.worktree?.path}</span>.</p> : null}
          <FileLines file={binary ? { ...file, binary } : file} text={binary ? '' : text} onMention={onMention} />
        </>
      )}
    </Loaded>
  );
}

const FileRow = memo(function FileRow({ agent, file, look, onMention }: { agent: PublicAgent; file: ChangedFile; look: AgentChanges; onMention?: (words: string) => void }): ReactNode {
  const [open, setOpen] = useState(false);
  const panel = useId();
  return (
    <li>
      <button type="button" className="app-file" aria-expanded={open} aria-controls={open ? panel : undefined} onClick={() => setOpen(value => !value)}>
        <Icon name={open ? 'chevron' : 'chevron-right'} />
        <span className="app-file-kind" data-kind={file.kind}>{kindWords[file.kind]}</span>
        <span className="app-file-path">
          <span className="app-text">{plainText(file.path)}</span>
          {file.from === undefined ? null : <span className="app-text app-file-from">from {plainText(file.from)}</span>}
        </span>
        {file.binary ? <span className="app-small">Binary</span> : <DiffStat added={file.added ?? 0} removed={file.removed ?? 0} />}
      </button>
      {open ? <div id={panel} className="app-file-text"><FileText agent={agent} file={file} look={look} onMention={onMention} /></div> : null}
    </li>
  );
});

type Conflict = Extract<MergeAnswer, { conflict: unknown }>['conflict'];
/** A question in the middle of a turn does not end it. */
const inTurn = (state: AgentState): boolean => state === 'working' || state === 'needs';

/**
 * What an agent changed in its worktree, and the merge into the branch of the project. It stays while the terminal is shown (`shown`), with
 * the files that are open, and reads the list again when it comes back.
 */
export const ChangesPane = memo(function ChangesPane({ agent, shown, onFiles, onMention, onCommands }: {
  agent: PublicAgent; shown: boolean;
  /** How many files changed, as far as that is known. Must keep its identity, and `onMention` too. */
  onFiles: (files: number | undefined) => void; onMention: (words: string) => void;
  /** The commands of the project were saved. */
  onCommands: () => void;
}): ReactNode {
  const api = useApi();
  const { tasks, send } = useAgents();
  const [looking, setLooking] = useState(false);
  const looks = useRef(0);
  const { state, reload } = useLoad<AgentChanges>(async () => {
    const look = ++looks.current;
    setLooking(true);
    try { return (await api.post<ChangesAnswer>('/api/agents/changes', { agent: agent.id })).changes; } finally { if (look === looks.current) setLooking(false); }
  }, [agent.id]);
  const [question, setQuestion] = useState<ConfirmRequest>();
  const [conflict, setConflict] = useState<Conflict & { tip: string }>();
  /** What it is being asked to do, and what it was asked and whose turn did not end since. */
  const [asking, setAsking] = useState<string>();
  const [asked, setAsked] = useState<string>();
  const [dialog, setDialog] = useState<'output' | 'commands'>();
  const [checking, setChecking] = useState(false);

  const does = agentState(agent), { since } = agent.status;
  const before = useRef({ shown, does, since });
  useEffect(() => {
    const was = before.current;
    before.current = { shown, does, since };
    // A short turn can begin and end between two looks of this page: then only the time of the state tells of it.
    const again = was.does === does && was.since !== since;
    if (!inTurn(does) && (inTurn(was.does) || again)) setAsked(undefined);
    if (!shown) return;
    // Also when it comes to rest from another state: a merge is possible only then, and the list says whether it is.
    if (!was.shown || (was.does !== does && was.does === 'working') || ((was.does !== does || again) && (does === 'idle' || does === 'stopped'))) reload();
  }, [shown, does, since, reload]);

  // The page hears of each step of a run, but only the list says whether the end of it counts.
  // Quick ones can be over before it hears of their begin.
  const over = agent.checks && !isActive(agent.checks) ? `${agent.checks.at} ${agent.checks.state}` : undefined, known = useRef(over);
  useEffect(() => {
    if (over === undefined || over === known.current) return;
    known.current = over;
    if (shown) reload();
  }, [over, shown, reload]);

  const changes = state.status === 'ready' ? state.data : undefined;
  useEffect(() => { onFiles(changes?.total.files); }, [changes, onFiles]);

  // The button of a merge goes with it, or with the list after it. The keyboard then goes on from this pane, and not from the top of the page.
  const pane = useRef<HTMLDivElement>(null), merged = useRef(false);
  useEffect(() => {
    if (question || !merged.current || document.activeElement !== document.body) return;
    merged.current = false;
    pane.current?.focus({ preventScroll: true });
  }, [question, conflict, changes]);

  async function ask(text: () => string | Promise<string>, what: string): Promise<void> {
    setAsking(what);
    try {
      const { path, body } = messageRequest(agent, messageTarget(agent, tasks), await text());
      await send(path, body);
      setAsked(what);
      notify(`${agent.name} was asked to ${what}.`);
    } catch (failure) { notify(`${agent.name} was not asked.`, 'danger', messageOf(failure)); } finally { setAsking(undefined); }
  }

  async function check(path: 'checks' | 'checks/stop'): Promise<void> {
    setChecking(true);
    // Why it was refused is in the next list too.
    try { await api.post(`/api/agents/${path}`, { agent: agent.id }); } catch (failure) { notify(path === 'checks' ? 'The checks did not begin.' : 'The checks were not stopped.', 'danger', messageOf(failure)); } finally { setChecking(false); reload(); }
  }

  /** The failed command with what it wrote, read when the agent is asked. */
  const toFix = (command: RunCommand, index: number) => async (): Promise<string> => {
    const { output } = await api.post<OutputAnswer>('/api/agents/output', { agent: agent.id, kind: 'checks' });
    return fixWords(command, output[index]?.text ?? '');
  };

  function merge(into: string, changes: AgentChanges): void {
    const { tip, branch = agent.worktree?.branch ?? '', total } = changes, checks = checkQuestion(changes);
    setQuestion({
      title: `Merge into ${shortName(plainText(into))}?`, confirmLabel: checks?.anyway ? 'Merge anyway' : 'Merge',
      body: (
        <>
          {checks?.anyway ? <Banner tone="warn" title={<span className="app-text">{checks.text}</span>} /> : checks ? <p className="app-text">{checks.text}</p> : null}
          <p>The work of {agent.name} on <span className="app-mono app-path">{plainText(branch)}</span>, {count(total.files, 'file')}, goes into <span className="app-mono app-path">{plainText(into)}</span> in the folder of the project:</p>
          <p className="app-box app-mono app-path">{agent.project}</p>
          <p>That makes a merge commit on this computer. Nothing is pushed, and the branch of {agent.name} stays.</p>
        </>
      ),
      run: async () => {
        let answer: MergeAnswer;
        merged.current = true;
        // What was looked at may be old by now, which the next list shows.
        try { answer = await api.post<MergeAnswer>('/api/agents/merge', { agent: agent.id, tip, into, ...(checks?.anyway ? { anyway: true } : checks ? { behind: changes.behind ?? 0 } : {}) }); } catch (failure) { reload(); throw failure; }
        if ('conflict' in answer) { setAsked(undefined); setConflict({ ...answer.conflict, tip }); return; }
        notify(`Merged into ${plainText(answer.merged.into)}.`, 'ok', `The commit is ${answer.merged.commit.slice(0, 10)}. It was not pushed.`);
        reload();
      }
    });
  }

  /** What the person does about it: a button that asks the agent, or the words for its terminal. */
  function request(label: string, words: string, what: string, text: () => string | Promise<string> = () => words): Offer {
    const hand = byHand(agent);
    if (hand) return { text: <><p className="app-text">{hand.text}</p>{hand.type ? <p className="app-box app-mono app-text">{plainText(words)}</p> : null}</> };
    if (asked !== undefined && asked !== what) return {};
    if (asked) return { text: <p className="app-text">{`${agent.name} was asked to ${what}. The list is read again when it is done. ${does === 'idle' || inTurn(does) ? '' : sendHint(agent)}`.trim()}</p> };
    return { button: <Button size="sm" busy={asking === what} disabled={asking !== undefined && asking !== what} onClick={() => { void ask(text, what); }}>{label}</Button> };
  }

  function checksPart(changes: AgentChanges): ReactNode {
    const { checks: { old, run }, behind, into } = changes, failed = !old && run?.state === 'failed' ? failedCommand(run) : undefined;
    return (
      <ChecksPart
        agent={agent} changes={changes} busy={checking} onRun={() => { void check('checks'); }} onStop={() => { void check('checks/stop'); }}
        onOutput={() => setDialog('output')} onSet={() => setDialog('commands')}
        fix={failed && run ? request('Ask to fix', `Run \`${failed.text}\`, repair why it fails, and commit.`, 'repair it', toFix(failed, run.commands.indexOf(failed))) : {}}
        bringIn={behind && into !== undefined ? request(`Ask to bring in ${shortName(plainText(into))}`, bringInWords(into), `bring in ${shortName(plainText(into))}`) : {}}
      />
    );
  }

  function mergePart(changes: AgentChanges): ReactNode {
    if (conflict && conflict.tip === changes.tip) {
      const { button, text } = request('Ask to resolve', resolveWords(conflict), 'resolve it');
      return (
        <Banner tone="warn" title="Not merged: there is a conflict" action={button}>
          <div className="app-part">
            <p className="app-text">{`${agent.name} and ${plainText(conflict.into)} changed the same lines. The folder of the project is as it was.`}</p>
            <ul className="app-conflicts">{conflict.files.map(file => <li key={file} className="app-text app-mono">{plainText(file)}</li>)}</ul>
            {text}
          </div>
        </Banner>
      );
    }
    const offer = mergeOffer(agent, changes);
    if ('into' in offer) return <div><Button variant="primary" icon="merge" onClick={() => merge(offer.into, changes)}>{`Merge into ${shortName(plainText(offer.into))}`}</Button></div>;
    const { button, text } = offer.commit ? request('Ask to commit', commitWords, 'commit') : {};
    return <div className="app-changes-merge"><p className="app-text">{offer.text}</p>{text}{button}</div>;
  }

  const hand = !!byHand(agent);
  return (
    <div ref={pane} role="group" aria-label={`Changes of ${agent.name}`} tabIndex={-1} data-focus-home="" className="app-changes">
      <Loaded state={state} reload={reload} what="changes">
        {listed => {
          const changes = withLatestRun(listed, agent), { files, total, uncommitted, into } = changes, none = !files.length && !uncommitted;
          const refresh = <Button size="sm" icon="refresh" busy={looking} onClick={() => { setConflict(undefined); setAsked(undefined); reload(); }}>Refresh</Button>;
          const since = into === undefined ? projectName(agent.project) : plainText(into);
          if (none) {
            return (
              <>
                <EmptyState size="center" icon="diff" title={`${agent.name} changed nothing`} hint={<span className="app-text">{`Its files are as in the last commit that it shares with ${since}.`}</span>} actions={refresh} />
                {changes.noMerge ? null : <>{checksPart(changes)}{mergePart(changes)}</>}
              </>
            );
          }
          return (
            <>
              <div className="app-changes-head">
                <h2 className="app-group app-changes-title">{count(total.files, 'file')} <DiffStat added={total.added} removed={total.removed} /></h2>
                {refresh}
                <p className="app-muted app-text">{`Since the branch of ${agent.name} left ${since}${uncommitted ? ', with what is not committed yet' : ''}.${hand ? '' : ' Choose the number of a line to write about it; the arrow keys go from line to line.'}`}</p>
              </div>
              {checksPart(changes)}
              {mergePart(changes)}
              <ul className="app-files" aria-label="Changed files">
                {files.map(file => <FileRow key={`${file.kind} ${file.path}`} agent={agent} file={file} look={changes} onMention={hand ? undefined : onMention} />)}
              </ul>
              {total.files > files.length ? <p className="app-muted">{`The first ${files.length.toLocaleString('en')} of ${total.files.toLocaleString('en')} files are shown. All of them are in `}<span className="app-mono app-path">{agent.worktree?.path}</span>.</p> : null}
            </>
          );
        }}
      </Loaded>
      {question ? <ConfirmDialog request={question} onClose={() => setQuestion(undefined)} /> : null}
      {dialog === 'output' ? <OutputDialog agent={agent} kind="checks" onClose={() => setDialog(undefined)} /> : null}
      {dialog === 'commands' ? <CommandsDialog path={agent.project} begin="checks" onSaved={() => { reload(); onCommands(); }} onClose={() => setDialog(undefined)} /> : null}
    </div>
  );
});
