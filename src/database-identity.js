import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';

export function databaseFileIdentity(path) {
  const filename = realpathSync(path);
  const stat = statSync(filename, { bigint: true });
  if (!stat.isFile() || stat.ino === 0n) {
    throw new Error('The SQLite database must be an identifiable file.');
  }

  // Include the canonical name because SQLite derives journal names from it.
  const fields = [filename, String(stat.dev), String(stat.ino)];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
