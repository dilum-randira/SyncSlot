import assert from 'node:assert/strict';
import { copyFile, link, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { databaseFileIdentity } from '../src/database-identity.js';

test('database file identity distinguishes copies, replacement files and alternate journal paths', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-identity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'live.sqlite');
  const backup = join(directory, 'backup.sqlite');
  const moved = join(directory, 'moved.sqlite');
  const hardLink = join(directory, 'hard-link.sqlite');

  await writeFile(path, 'same bytes');
  const original = databaseFileIdentity(path);
  await copyFile(path, backup);
  await link(path, hardLink);
  assert.notEqual(databaseFileIdentity(backup), original);
  assert.notEqual(databaseFileIdentity(hardLink), original);

  if (process.platform !== 'win32') {
    const symlinkPath = join(directory, 'alias.sqlite');
    await symlink(path, symlinkPath);
    assert.equal(databaseFileIdentity(symlinkPath), original);
  }

  await rename(path, moved);
  await copyFile(backup, path);
  assert.notEqual(databaseFileIdentity(path), original);
  assert.throws(() => databaseFileIdentity(directory), /identifiable file/);
});
