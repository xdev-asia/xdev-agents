import type { ReactNode } from 'react';
import { Banner, Button } from '@xdev-asia/ui';
import { count } from './agents-view';
import type { AgentChanges, PublicAgent } from './api-types';
import { plainText } from './changes-view';
import { RunList } from './RunParts';
import { failure, isActive } from './runs-view';

/** What the person can do about something: a button that asks the agent, or what they do themselves. */
export interface Offer { button?: ReactNode; text?: ReactNode }

/** The checks of the project for the last commit of an agent: what they said, and the ways to run and to set them. */
export function ChecksPart({ agent, changes, busy, fix, bringIn, onRun, onStop, onOutput, onSet }: {
  agent: PublicAgent; changes: AgentChanges; busy: boolean;
  /** For a check that failed for this commit, and for commits of the project that the branch does not have. */
  fix: Offer; bringIn: Offer;
  onRun: () => void; onStop: () => void; onOutput: () => void; onSet: () => void;
}): ReactNode {
  const { checks: { commands, problem, run, old, passed, noRun }, tip, into, behind } = changes, active = isActive(run), none = !commands.length && !problem && !active;
  const result = !run ? '' : old ? `${old} It does not count.` : run.state === 'stopped' ? `They were stopped${run.why ? `: ${run.why}` : '.'}`
    : passed ? `${commands.length === 1 ? 'It passed' : 'All of them passed'} for this commit.` : run.state === 'failed' ? `${failure(run)}.` : '';
  const set = <Button size="sm" onClick={onSet}>Set checks…</Button>;
  return (
    <section className="app-part app-run-box app-checks" aria-label="Checks">
      <div className="app-part-head">
        <h3 className="app-strong">{none ? 'Checks' : <>Checks for <span className="app-mono">{tip.slice(0, 7)}</span></>}</h3>
        <span className="app-tags">
          {none || problem ? null : active
            ? <Button size="sm" icon="stop" busy={busy} onClick={onStop}>Stop checks</Button>
            : <Button size="sm" icon="play" busy={busy} disabled={!!noRun} onClick={onRun}>{run ? 'Run checks again' : 'Run checks'}</Button>}
          {set}
        </span>
      </div>
      {none ? <p className="app-muted">None are set for this project. They are commands, such as its tests, that you can run before a merge.</p> : null}
      {problem ? <Banner tone="warn" title="The checks could not be read"><span className="app-text">{problem}</span></Banner> : null}
      {run && !none && !problem ? (
        <>
          <RunList run={run} label="Checks" />
          {active ? <p className="app-muted">{run.state === 'waiting' ? 'They wait for other commands of this project or of other agents.' : `Messages for ${agent.name} wait until they are over.`}</p> : null}
          <div role="status">{active ? null : <p className="app-text">{result}</p>}</div>
          {fix.text}
          {run.state === 'waiting' ? null : <span className="app-tags"><Button size="sm" onClick={onOutput}>Show output</Button>{fix.button}</span>}
        </>
      ) : null}
      {!none && !problem && !active && noRun ? <p className="app-muted app-text">{`They cannot run now. ${noRun}`}</p> : null}
      {!none && behind && into !== undefined ? (
        <>
          <p className="app-text">{`${plainText(into)} has ${count(behind, 'commit')} that ${agent.name} does not have, so the checks do not see ${behind === 1 ? 'it' : 'them'}.`}</p>
          {bringIn.text}
          {bringIn.button ? <div>{bringIn.button}</div> : null}
        </>
      ) : null}
    </section>
  );
}
