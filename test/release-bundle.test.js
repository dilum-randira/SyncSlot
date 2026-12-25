import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readReleaseBundle } from '../src/release-bundle.js';

test('bundle verification checks the expected revision, checksum file and actual bytes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-bundle-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bytes = Buffer.from('test archive bytes');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const revision = 'a'.repeat(40);
  const archive = 'syncslot-0.1.0-' + revision.slice(0, 12) + '.tar.gz';
  const metadata = { version: '0.1.0', revision, archive, sha256 };
  const metadataPath = join(directory, 'release.json');
  const checksumPath = join(directory, archive + '.sha256');
  const archivePath = join(directory, archive);
  const checksum = sha256 + '  ' + archive + '\n';

  await writeFile(metadataPath, JSON.stringify(metadata));
  await writeFile(checksumPath, checksum);
  await writeFile(archivePath, bytes);
  assert.deepEqual(await readReleaseBundle(directory, revision), { metadata, bytes });
  await assert.rejects(readReleaseBundle(directory, 'b'.repeat(40)), /expected Git revision/);
  await assert.rejects(readReleaseBundle(directory, 'abc123'), /full Git revision/);

  await writeFile(checksumPath, checksum.replace(archive, 'other.tar.gz'));
  await assert.rejects(readReleaseBundle(directory), /checksum file does not match/);
  await writeFile(checksumPath, checksum);
  await writeFile(archivePath, Buffer.concat([bytes, Buffer.from('!')]));
  await assert.rejects(readReleaseBundle(directory), /archive checksum does not match/);

  await writeFile(metadataPath, JSON.stringify({ ...metadata, archive: '../' + archive }));
  await assert.rejects(readReleaseBundle(directory), /Invalid release.json metadata/);
});
