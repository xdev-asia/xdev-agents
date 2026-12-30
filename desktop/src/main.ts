import { app, BrowserWindow, dialog, Menu, protocol, session, shell, type WebContents } from 'electron';
import { join, resolve } from 'node:path';
import { appId, appName, desktopMarker } from '../../src/names';
import { redact } from '../../src/daemon/auth';
import { defaultDataFolder } from '../../src/daemon/paths';
import { Controller } from './controller';
import { Daemon } from './daemon';
import { daemonEnvironment, shellEnvironment } from './environment';
import { actionOf, allowedNavigation, allowedPermission, appScheme, asksForWindow, localPage, outsideLink } from './guard';
import { menuTemplate } from './menu';
import { pageHtml, pagePolicy, waitingPage } from './pages';

/**
 * The desktop app: a window with the page of the daemon. It has no part in the work: the daemon and the terminals are processes of their own, which go
 * on when the window closes and when the app ends (daemon.ts, runtime.ts).
 *
 *   xdev-agents-desktop [--data <folder>] [--port <port>]
 */

const lookMs = 2_000;

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

let window: BrowserWindow | undefined;
/** The page of the app that `localPage` answers with. */
let local = waitingPage('Opening the page');
let controller: Controller;

/** Loads an address. The error of Electron repeats the address, and with it the code, so it is not passed on; nor is its warning, see below. */
async function load(url: string): Promise<void> {
  try {
    await window?.loadURL(url);
  } catch {
    // A page that was replaced by the next one meanwhile is no failure of this one.
    if (window && !window.webContents.isLoading()) throw new Error('The page did not load.');
  }
}

function guard(contents: WebContents): void {
  const check = (event: { url: string; preventDefault(): void }) => {
    const action = contents.getURL().startsWith(localPage) ? actionOf(event.url) : undefined;
    if (!action && allowedNavigation(event.url, controller.origin)) return;
    event.preventDefault();
    if (action) void controller.act(action);
  };
  contents.on('will-frame-navigate', check);
  contents.on('will-redirect', check);
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (asksForWindow(url, contents.getURL(), controller.origin)) showWindow();
    const link = outsideLink(url);
    if (link) void shell.openExternal(link).catch(() => undefined);
    return { action: 'deny' };
  });
}

function showWindow(): void {
  if (window) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return;
  }
  const opened = window = new BrowserWindow({
    width: 1280, height: 860, minWidth: 360, minHeight: 400, title: appName, backgroundColor: '#0d0e12',
    ...(process.platform === 'linux' ? { icon: join(__dirname, 'icon.png') } : {}),
    // The rest of the defaults of Electron stays. The spelling check would load its dictionaries from a server.
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false }
  });
  opened.webContents.on('render-process-gone', (_event, { reason }) => { if (window === opened && controller.origin && reason !== 'clean-exit') void controller.ended(reason); });
  const looks = setInterval(() => { void controller.look(); }, lookMs);
  opened.on('closed', () => {
    clearInterval(looks);
    window = undefined;
  });
  void controller.connect();
}

async function askToStop(): Promise<void> {
  const question = {
    type: 'question', message: 'Stop the daemon?', buttons: ['Stop', 'Cancel'], defaultId: 1, cancelId: 1, checkboxLabel: 'Also end every terminal and the agents in them',
    detail: 'Terminals that are open go on with their agents. Tasks and messages wait until the daemon runs again.'
  } as const satisfies Electron.MessageBoxOptions;
  const { response, checkboxChecked } = window ? await dialog.showMessageBox(window, question) : await dialog.showMessageBox(question);
  if (response === 0) await controller.stop(checkboxChecked);
}

function start(): void {
  const given = argument('--data'), port = argument('--port');
  const daemon = new Daemon({
    data: given === undefined ? defaultDataFolder() : resolve(given), port: port === undefined ? undefined : Number(port),
    source: app.isPackaged ? join(process.resourcesPath, 'runtime') : join(app.getAppPath(), 'build', 'runtime'),
    environment: async node => daemonEnvironment(process.env, await shellEnvironment(node, process.env, process.platform))
  });
  controller = new Controller(daemon, {
    page(page) {
      local = page;
      return load(localPage);
    },
    open: load
  });

  app.userAgentFallback = `${app.userAgentFallback} ${desktopMarker}/${daemon.version}`;
  app.setAboutPanelOptions({ applicationName: appName, applicationVersion: daemon.version });
  protocol.handle(appScheme, request => request.url === localPage
    ? new Response(pageHtml(local), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': pagePolicy, 'Cache-Control': 'no-store' } })
    : new Response(null, { status: 404 }));

  const browsing = session.defaultSession;
  // The page is on this computer: its secret never goes through a proxy.
  void browsing.setProxy({ mode: 'direct' });
  browsing.setPermissionRequestHandler((_contents, permission, answer, details) => answer(allowedPermission(permission, details.requestingUrl, controller.origin)));
  browsing.setPermissionCheckHandler((_contents, permission, origin) => allowedPermission(permission, origin, controller.origin));
  browsing.setDevicePermissionHandler(() => false);
  browsing.on('will-download', event => event.preventDefault());

  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(process.platform, {
    signIn: () => window ? void controller.connect() : showWindow(),
    stop: () => void askToStop()
  })));
  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
  showWindow();
}

function fail(title: string, text: string): void {
  dialog.showErrorBox(title, text);
  app.exit(1);
}

// Electron warns of each page that did not load, with its whole address: that of a sign-in holds the one-time code.
process.removeAllListeners('warning');
process.on('warning', ({ name, message }) => console.warn(`${name}: ${redact(message)}`));

// Asked first: enableSandbox takes the switch away, while the processes that were started before this line stay without the outer part of the sandbox.
const unprotected = app.commandLine.hasSwitch('no-sandbox') || Boolean(process.env.ELECTRON_DISABLE_SANDBOX);
app.enableSandbox();
// The shortcuts of the installer have the same id.
if (process.platform === 'win32') app.setAppUserModelId(appId);
app.on('web-contents-created', (_event, contents) => guard(contents));
// The daemon and the terminals go on; on macOS so does the app, as is usual there.
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
protocol.registerSchemesAsPrivileged([{ scheme: appScheme, privileges: { standard: true, secure: true } }]);

if (!app.requestSingleInstanceLock()) app.exit(0);
else void app.whenReady().then(() => {
  // The page shows what agents and programs print. The start script of an AppImage turns the sandbox off without a word where the computer does not allow it.
  if (unprotected) {
    fail(`${appName} does not run without the sandbox`, 'This computer does not let the app use the sandbox of the browser engine, or it was turned off with --no-sandbox. On Ubuntu 24.04 and newer an AppImage cannot use it: install the .deb package instead.');
    return;
  }
  start();
}).catch((error: unknown) => fail(`${appName} could not start`, error instanceof Error ? error.message : String(error)));
