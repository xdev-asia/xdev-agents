import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Banner, Field, FormDialog, Select } from '@xdev-asia/ui';
import { limits } from '../daemon/agent-types';
import { useRequest } from './AgentDialogs';
import { useAgents } from './agents-data';
import { agentState } from './agents-view';
import type { PublicAgent } from './api-types';
import { notify } from './common';
import { useDialogFocus, useReturnFocus } from './focus';
import { chosenModel, modelChoice, modelNames, modelProblem, type ModelChoice } from './runs-view';

/** The model of an agent: that of its account, one by its short name, or one that is typed. */
export function ModelField({ value, error, onChange }: { value: ModelChoice; error?: string; onChange: (value: ModelChoice) => void }): ReactNode {
  return (
    <>
      <Select
        label="Model" value={value.pick} onChange={event => onChange({ ...value, pick: event.target.value })}
        hint={value.pick === '' || value.pick === 'other' ? undefined : 'The newest one of that name.'}
        options={[{ value: '', label: 'As the account' }, ...modelNames.map(({ id, name }) => ({ value: id, label: name })), { value: 'other', label: 'Another…' }]}
      />
      {value.pick === 'other' ? (
        <Field
          label="Name of the model" autoComplete="off" spellCheck={false} maxLength={limits.model} value={value.typed} placeholder="claude-opus-5-6" error={error}
          onChange={event => onChange({ ...value, typed: event.target.value })} hint="As you would write it after /model. A wrong name is only seen in the first turn."
        />
      ) : null}
    </>
  );
}

export function ModelDialog({ agent, onClose }: { agent: PublicAgent; onClose: () => void }): ReactNode {
  const { send } = useAgents();
  const [choice, setChoice] = useState(() => modelChoice(agent.model));
  const [tries, setTries] = useState(0);
  const { busy, error, run } = useRequest();
  const content = useRef<HTMLDivElement>(null);
  useReturnFocus();
  useDialogFocus(content);
  const wrong = modelProblem(choice), model = chosenModel(choice), runs = agentState(agent) !== 'stopped';
  useEffect(() => { if (tries) content.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(); }, [tries]);
  // Measured: a conversation that goes on without the option keeps its last model.
  const back = choice.pick === '' && !!(agent.model ?? agent.modelUsed);
  return (
    <FormDialog
      title={`Model of ${agent.name}`} submitLabel="Save" labels={{ saving: 'Saving…' }} busy={busy} submitDisabled={model === agent.model} onCancel={onClose}
      error={error ? `The model was not changed. ${error}` : undefined}
      onSubmit={() => {
        if (wrong) { setTries(tries + 1); return; }
        void run(async () => {
          await send('/api/agents/change', { agent: agent.id, model: model ?? null });
          notify('Model changed.', 'ok', runs ? `${agent.name} uses it from its next start on.` : undefined);
          onClose();
        });
      }}
    >
      <div className="app-stack" ref={content}>
        <ModelField value={choice} error={tries ? wrong : undefined} onChange={setChoice} />
        {agent.modelUsed ? <p className="app-muted">Its last turn used <span className="app-mono app-path">{agent.modelUsed}</span>.</p> : null}
        {runs ? <p className="app-muted">{agent.name} runs now, so a change counts from its next start on.</p> : null}
        {back ? <Banner tone="info" title="A conversation that has begun keeps its last model">To change the model of this one, choose a model by its name.</Banner> : null}
      </div>
    </FormDialog>
  );
}
