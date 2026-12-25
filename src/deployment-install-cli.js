import { lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runBundleTar, verifyReleaseBundle } from './release-bundle.js';

function checkMembers(bytes) {
  const args = ['--list', '--gzip', '--file=-', '--quoting-style=escape'];
  const paths = runBundleTar(bytes, args).trimEnd().split('\n');
  if (!paths.every((path) => path.startsWith('syncslot/') && !path.split('/').includes('..'))) {
    throw new Error('Release archive paths must stay inside syncslot/.');
  }
  const entries = runBundleTar(bytes, [...args, '--verbose']).trimEnd().split('\n');
  if (!entries.every((entry) => /^[d-]/.test(entry))) {
    throw new Error('Release archives may contain regular files and directories only.');
  }
}

try {
  const [bundleDirectory, deploymentRoot, expectedRevision, ...extra] = process.argv.slice(2);
  if (!bundleDirectory || !deploymentRoot || !expectedRevision || extra.length) {
    throw new Error('Use npm run deploy:install -- <bundle-directory> <deployment-root> <full-git-sha>.');
  }

  const { metadata, bytes } = await verifyReleaseBundle(bundleDirectory, expectedRevision);
  checkMembers(bytes);
  const releases = join(resolve(deploymentRoot), 'releases');
  const directory = join(releases, metadata.revision);
  const existing = await lstat(directory).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing) throw new Error('The release directory already exists.');

  await mkdir(releases, { recursive: true });
  const staging = await mkdtemp(join(releases, '.install-'));
  try {
    runBundleTar(bytes, [
      '--extract', '--gzip', '--file=-', '--directory', staging,
      '--no-same-owner', '--no-same-permissions', '--keep-old-files',
    ]);
    const unpacked = join(staging, 'syncslot');
    for (const file of ['package.json', 'src/server.js']) {
      if (!(await lstat(join(unpacked, file))).isFile()) {
        throw new Error('The archive is missing a runtime file: ' + file);
      }
    }
    await rename(unpacked, directory);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ directory, ...metadata }));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
