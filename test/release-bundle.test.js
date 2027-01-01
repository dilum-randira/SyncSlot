import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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

test('release verification rejects unreadable tar data even with a matching checksum', async (t) => {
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

test('release verification distinguishes missing entry points, unexpected roots and links', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-bundle-unsafe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source');
  await mkdir(join(source, 'syncslot/src'), { recursive: true });
  const revision = 'd'.repeat(40);
  const version = '0.1.0';
  const archive = 'syncslot-' + version + '-' + revision.slice(0, 12) + '.tar.gz';
  async function verify(...extra) {
    const result = spawnSync('tar', ['-czf', join(directory, archive), '-C', source, 'syncslot', ...extra]);
    assert.equal(result.status, 0);
    const sha256 = createHash('sha256').update(await readFile(join(directory, archive))).digest('hex');
    await writeFile(join(directory, 'release.json'), JSON.stringify({ version, revision, archive, sha256 }));
    await writeFile(join(directory, archive + '.sha256'), sha256 + '  ' + archive + '\n');
    return verifyReleaseBundle(directory, revision);
  }

  await writeFile(join(source, 'syncslot/release-revision.json'), JSON.stringify({ version, revision }));
  await assert.rejects(verify(), /missing syncslot\/package\.json/);
  await writeFile(join(source, 'syncslot/package.json'), JSON.stringify({ version }));
  await assert.rejects(verify(), /missing syncslot\/src\/server\.js/);
  await writeFile(join(source, 'syncslot/src/server.js'), '');
  await verify();
  await writeFile(join(source, 'escape.txt'), 'outside root');
  await assert.rejects(verify('escape.txt'), /unsafe path/);
  if (process.platform !== 'win32') {
    await symlink('package.json', join(source, 'syncslot/alias'));
    await assert.rejects(verify(), /non-regular entry/);
  }
});
