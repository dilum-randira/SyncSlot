import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { readReleaseBundle, verifyReleaseBundle } from '../src/release-bundle.js';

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

test('release verification requires the runtime entry points', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-bundle-required-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bytes = Buffer.from('not a tar archive');
  const revision = 'c'.repeat(40);
  const archive = 'syncslot-0.1.0-' + revision.slice(0, 12) + '.tar.gz';
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(directory, 'release.json'), JSON.stringify({ version: '0.1.0', revision, archive, sha256 }));
  await writeFile(join(directory, archive), bytes);
  await writeFile(join(directory, archive + '.sha256'), sha256 + '  ' + archive + '\n');
  await assert.rejects(verifyReleaseBundle(directory, revision), /Could not read the release archive/);
});

test('release verification rejects archives outside the runtime root', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-bundle-unsafe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source');
  await mkdir(join(source, 'syncslot/src'), { recursive: true });
  await writeFile(join(source, 'syncslot/package.json'), '{}');
  await writeFile(join(source, 'syncslot/src/server.js'), '');
  await writeFile(join(source, 'syncslot/release-revision.json'), '{}');
  await writeFile(join(source, 'escape.txt'), 'unsafe');
  const revision = 'd'.repeat(40);
  const archive = 'syncslot-0.1.0-' + revision.slice(0, 12) + '.tar.gz';
  const result = spawnSync('tar', ['-czf', join(directory, archive), '-C', source, '.']);
  assert.equal(result.status, 0);
  const bytes = await import('node:fs/promises').then(({ readFile }) => readFile(join(directory, archive)));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(directory, 'release.json'), JSON.stringify({ version: '0.1.0', revision, archive, sha256 }));
  await writeFile(join(directory, archive + '.sha256'), sha256 + '  ' + archive + '\n');
  await assert.rejects(verifyReleaseBundle(directory, revision), /unsafe path/);
});
