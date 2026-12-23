import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isReleaseRevision, readReleaseRevision } from '../src/release-revision.js';

test('a release loads a full revision and a source checkout can run without a stamp', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-revision-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stamp = join(directory, 'release-revision.json');
  assert.equal(await readReleaseRevision(stamp), null);

  const revision = '1'.repeat(40);
  await writeFile(stamp, JSON.stringify({ version: '0.1.0', revision }));
  assert.equal(await readReleaseRevision(stamp), revision);
  assert.equal(isReleaseRevision('a'.repeat(64)), true);
  assert.equal(isReleaseRevision('a'.repeat(12)), false);

  for (const contents of ['{', 'null', '{"revision":"abc123"}']) {
    await writeFile(stamp, contents);
    await assert.rejects(readReleaseRevision(stamp), /Invalid release-revision\.json/);
  }
});
