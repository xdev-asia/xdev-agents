import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { system32 } from './private-file';

const pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

/** Windows: ends a program with everything it started. Its own end would leave those: a `.cmd` is a shell that waits for the real program. */
function killTree(pid: number): Promise<number[]> {
  return new Promise(done => {
    let said = '';
    const kill = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    for (const stream of [kill.stdout, kill.stderr]) stream.setEncoding('latin1').on('data', chunk => { said += chunk; });
    // In the language of the person, but each number in it is a program of the tree, or this one, which started the first.
    const ended = () => done([...new Set([pid, ...(said.match(/\d+/g) ?? []).map(Number)])].filter(number => number !== process.pid));
    kill.on('error', ended).on('close', ended);
  });
}

/**
 * Windows: ends what the programs `dead` started between two moments, and what that started. `taskkill` looks at the programs and then ends them:
 * one that begins in between stays, and no longer hangs on a tree. The moments keep programs out that have nothing to do with it, as Windows soon
 * gives the number of a dead one to another. Gives how many there were.
 */
export function killOrphans(dead: readonly number[], from: number, to: number): Promise<number> {
  const moment = (ms: number) => `[DateTimeOffset]::FromUnixTimeMilliseconds(${Math.round(ms)}).LocalDateTime`;
  const script = `$dead = @(${dead.join(',')}); $from = ${moment(from)}; $to = ${moment(to)}; $found = @()
for ($round = 0; $round -lt 20; $round++) {
  $new = @(Get-CimInstance Win32_Process | Where-Object { $found -notcontains $_.ProcessId -and ($found -contains $_.ParentProcessId -or
    ($dead -contains $_.ParentProcessId -and $dead -notcontains $_.ProcessId -and $_.CreationDate -ge $from -and $_.CreationDate -le $to)) } | ForEach-Object { $_.ProcessId })
  if ($new.Count -eq 0) { break }
  $found += $new
  Stop-Process -Id $new -Force -ErrorAction SilentlyContinue
  Wait-Process -Id $new -Timeout 2 -ErrorAction SilentlyContinue
}
$found.Count`;
  return new Promise(done => {
    execFile(system32(join('WindowsPowerShell', 'v1.0', 'powershell.exe')), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 15_000, windowsHide: true, encoding: 'utf8' }, (error, stdout) => done(error ? 0 : Number(stdout.trim()) || 0));
  });
}

/**
 * Windows: ends a program with everything it started, and waits until they are gone. With `since`, the moment at which it was started, also what
 * began while they were ended, which takes about a second more: the answer is how many those were.
 */
export async function endTree(pid: number, since?: number): Promise<number> {
  const dead = await killTree(pid), late = since === undefined ? 0 : await killOrphans(dead, since, Date.now());
  for (const until = performance.now() + 2_000; dead.some(lives) && performance.now() < until;) await pause(20);
  return late;
}

function lives(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * Ends a program at once, with its group when it was started with one (`detached`; Windows has none). What it started can outlive it all the same,
 * in a group of its own or, on Windows, because it began in this moment, and holds its output then. Nobody reads that any more: open, it would keep
 * `close` from ever being told.
 */
export async function endProgram(child: ChildProcess): Promise<void> {
  const { pid } = child;
  if (pid !== undefined && child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') await endTree(pid);
    else try { process.kill(-pid, 'SIGKILL'); } catch { /* It has no group. */ }
  }
  child.kill('SIGKILL');
  child.stdout?.destroy();
  child.stderr?.destroy();
}
