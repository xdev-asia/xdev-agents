import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Banner, Button, CopyButton, Dialog, FormDialog, StatusDot, Textarea } from '@xdev-asia/ui';
import { useRequest } from './AgentDialogs';
import { useAgents, useNow } from './agents-data';
import { agentState, projectName } from './agents-view';
import type { CommandRun, OutputAnswer, ProjectsAnswer, PublicAgent, PublicProject, RunKind } from './api-types';
import { plainText } from './changes-view';
import { Loaded, notify, useApi, useLoad } from './common';
import { useDialogFocus, useReturnFocus } from './focus';
import { commandLines, commandState, failure, isActive, linesProblem, setupState } from './runs-view';

function CommandResult({ command, now }: { command: CommandRun['commands'][number]; now: number }): ReactNode {
  const { word, tone, time } = commandState(command, now);
  return <span className="app-state"><StatusDot tone={tone} label={word} />{time ? <span className="app-state-time">{time}</span> : null}</span>;
}

/** The commands of a run in their order, each with what became of it. */
export function RunList({ run, label }: { run: CommandRun; label: string }): ReactNode {
  const now = useNow();
  return (
    <ul className="app-run" aria-label={label}>
      {run.commands.map((command, index) => (
        <li key={index}><span className="app-mono app-text">{command.text}</span><CommandResult command={command} now={now} /></li>
      ))}
    </ul>
  );
}

/** Text of a program with its lines, and a name for each character that is not seen. */
const plainLines = (text: string): string => text.split('\n').map(plainText).join('\n');
/** How long the page waits before it reads the output of a run again that is not over. */
const againMs = 1_500;

/** What the commands of the last run wrote. It goes on while they run, and stays at the end unless the person went up in it. */
export function OutputDialog({ agent: { id, name }, kind, onClose }: { agent: PublicAgent; kind: RunKind; onClose: () => void }): ReactNode {
  const api = useApi();
  const now = useNow();
  const heard = useAgents().agents.find(agent => agent.id === id)?.[kind];
  const { state, reload } = useLoad(() => api.post<OutputAnswer>('/api/agents/output', { agent: id, kind }), [id, kind]);
  const content = useRef<HTMLDivElement>(null), box = useRef<HTMLDivElement>(null), atEnd = useRef(true);
  useDialogFocus(content);
  const answer = state.status === 'ready' ? state.data : undefined, active = isActive(answer?.run);
  // Not as one of the things that are loaded: the text would go and come back, without the place where the person reads.
  const step = heard && `${heard.at} ${heard.state}`, read = useRef(step);
  useEffect(() => { if (read.current !== step) { read.current = step; reload(); } }, [step, reload]);
  useEffect(() => {
    if (!active) return undefined;
    const timer = setTimeout(reload, againMs);
    return () => clearTimeout(timer);
  }, [active, state, reload]);
  useLayoutEffect(() => { if (box.current && atEnd.current) box.current.scrollTop = box.current.scrollHeight; }, [answer]);
  const all = answer?.output.map(({ command, text }) => `$ ${command}\n${text}`).join('\n') ?? '';
  return (
    <Dialog
      modal size="wide" title={`${kind === 'setup' ? 'Set-up' : 'Checks'} of ${name}`} onCancel={onClose}
      actions={<>{all ? <CopyButton value={all} labels={{ copy: 'Copy all' }} /> : null}<Button variant="primary" onClick={onClose}>Close</Button></>}
    >
      <div ref={content}>
        <Loaded state={state} reload={reload} what="output">
          {({ run, output }) => (
            <div
              ref={box} className="app-output" role="region" aria-label="Output" tabIndex={0}
              onScroll={event => { const { scrollTop, scrollHeight, clientHeight } = event.currentTarget; atEnd.current = scrollHeight - scrollTop - clientHeight < 24; }}
            >
              {output.length ? output.map(({ command, text, cut }, index) => (
                <section key={index}>
                  <div className="app-output-head">
                    <span className="app-mono app-text">{command}</span>
                    {run?.commands[index] ? <CommandResult command={run.commands[index]} now={now} /> : null}
                  </div>
                  {cut ? <p className="app-muted">The beginning is not kept, because there is too much of it.</p> : null}
                  {text.trim() ? <pre>{plainLines(text)}</pre> : <p className="app-muted">{run?.commands[index]?.state === 'running' ? 'It wrote nothing yet.' : 'It wrote nothing.'}</p>}
                </section>
              )) : <p className="app-muted">{run?.why ? `Nothing was run. ${run.why}` : active ? 'It waits for other commands.' : 'There is no output.'}</p>}
            </div>
          )}
        </Loaded>
      </div>
    </Dialog>
  );
}

