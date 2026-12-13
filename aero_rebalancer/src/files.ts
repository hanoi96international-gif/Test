import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { DocumentStore } from './state.ts';

/** A JSON document in a file, written atomically (temporary file, then rename). */
export function fileDocument(path: string, mode?: number): DocumentStore {
  return {
    read: () => (existsSync(path) ? readFileSync(path, 'utf8') : undefined),
    write: (text) => {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
      if (mode !== undefined) chmodSync(tmp, mode);
      renameSync(tmp, path);
    },
  };
}
