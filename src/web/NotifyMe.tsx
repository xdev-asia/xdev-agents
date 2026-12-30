import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { ToggleButton } from '@xdev-asia/ui';
import { commandName, desktopMarker, showWindowUrl, storageKeys } from '../names';
import type { AgentsData } from './agents-data';
import { notify } from './common';
import type { KnowledgeNews } from './knowledge-view';
import { matters, memoryMatters, Notices, type Matter } from './notifications';

const inDesktop = (): boolean => navigator.userAgent.includes(desktopMarker);

/** Whether the person wants notifications: kept in the browser, and only true while the browser allows them. */
const setting = {
  /** For a browser that keeps nothing: it lasts for this visit. */
  here: false,
  listeners: new Set<() => void>(),
  read: (): 'on' | 'off' | 'none' => {
    if (typeof Notification === 'undefined') return 'none';
    let wanted = setting.here;
    try { wanted ||= localStorage.getItem(storageKeys.notify) === 'on'; } catch { /* private mode */ }
    return wanted && Notification.permission === 'granted' ? 'on' : 'off';
  },
  set(on: boolean): void {
    setting.here = on;
    try { if (on) localStorage.setItem(storageKeys.notify, 'on'); else localStorage.removeItem(storageKeys.notify); } catch { /* private mode */ }
    for (const changed of [...setting.listeners]) changed();
  },
  /** Another tab changes it, and the settings of the browser do while this page is not in front. */
  subscribe(changed: () => void): () => void {
    setting.listeners.add(changed);
    for (const event of ['storage', 'focus']) window.addEventListener(event, changed);
    return () => {
      setting.listeners.delete(changed);
      for (const event of ['storage', 'focus']) window.removeEventListener(event, changed);
    };
  }
};

/** Turns the notifications on and off. The browser is asked when the person presses it for the first time, and never before. */
export function NotifyMe(): ReactNode {
  const state = useSyncExternalStore(setting.subscribe, setting.read);
  if (state === 'none') return null;
  async function turn(on: boolean): Promise<void> {
    if (!on) { setting.set(false); return; }
    const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    // `default`: the person closed the question without an answer.
    if (permission === 'denied') notify('This browser blocks notifications of this page.', 'warn', 'Allow them for this address in the settings of the browser, then press Notify me again.');
    if (permission !== 'granted') return;
    setting.set(true);
    notify('Notifications are on.', 'ok', 'You get one when an agent needs you, has a task to check or wrote down a first memory, while this page is open and not in front.');
  }
  return (
    <ToggleButton size="md" pressed={state === 'on'} title="A notification on this computer when an agent needs you or has a task to check" onPressedChange={on => { void turn(on); }}>
      Notify me
    </ToggleButton>
  );
}

const inFront = (): boolean => document.visibilityState === 'visible' && document.hasFocus();

/** Whether this page or another tab of it is in front. The others answer at once, so no answer means no. */
class Front {
  private readonly channel = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(`${commandName}.front`);
  private heard?: () => void;

  constructor() {
    if (this.channel) this.channel.onmessage = ({ data }) => { if (data === 'here') this.heard?.(); else if (inFront()) this.channel?.postMessage('here'); };
  }

  anywhere(): Promise<boolean> {
    if (inFront() || !this.channel) return Promise.resolve(inFront());
    return new Promise(done => {
      const late = setTimeout(() => done(false), 100);
      this.heard = () => { clearTimeout(late); done(true); };
      this.channel?.postMessage('who');
    });
  }

  close(): void { this.channel?.close(); }
}

/** Some desktops of Linux read tags in the text of a notification. Chrome writes them as text there, and Electron does not. */
const withoutTags = (text: string): string => (inDesktop() && navigator.userAgent.includes('Linux') ? text.replaceAll('<', '‹') : text);

/** Tells the person of what is new while the page is open, whichever part of it is shown. `open` leads to it. */
export function useNotices({ status, agents, tasks }: AgentsData, memories: readonly KnowledgeNews[], open: (matter: Matter) => void): void {
  const lead = useRef(open);
  lead.current = open;
  const notices = useRef<Notices>(undefined);
  useEffect(() => {
    const front = new Front();
    const made = notices.current = new Notices({
      wanted: () => setting.read() === 'on',
      inFront: () => front.anywhere(),
      show(matter: Matter) {
        let notification: Notification;
        // The same tag in every tab, so that two of them show one.
        try { notification = new Notification(matter.title, { body: withoutTags(matter.body), tag: `${commandName}.${matter.agent}` }); } catch { return undefined; }
        notification.onclose = () => made.gone(matter);
        notification.onclick = () => {
          notification.close();
          window.focus();
          // In Electron that does not bring the window back; main.ts of the desktop app takes this address for it, and opens nothing.
          if (inDesktop()) window.open(showWindowUrl);
          lead.current(matter);
        };
        return notification;
      }
    });
    // Without the page nobody would hear a click.
    const leave = () => made.closeAll();
    window.addEventListener('pagehide', leave);
    return () => { window.removeEventListener('pagehide', leave); made.end(); front.close(); };
  }, []);
  useEffect(() => { if (status === 'ready') notices.current?.see([...matters(agents, tasks), ...memoryMatters(memories)]); }, [status, agents, tasks, memories]);
}
