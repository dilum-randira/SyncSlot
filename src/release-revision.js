import { readFile } from 'node:fs/promises';

const releaseStamp = new URL('../release-revision.json', import.meta.url);

export function isReleaseRevision(value) {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

export async function readReleaseRevision(path = releaseStamp) {
  let stamp;
  try {
    stamp = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (!isReleaseRevision(stamp?.revision)) {
    throw new Error('Invalid release-revision.json. Use a verified release archive.');
  }
  return stamp.revision;
}
