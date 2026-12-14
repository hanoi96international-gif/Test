import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DocumentStore } from './state.ts';

/**
 * A JSON document in a file, written atomically: temporary file, flushed to disk, then renamed over the old one.
 * A crash or power cut leaves either the old or the new document, never a half-written or empty file.
 */
export function fileDocument(path: string, mode?: number): DocumentStore {
  return {
    read: () => (existsSync(path) ? readFileSync(path, 'utf8') : undefined),
    write: (text) => {
      const tmp = `${path}.tmp`;
      const fd = openSync(tmp, 'w', mode);
      try {
        writeFileSync(fd, text);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (mode !== undefined) chmodSync(tmp, mode);
      renameSync(tmp, path);
      syncDirectory(dirname(path));
    },
  };
}

/** Makes the rename itself durable. Not possible on every system (Windows): then the rename is all there is. */
function syncDirectory(directory: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(directory, 'r');
    fsyncSync(fd);
  } catch {
    // directories cannot be opened or synced here
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
