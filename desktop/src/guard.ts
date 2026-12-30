/** Where the window may go and what its page may ask for. Pure, so that it can be tested without Electron. */
import { desktopScheme, showWindowUrl } from '../../src/names';

/** The scheme of the app's own pages (pages.ts), which main.ts answers itself. */
export const appScheme = desktopScheme;
export const localPage = `${appScheme}://local/`;

/** What a local page offers. It has no script: each one is a link, which main.ts takes before the window goes anywhere. */
export const actions = ['start', 'retry', 'replace', 'keep'] as const;
export type Action = typeof actions[number];

export const actionUrl = (action: Action): string => `${appScheme}://action/${action}`;
export const actionOf = (url: string): Action | undefined => actions.find(action => actionUrl(action) === url);

function parsed(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

/** Only the daemon the window was opened for; `origin` is undefined while there is none. */
export function allowedNavigation(url: string, origin: string | undefined): boolean {
  const target = parsed(url);
  return target !== undefined && origin !== undefined && target.protocol === 'http:' && target.origin === origin && !target.username && !target.password;
}

/** The address for the person's own browser: a link in the output of an agent can hold anything, and other schemes start programs. */
export function outsideLink(url: string): string | undefined {
  const target = parsed(url);
  return target && (target.protocol === 'http:' || target.protocol === 'https:') ? target.href : undefined;
}

/** The page of the daemon asks for its window after a click on a notification; `window.focus()` does nothing in Electron. */
export function asksForWindow(url: string, askedBy: string, origin: string | undefined): boolean {
  return url === showWindowUrl && allowedNavigation(askedBy, origin);
}

/** The copy buttons of the page write text, and it tells of agents that need the person; everything else is refused. */
export function allowedPermission(permission: string, requestedBy: string, origin: string | undefined): boolean {
  return (permission === 'clipboard-sanitized-write' || permission === 'notifications') && allowedNavigation(requestedBy, origin);
}
