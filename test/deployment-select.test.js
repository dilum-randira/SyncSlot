import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readlink, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../src/deployment-select-cli.js', import.meta.url));

test('the release selector verifies the installed revision and switches or rolls back a symlink', {
  skip: process.platform === 'win32' ? 'POSIX deployment symlinks' : false,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'syncslot-deploy-select-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [oldRevision, newRevision, badRevision] = ['a', 'b', 'c'].map((letter) => letter.repeat(40));
  for (const revision of [oldRevision, newRevision, badRevision]) {
    const directory = join(root, 'releases', revision);
    await mkdir(join(directory, 'src'), { recursive: true });
    await writeFile(join(directory, 'src/server.js'), '');
    await writeFile(join(directory, 'release-revision.json'), JSON.stringify({
      revision: revision === badRevision ? newRevision : revision,
    }));
  }

  const select = async (revision) => JSON.parse((await run(process.execPath, [cli, root, revision])).stdout);
  const current = join(root, 'current');
  assert.equal((await select(oldRevision)).previous, null);
  assert.equal((await select(newRevision)).previous, 'releases/' + oldRevision);
  assert.equal((await select(newRevision)).previous, 'releases/' + newRevision);
  await assert.rejects(select(badRevision), /does not match the requested revision/);
  assert.equal(await readlink(current), 'releases/' + newRevision);
  assert.equal((await select(oldRevision)).previous, 'releases/' + newRevision);
  assert.equal(await readlink(current), 'releases/' + oldRevision);
  assert.deepEqual((await readdir(root)).sort(), ['current', 'releases']);

  await rm(current);
  await writeFile(current, 'leave this file in place');
  await assert.rejects(select(newRevision), /current path must be a symlink/);
  assert.equal(await readFile(current, 'utf8'), 'leave this file in place');
});
