import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { isReleaseVersion, releaseArchiveName } from '../src/release-bundle.js';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const files = ['src', 'web', 'deploy', 'docs', 'README.md', 'package.json', 'package-lock.json'];
const [output, ref = 'HEAD', ...extra] = process.argv.slice(2);

function git(args, encoding = 'utf8') {
  return run('git', args, { cwd: root, encoding, maxBuffer: 16 * 1024 * 1024 });
}

try {
  if (!output || extra.length) throw new Error('Use npm run release:package -- <output-directory> [git-ref].');
  const revision = (await git(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])).stdout.trim();
  const manifest = JSON.parse((await git(['show', revision + ':package.json'])).stdout);
  const { version } = manifest;
  if (!isReleaseVersion(version)) {
    throw new Error('The selected revision has an invalid release version.');
  }

  const archive = releaseArchiveName(version, revision);
  const name = archive.slice(0, -'.tar.gz'.length);
  const stamp = JSON.stringify({ version, revision }) + '\n';
  const { stdout: tar } = await git([
    'archive', '--format=tar', '--prefix=syncslot/', '--add-virtual-file=syncslot/release-revision.json:' + stamp,
    revision, '--', ...files,
  ], 'buffer');
  const compressed = gzipSync(tar, { level: 9 });
  const sha256 = createHash('sha256').update(compressed).digest('hex');
  const metadata = { version, revision, archive, sha256 };

  const parent = resolve(output);
  const directory = join(parent, name);
  await mkdir(parent, { recursive: true });
  await mkdir(directory);
  try {
    await writeFile(join(directory, archive), compressed);
    await writeFile(join(directory, archive + '.sha256'), sha256 + '  ' + archive + '\n');
    await writeFile(join(directory, 'release.json'), JSON.stringify(metadata, null, 2) + '\n');
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  console.log(JSON.stringify({ directory, ...metadata }));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
