import { verifyReleaseBundle } from './release-bundle.js';

try {
  const [directory, revision, ...extra] = process.argv.slice(2);
  if (!directory || extra.length) {
    throw new Error('Use npm run release:verify -- <bundle-directory> [full-git-sha].');
  }
  const { metadata } = await verifyReleaseBundle(directory, revision);
  console.log(JSON.stringify(metadata));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
