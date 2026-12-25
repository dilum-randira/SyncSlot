import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isReleaseRevision } from './release-revision.js';

export function isReleaseVersion(value) {
  return typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(value);
}

export function releaseArchiveName(version, revision) {
  return 'syncslot-' + version + '-' + revision.slice(0, 12) + '.tar.gz';
}

export async function readReleaseBundle(directory, expectedRevision) {
  if (expectedRevision !== undefined && !isReleaseRevision(expectedRevision)) {
    throw new Error('Use the full Git revision for the expected release.');
  }

  const data = JSON.parse(await readFile(join(directory, 'release.json'), 'utf8'));
  const { version, revision, archive, sha256 } = data ?? {};
  if (!isReleaseVersion(version) || !isReleaseRevision(revision) || archive !== releaseArchiveName(version, revision)
    || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('Invalid release.json metadata.');
  }
  if (expectedRevision !== undefined && revision !== expectedRevision) {
    throw new Error('The bundle does not match the expected Git revision.');
  }

  const checksum = await readFile(join(directory, archive + '.sha256'), 'utf8');
  if (checksum !== sha256 + '  ' + archive + '\n') {
    throw new Error('The checksum file does not match release.json.');
  }
  const bytes = await readFile(join(directory, archive));
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error('The release archive checksum does not match release.json.');
  }

  return { metadata: { version, revision, archive, sha256 }, bytes };
}
