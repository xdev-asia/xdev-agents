import type { MenuItemConstructorOptions } from 'electron';
import { appName } from '../../src/names';

/**
 * The first menu has the name of the app: the page sends the person to "Sign in again in the app menu" (src/web/session.ts).
 * Outside macOS every key here has Shift or is no letter: Ctrl with a letter belongs to the programs in the terminals.
 */
export function menuTemplate(platform: NodeJS.Platform, does: { signIn(): void; stop(): void }): (MenuItemConstructorOptions & { submenu: MenuItemConstructorOptions[] })[] {
  const mac = platform === 'darwin';
  const key = (letter: string) => mac ? {} : { accelerator: `Ctrl+Shift+${letter}` };
  const line: MenuItemConstructorOptions = { type: 'separator' };
  return [
    {
      label: appName,
      submenu: [
        ...(mac ? [{ role: 'about' }, line] as MenuItemConstructorOptions[] : []),
        { label: 'Sign in again', click: () => does.signIn() },
        { label: 'Stop the daemon…', click: () => does.stop() },
        line,
        ...(mac ? [{ role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, line] as MenuItemConstructorOptions[] : []),
        { role: 'quit', ...key('Q') }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        ...(mac ? [{ role: 'undo' }, { role: 'redo' }, line, { role: 'cut' }] as MenuItemConstructorOptions[] : []),
        { role: 'copy', ...key('C') },
        { role: 'paste', ...key('V') },
        { role: 'selectAll', ...key('A') }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload', ...key('R') },
        line,
        { role: 'resetZoom', accelerator: 'CommandOrControl+0' },
        { role: 'zoomIn', accelerator: 'CommandOrControl+Plus' },
        { role: 'zoomOut', accelerator: 'CommandOrControl+-' },
        line,
        { role: 'togglefullscreen', ...(mac ? {} : { accelerator: 'F11' }) }
      ]
    },
    ...(mac ? [{ label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'close' }] as MenuItemConstructorOptions[] }] : [])
  ];
}
