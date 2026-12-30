import { spawn, type ChildProcess } from 'node:child_process';

/** Windows: ends a program with everything it started. Its own end would leave those: a `.cmd` is a shell that waits for the real program. */
export function endTree(pid: number): Promise<void> {
  return new Promise(done => {
    const kill = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    kill.on('error', () => done()).on('exit', () => done());
  });
}

/** Ends a program that has no group of its own, at once. */
export function endProgram(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid !== undefined && child.exitCode === null) void endTree(child.pid);
  else child.kill('SIGKILL');
}
