import { lstat, mkdtemp, readlink, rename, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isReleaseRevision, readReleaseRevision } from './release-revision.js';

try {
  const [directory, revision, ...extra] = process.argv.slice(2);
  if (!directory || !isReleaseRevision(revision) || extra.length) {
    throw new Error('Use npm run deploy:select -- <deployment-root> <full-git-sha>.');
  }

  const root = resolve(directory);
  const target = 'releases/' + revision;
  const release = join(root, target);
  if (!(await lstat(release)).isDirectory() || await readReleaseRevision(join(release, 'release-revision.json')) !== revision) {
    throw new Error('The installed release does not match the requested revision.');
  }
  if (!(await lstat(join(release, 'src/server.js'))).isFile()) {
    throw new Error('The installed release does not contain a server entry point.');
  }

  const current = join(root, 'current');
  const currentEntry = await lstat(current).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (currentEntry && !currentEntry.isSymbolicLink()) {
    throw new Error('The current path must be a symlink.');
  }
  const previous = currentEntry ? await readlink(current) : null;
  if (previous !== target) {
    const temp = await mkdtemp(join(root, '.release-selection-'));
    try {
      const next = join(temp, 'current');
      await symlink(target, next, 'dir');
      await rename(next, current);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  console.log(JSON.stringify({ revision, previous, current: target }));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
