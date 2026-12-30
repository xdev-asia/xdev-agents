import { spawn, type ChildProcess } from 'node:child_process';

/** Windows: ends a program with everything it started. Its own end would leave those: a `.cmd` is a shell that waits for the real program. */
export function endTree(pid: number): Promise<void> {
  return new Promise(done => {
    const kill = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    kill.on('error', () => done()).on('exit', () => done());
  });
}

/**
 * Ends a program that has no group of its own, at once. What it started can outlive it (a shell that waits for the real program; on Windows also
 * one that began in this moment) and holds its output then. Nobody reads that any more: open, it would keep `close` from ever being told.
 */
export async function endProgram(child: ChildProcess): Promise<void> {
  if (process.platform === 'win32' && child.pid !== undefined && child.exitCode === null) await endTree(child.pid);
  child.kill('SIGKILL');
  child.stdout?.destroy();
  child.stderr?.destroy();
}
