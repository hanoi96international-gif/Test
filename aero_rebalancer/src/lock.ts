import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { ConfigError } from './config.ts';

/** Prevents two processes from working on the same files. The lock is removed when the process exits. */
export function acquireLock(path: string, what: string): void {
  const pid = lockOwner(path);
  if (pid) throw new ConfigError(`${what} läuft schon (Prozess ${pid}). Zwei gleichzeitig sind nicht erlaubt.`);
  if (existsSync(path)) unlinkSync(path);
  const fd = openSync(path, 'wx');
  writeSync(fd, String(process.pid));
  closeSync(fd);
  process.on('exit', () => {
    try {
      unlinkSync(path);
    } catch {
      // already gone
    }
  });
}

/** Process id of a running process that holds the lock, if any. */
export function lockOwner(path: string): number | undefined {
  if (!existsSync(path)) return undefined;
  const pid = Number(readFileSync(path, 'utf8'));
  return pid && pid !== process.pid && isRunning(pid) ? pid : undefined;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