/** The two lists of a project. They are read when it opens: another page may have changed them. `begin`: the one the keyboard starts in. */
export function CommandsDialog({ path, begin = 'setup', onSaved, onClose }: { path: string; begin?: RunKind; onSaved: () => void; onClose: () => void }): ReactNode {
  const api = useApi();
  const { state, reload } = useLoad(async (): Promise<PublicProject> => {
    const project = (await api.get<ProjectsAnswer>('/api/projects')).projects.find(item => item.path === path);
    if (!project) throw new Error(`${projectName(path)} is not on the Projects page any more.`);
    return project;
  }, [path]);
  if (state.status === 'ready') return <CommandsForm project={state.data} begin={begin} onSaved={onSaved} onClose={onClose} />;
  return <Dialog modal title={`Commands of ${projectName(path)}`} actions={<Button onClick={onClose}>Close</Button>} onCancel={onClose}><Loaded state={state} reload={reload} what="commands">{() => null}</Loaded></Dialog>;
}

function CommandsForm({ project, begin, onSaved, onClose }: { project: PublicProject; begin: RunKind; onSaved: () => void; onClose: () => void }): ReactNode {
  const api = useApi();
  const [text, setText] = useState(() => ({ setup: project.commands?.setup.join('\n') ?? '', checks: project.commands?.checks.join('\n') ?? '' }));
  const { busy, error, run } = useRequest();
  const content = useRef<HTMLDivElement>(null);
  useReturnFocus();
  useDialogFocus(content);
  const lists = { setup: commandLines(text.setup), checks: commandLines(text.checks) };
  const wrong = { setup: linesProblem(lists.setup), checks: linesProblem(lists.checks) };
  // What is set cannot be shown, and saving would take it away unseen.
  const closed = project.commandsProblem ?? (project.trusted ? undefined : `${project.name} is not trusted, and commands can be set only in a trusted project.`);
  const field = (kind: RunKind, label: string, placeholder: string, hint: string): ReactNode => (
    <Textarea
      mono label={label} rows={4} value={text[kind]} disabled={!!closed} autoFocus={kind === begin} spellCheck={false} autoCapitalize="off" autoCorrect="off"
      placeholder={placeholder} hint={hint} error={wrong[kind]} onChange={event => setText({ ...text, [kind]: event.target.value })}
    />
  );
  return (
    <FormDialog
      title={`Commands of ${project.name}`} submitLabel="Save" labels={{ saving: 'Saving…' }} busy={busy} submitDisabled={!!closed || !!wrong.setup || !!wrong.checks} onCancel={onClose}
      error={error ? `The commands were not saved. ${error}` : undefined}
      onSubmit={() => {
        void run(async () => {
          await api.post('/api/projects/commands', { path: project.path, ...lists });
          notify('Commands saved.');
          onSaved();
          onClose();
        });
      }}
    >
      <div className="app-stack" ref={content}>
        {closed ? <Banner tone="warn" title="The commands cannot be changed now">{closed}</Banner> : null}
        {field('setup', 'Set-up, once in each new worktree', 'npm ci', 'An agent starts when all of them passed.')}
        {field('checks', 'Checks, before a merge', 'npm run types\nnpm test', 'They run when you press Run checks in the changes of an agent.')}
        <div className="app-part">
          <p className="app-muted">One command on each line. They run one after the other, on this computer, without asking. The first one that fails ends the run.</p>
          <p className="app-muted">Checks run code that the agents wrote.</p>
        </div>
      </div>
    </FormDialog>
  );
}

/** Says that the worktree of an agent gets ready, or what went wrong there. Nothing for one that was started since. */
export function SetupBanner({ agent, busy, onOutput, onAnyway }: { agent: PublicAgent; busy: boolean; onOutput: () => void; onAnyway: () => void }): ReactNode {
  const { setup } = agent, state = agentState(agent) === 'stopped' ? setupState(agent) : undefined;
  if (!setup || (state !== 'runs' && state !== 'failed')) return null;
  const output = <Button size="sm" onClick={onOutput}>Show output</Button>;
  if (state === 'runs') {
    // No banner: that is read out at each change, and here the time changes every second.
    return (
      <section className="app-part app-run-box" aria-label="Set-up">
        <div className="app-part-head"><h2 className="app-strong">{agent.name} gets ready</h2>{output}</div>
        <p className="app-muted">{setup.state === 'waiting' ? 'The set-up of the project waits for the commands of other agents.' : 'The set-up of the project runs in its worktree.'}</p>
        <RunList run={setup} label="Set-up" />
      </section>
    );
  }
  return (
    <Banner tone="warn" title={<span className="app-text">{failure(setup)}</span>} action={<span className="app-tags">{output}<Button size="sm" busy={busy} onClick={onAnyway}>Start anyway</Button></span>}>
      <div className="app-part"><p className="app-text">{`${agent.name} was not started, because its worktree may not be ready. Try again runs the set-up from its first command.`}</p><RunList run={setup} label="Set-up" /></div>
    </Banner>
  );
}
