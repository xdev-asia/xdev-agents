import { statSync } from 'node:fs';
import { win32 } from 'node:path';
import { gitProgram } from './git-program';

const isFile = (file: string) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * The bash Claude Code starts for commands and hooks on Windows: the one CLAUDE_CODE_GIT_BASH_PATH names, else `bin\bash.exe` of the
 * Git for Windows that `git` belongs to. Undefined on other systems and when no such file is found, where Claude Code uses
 * PowerShell; a variable that names no file is not replaced by a guess.
 */
export function gitBash(
  env: NodeJS.ProcessEnv, git: () => string = gitProgram, exists: (file: string) => boolean = isFile, platform: NodeJS.Platform = process.platform
): string | undefined {
  if (platform !== 'win32') return undefined;
  const named = Object.entries(env).find(([name, value]) => name.toUpperCase() === 'CLAUDE_CODE_GIT_BASH_PATH' && value)?.[1];
  if (named) return exists(named) ? named : undefined;
  let program: string;
  try {
    program = git();
  } catch {
    return undefined;
  }
  // git.exe is in <Git>\cmd or <Git>\bin, or in <Git>\mingw64\bin and its like.
  const folder = win32.dirname(program);
  const beside = win32.join(folder, '..', 'bin', 'bash.exe');
  if (exists(beside)) return beside;
  const above = win32.join(folder, '..', '..', 'bin', 'bash.exe');
  return /^(mingw|clang|ucrt)/i.test(win32.basename(win32.dirname(folder))) && exists(above) ? above : undefined;
}
