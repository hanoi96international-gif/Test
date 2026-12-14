import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { ConfigError } from './config.ts';

/** A lock file without a process id this young may belong to a process that is just writing it. */
const FRESH_MS = 10_000;

/** Prevents two processes from working on the same files. The lock is removed when the process exits. */
export function acquireLock(path: string, what: string): void {
  for (let attempt = 0; ; attempt++) {
    // creating the file is the atomic step: of two processes only one gets it
    if (tryCreate(path)) break;
    const owner = readOwner(path);
    if (owner === 'gone') continue;
    const busy = owner === 'fresh' || (owner !== undefined && owner !== process.pid && isRunning(owner));
    if (busy || attempt > 0) {
      const which = typeof owner === 'number' ? ` (Prozess ${owner})` : '';
      throw new ConfigError(`${what} läuft schon${which}. Zwei gleichzeitig sind nicht erlaubt.`);
    }
    // left behind by a process that no longer runs: remove it unless someone replaced it meanwhile
    if (readOwner(path) === owner) removeQuietly(path);
  }
  process.on('exit', () => {
    if (readOwner(path) === process.pid) removeQuietly(path);
  });
}

function tryCreate(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeSync(fd, String(process.pid));
  } finally {
    closeSync(fd);
  }
  return true;
}

/** Process id in the lock file; 'fresh' while it is being written, 'gone' if the file vanished. */
function readOwner(path: string): number | 'fresh' | 'gone' | undefined {
  try {
    const pid = Number(readFileSync(path, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) return pid;
    return Date.now() - statSync(path).mtimeMs < FRESH_MS ? 'fresh' : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'gone';
    throw error;
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
