/**
 * Logs what would otherwise end the daemon or the pty host without a trace. Both keep running afterwards: the daemon serves the
 * page, and the pty host holds every terminal, which would all end with it.
 */
export function logCrashes(target: NodeJS.EventEmitter, log: (line: string) => void): void {
  const text = (error: unknown) => (error instanceof Error ? error.stack ?? error.message : String(error));
  target.on('uncaughtException', (error: unknown) => log(`uncaught exception: ${text(error)}`));
  target.on('unhandledRejection', (reason: unknown) => log(`unhandled rejection: ${text(reason)}`));
}
