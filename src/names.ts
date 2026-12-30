/**
 * The name of the app and everything on the computer that is named after it, in one place. All of it differs from what xDev AI uses,
 * because both daemons may run on one computer. The page imports this file too, so it uses nothing of Node.js.
 */
export const appName = 'xDev Agents';
/** The command, and the name of the npm package. */
export const commandName = 'xdev-agents';
/** The desktop app for the system, as electron-builder.config.cjs has it: Windows shows notifications only of an app it knows by its id. */
export const appId = 'asia.xdev.agents';
export const issuesUrl = 'https://github.com/xdev-asia/xdev-agents/issues';

/** The page and its API on 127.0.0.1; a busy port falls back to a free one. */
export const defaultPort = 8840;
/** The terminal streams on 127.0.0.1; a busy port falls back to a free one, unless the person set the port. */
export const defaultTerminalPort = 8841;
/** In the home folder of the person, on every system. */
export const dataFolderName = '.xdev-agents';
export const serviceUnit = 'xdev-agents.service';

/** The environment variables of the terminals and of the hooks in them. */
const variable = (name: string) => `XDEV_AGENTS_${name}`;
export const variables = {
  /** The account of a terminal, which closing the terminals of an account goes by. */
  account: variable('ACCOUNT'),
  terminalId: variable('TERMINAL_ID'),
  cliPath: variable('CLI_PATH'),
  /** The program that runs the hooks where the PATH of the terminal has no Node.js. */
  node: variable('NODE'),
  quotaSlot: variable('QUOTA_SLOT'),
  quotaHook: variable('QUOTA_HOOK'),
  /** The folder the status line writes its reading to: the account's own, also when its sign-in folder is a linked one. */
  quotaFolder: variable('QUOTA_FOLDER'),
  /** The clock of the status line in tests. */
  quotaNow: variable('QUOTA_NOW'),
  claudeSettings: variable('CLAUDE_SETTINGS'),
  /** The program that writes the events of an agent, and the file it appends to. */
  eventHook: variable('EVENT_HOOK'),
  eventFile: variable('EVENT_FILE'),
  /** The program that tells an agent of the shared memory when its conversation begins, and the file with what it says. */
  memoryHook: variable('MEMORY_HOOK'),
  memoryFile: variable('MEMORY_FILE'),
  /** The folder of the project, for the commands that prepare and check a worktree of it. */
  project: variable('PROJECT'),
  conptyDll: variable('CONPTY_DLL'),
  /** For tests: `none` makes every terminal library fail to load. */
  testPtyModules: variable('TEST_PTY_MODULES')
} as const;

/** What the page keeps in the browser. */
export const storageKeys = { session: `${commandName}.session`, theme: `${commandName}.theme`, screenReader: `${commandName}.screen-reader`, notify: `${commandName}.notify` } as const;
/** The desktop app adds this to its user agent, and the page then names the app menu in place of the command. */
export const desktopMarker = 'xDevAgentsDesktop';
/** The scheme of the app's own pages in the desktop app. */
export const desktopScheme = `${commandName}-app`;
/** With `window.open` of this address the page asks the desktop app to bring its window to the front. Nothing opens. */
export const showWindowUrl = `${desktopScheme}://action/show`;

/** The WebSocket subprotocols: a browser cannot add headers to a WebSocket, so the secret and the ticket travel in them. */
export const protocols = {
  page: `${commandName}.v1`, pageSecret: `${commandName}.auth.`, ticket: `${commandName}.ticket.`, control: `${commandName}.control.v1`
} as const;
