import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '@xdev-asia/ui';
import type { AccountsAnswer, OpenAnswer, PublicAccount } from './api-types';
import { messageOf, notify, useApi, useLoad, type Load } from './common';
import type { EventsListener } from './TerminalsPage';

/** The accounts, read again when a terminal ends: it may have been the one of a sign-in. */
export function useAccounts(subscribe: (listener: EventsListener) => () => void): { state: Load<AccountsAnswer>; reload: () => void; set: (data: AccountsAnswer) => void } {
  const api = useApi();
  const accounts = useLoad(() => api.get<AccountsAnswer>('/api/accounts'), []);
  const { reload } = accounts;
  useEffect(() => subscribe(event => { if (event.type === 'terminal.closed' || event.type === 'terminal.exited') reload(); }), [subscribe, reload]);
  return accounts;
}

/** Opens the sign-in of an account in a terminal, in the home folder, and leads there. */
export function SignInButton({ account, onOpened }: { account: PublicAccount; onOpened: (terminal: string) => void }): ReactNode {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  async function open(): Promise<void> {
    setBusy(true);
    try {
      const { terminal } = await api.post<OpenAnswer>('/api/accounts/open', { account: account.id, action: 'signIn' });
      onOpened(terminal.id);
    } catch (failure) {
      notify('The sign-in did not open.', 'danger', messageOf(failure));
    } finally {
      setBusy(false);
    }
  }
  return <Button size="sm" aria-label={`Sign in with ${account.name}`} busy={busy} onClick={() => { void open(); }}>Sign in</Button>;
}
