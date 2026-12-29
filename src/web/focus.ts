/**
 * Where the keyboard is when the page changes under it. Agents and tasks move between groups by themselves, dialogs change their step,
 * and a terminal takes every key including Tab: without this the focus would fall back to the start of the page, or never leave a terminal.
 */
import { useEffect, useRef, type RefObject } from 'react';

const stops = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
const overlays = '[role="dialog"], [role="alertdialog"], [role="menu"]';

/** What can take the focus in `root`, in the order of the page. jsdom has no layout and no `checkVisibility`: everything counts there. */
export function focusStops(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(stops)].filter(element => !element.closest('[inert]') && (element.checkVisibility?.() ?? true));
}

/** The name that finds a control again after React made it anew. */
const nameOf = (element: Element): string => element.getAttribute('aria-label') ?? element.textContent ?? '';
const keyOf = (element: Element): string | undefined => element.closest<HTMLElement>('[data-focus-key]')?.dataset.focusKey;

/** Focuses the control with this name in the item with this key, else the item, else the first control of it. False when the item is gone. */
export function focusItem(root: ParentNode, key: string, name?: string): boolean {
  const item = [...root.querySelectorAll<HTMLElement>('[data-focus-key]')].find(element => element.dataset.focusKey === key);
  if (!item) return false;
  const target = focusStops(item).find(element => nameOf(element) === name) ?? (item.tabIndex >= 0 ? item : focusStops(item)[0]);
  target?.focus();
  return !!target;
}

/**
 * Keeps the focus on an item (an element with `data-focus-key`) that moved to another list while a control of it had the focus, also when a
 * dialog or menu it opened gives the focus back. When the item is gone, the selected tab or the heading (`data-focus-home`) takes it.
 */
export function useKeepFocus(root: RefObject<HTMLElement | null>): void {
  const held = useRef<{ element: HTMLElement; key: string | undefined; name: string } | undefined>(undefined);
  useEffect(() => {
    const note = (event: FocusEvent): void => {
      const element = event.target as HTMLElement;
      if (element.closest(overlays)) return;
      held.current = root.current?.contains(element) ? { element, key: keyOf(element), name: nameOf(element) } : undefined;
    };
    document.addEventListener('focusin', note);
    return () => document.removeEventListener('focusin', note);
  }, [root]);
  useEffect(() => {
    const lost = held.current;
    if (!lost || !root.current || lost.element.isConnected || document.activeElement !== document.body) return;
    if (lost.key !== undefined && focusItem(root.current, lost.key, lost.name)) return;
    root.current.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], [data-focus-home]')?.focus();
  });
}

/**
 * Keeps the focus in a dialog whose focused control went away or was disabled while a request ran: outside of it Escape would do nothing.
 * `content` is an element inside the dialog.
 */
export function useDialogFocus(content: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    // The browser takes the focus from a disabled control when it paints next, so the look comes after that.
    const frame = requestAnimationFrame(() => requestAnimationFrame(() => {
      const dialog = content.current?.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]');
      if (!dialog || dialog.closest('[inert]') || document.activeElement !== document.body) return;
      (focusStops(dialog)[0] ?? dialog).focus();
    }));
    return () => cancelAnimationFrame(frame);
  });
}

/**
 * The control that opened a dialog gets the focus back at the end: for a component that shows several dialogs one after the other, and for
 * a FormDialog whose first field has `autoFocus`, which takes the focus before the dialog looks where it was.
 */
export function useReturnFocus(): void {
  const opener = useRef(document.activeElement as HTMLElement | null);
  useEffect(() => () => {
    const element = opener.current;
    // After the dialog let go of the rest of the page (`inert`), and before the next key: a timer can come when another dialog has closed.
    queueMicrotask(() => { if (document.activeElement === document.body && element?.isConnected) element.focus(); });
  }, []);
}

/** F6 in a terminal: the focus goes to the next control of the page after it, or with Shift to the one before it. */
export function leaveTerminal(host: HTMLElement, backwards: boolean): void {
  const around = focusStops(host.closest('main') ?? document).filter(element => !host.contains(element));
  const after = around.findIndex(element => host.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING);
  const index = after < 0 ? around.length : after;
  (backwards ? around[index - 1] ?? around[around.length - 1] : around[index] ?? around[0])?.focus();
}
