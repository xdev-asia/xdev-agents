import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Button, Field, Icon, Tag } from '@xdev-asia/ui';
import type { FolderList } from './api-types';
import { messageOf, useApi } from './common';

/**
 * A field for the path of a folder, with the folders of this computer to choose from: a click goes into a folder, and the folder one is in
 * is the one in the field. The list stands below the field and not in a dialog, because the field itself is mostly in one.
 */
export function FolderField({ label, value, onChange, error, hint, placeholder = 'C:\\work\\app or /home/me/app', hidden, autoFocus, disabled }: {
  label: string; value: string; onChange: (path: string) => void; error?: string; hint?: string; placeholder?: string; autoFocus?: boolean; disabled?: boolean;
  /** Lists hidden folders too, such as `.claude`. */
  hidden?: boolean;
}): ReactNode {
  const api = useApi();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<FolderList>();
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const asked = useRef(0);
  const rows = useRef<HTMLUListElement>(null);
  const up = useRef<HTMLButtonElement>(null);
  /** After a way that was taken in the list: where the keyboard goes on. */
  const next = useRef<{ from: string } | undefined>(undefined);
  useEffect(() => () => { asked.current = -1; }, []);

  useEffect(() => {
    if (!next.current || !list) return;
    const { from } = next.current;
    next.current = undefined;
    const buttons = [...rows.current?.querySelectorAll('button') ?? []];
    (buttons.find(button => button.dataset.path === from) ?? buttons[0] ?? up.current)?.focus();
  }, [list]);

  async function read(path: string | undefined): Promise<FolderList | undefined> {
    const mine = ++asked.current;
    setBusy(true);
    setProblem('');
    try {
      const answer = await api.post<FolderList>('/api/folders', { ...(path === undefined ? {} : { path }), ...(hidden ? { hidden } : {}) });
      if (mine !== asked.current) return undefined;
      setList(answer);
      return answer;
    } catch (failure) {
      if (mine === asked.current) setProblem(messageOf(failure));
      return undefined;
    } finally {
      if (mine === asked.current) setBusy(false);
    }
  }

  async function show(): Promise<void> {
    setOpen(true);
    const typed = value.trim(), before = asked.current + 1;
    // What stands in the field may be half a path: the home folder is a way on from there.
    if (typed && !await read(typed) && before === asked.current) await read(undefined);
    else if (!typed) await read(undefined);
  }

  async function go(path: string): Promise<void> {
    const from = list?.path ?? '';
    next.current = { from };
    const answer = await read(path);
    if (!answer) next.current = undefined;
    else if (answer.path) onChange(answer.path);
  }

  return (
    <div className="app-stack app-folder">
      <Field
        label={label} mono autoComplete="off" spellCheck={false} autoFocus={autoFocus} disabled={disabled} value={value} onChange={event => onChange(event.target.value)}
        error={error} hint={hint} placeholder={placeholder}
        action={(
          <Button size="sm" icon="folder-open" disabled={disabled} aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => { if (open) setOpen(false); else void show(); }}>
            {open ? 'Hide folders' : 'Browse…'}
          </Button>
        )}
      />
      {open ? (
        <div id={id} role="group" aria-label="Folders on this computer" aria-busy={busy} className="app-folders">
          <div className="app-folders-head">
            <Button ref={up} size="sm" icon="arrow-up" disabled={disabled || list?.parent === undefined} aria-label="Up to the folder above" onClick={() => { void go(list!.parent!); }}>Up</Button>
            <span className="app-mono app-small app-path" aria-live="polite">{list ? list.path || 'This computer' : 'Reading…'}</span>
          </div>
          {problem ? <p role="alert" className="app-folders-note app-text">{problem}</p> : null}
          {list?.folders.length ? (
            <ul ref={rows}>
              {list.folders.map(folder => (
                <li key={folder.path}>
                  <button type="button" data-path={folder.path} disabled={disabled} onClick={() => { void go(folder.path); }}>
                    <Icon name={folder.git ? 'folder-git' : 'folder'} /><span className="app-path">{folder.name}</span>{folder.git ? <Tag>git</Tag> : null}
                  </button>
                </li>
              ))}
            </ul>
          ) : list ? <p className="app-folders-note app-muted">No folders in here.</p> : null}
          {list?.more ? <p className="app-folders-note app-muted">{`${list.more} more are not shown. Type the path of one of those.`}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
