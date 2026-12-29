/**
 * The name of the app and everything on the computer that is named after it, in one place. All of it differs from what xDev AI uses,
 * because both daemons may run on one computer. The page imports this file too, so it uses nothing of Node.js.
 */
export const appName = 'xDev Agents';
/** The command, and the name of the npm package. */
export const commandName = 'xdev-agents';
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
  conptyDll: variable('CONPTY_DLL'),
  /** For tests: `none` makes every terminal library fail to load. */
  testPtyModules: variable('TEST_PTY_MODULES')
} as const;

/** What the page keeps in the browser. */
export const storageKeys = { session: `${commandName}.session`, theme: `${commandName}.theme`, screenReader: `${commandName}.screen-reader` } as const;
/** The desktop app adds this to its user agent, and the page then names the app menu in place of the command. */
export const desktopMarker = 'xDevAgentsDesktop';

/** The WebSocket subprotocols: a browser cannot add headers to a WebSocket, so the secret and the ticket travel in them. */
export const protocols = {
  page: `${commandName}.v1`, pageSecret: `${commandName}.auth.`, ticket: `${commandName}.ticket.`, control: `${commandName}.control.v1`
} as const;
