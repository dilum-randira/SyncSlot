import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { releaseArchiveName, runBundleTar, verifyReleaseBundle } from '../src/release-bundle.js';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-release-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function packageRevision(output, ref = 'HEAD') {
  const { stdout } = await run(process.execPath, ['scripts/package-release.js', output, ref], { cwd: root });
  return JSON.parse(stdout);
}

async function extractRelease(bundle, output) {
  const { bytes } = await verifyReleaseBundle(bundle.directory, bundle.revision);
  await mkdir(output);
  runBundleTar(bytes, ['-xzf', '-', '-C', output]);
  return join(output, 'syncslot');
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

test('the release archive is reproducible and retains the exact Git revision', { timeout: 15_000 }, async (t) => {
  const directory = await temporaryDirectory(t);
  const { stdout: head } = await run('git', ['rev-parse', 'HEAD'], { cwd: root });
  const firstOutput = join(directory, 'first');
  const [first, second] = await Promise.all([
    packageRevision(firstOutput),
    packageRevision(join(directory, 'second'), head.trim()),
  ]);

  const firstPath = join(first.directory, first.archive);
  const firstBytes = await readFile(firstPath);
  const secondBytes = await readFile(join(second.directory, second.archive));
  assert.ok(firstBytes.equals(secondBytes), 'The same commit should produce the same compressed bytes');
  assert.equal(first.revision, head.trim());
  assert.equal(first.sha256, sha256(firstBytes));
  assert.deepEqual(JSON.parse(await readFile(join(first.directory, 'release.json'), 'utf8')), {
    version: first.version, revision: first.revision, archive: first.archive, sha256: first.sha256,
  });
  assert.equal(await readFile(firstPath + '.sha256', 'utf8'), first.sha256 + '  ' + first.archive + '\n');
  const { stdout: verified } = await run(process.execPath, [
    'src/release-verify-cli.js', first.directory, first.revision,
  ], { cwd: root });
  assert.deepEqual(JSON.parse(verified), { version: first.version, revision: first.revision, archive: first.archive, sha256: first.sha256 });
  const { stdout: stamp } = await run('tar', ['-xOzf', firstPath, 'syncslot/release-revision.json']);
  assert.deepEqual(JSON.parse(stamp), { version: first.version, revision: head.trim() });

  const { stdout } = await run('tar', ['-tzf', firstPath]);
  const paths = stdout.trim().split('\n');
  for (const required of [
    'src/server.js', 'src/booking-indexes.js', 'src/deployment-check-cli.js', 'web/index.html', 'deploy/nginx/syncslot.conf.example',
    'deploy/systemd/syncslot@.service', 'deploy/systemd/service.env.example', 'docs/deployment.md',
  ]) {
    assert.ok(paths.includes('syncslot/' + required), required);
  }
  assert.ok(paths.every((path) => path.startsWith('syncslot/') && !path.split('/').includes('..')));
  assert.ok(!paths.some((path) => /^syncslot\/(?:node_modules|data|mail-outbox|\.git)(?:\/|$)/.test(path)));

  await assert.rejects(packageRevision(firstOutput), /EEXIST/);
  assert.equal(sha256(await readFile(firstPath)), first.sha256);
  const invalidOutput = join(directory, 'invalid');
  await mkdir(invalidOutput);
  await assert.rejects(packageRevision(invalidOutput, '--all'));
  assert.deepEqual(await readdir(invalidOutput), []);
});

test('a bundle with a matching checksum cannot install a different embedded revision', { timeout: 15_000 }, async (t) => {
  const directory = await temporaryDirectory(t);
  const source = join(directory, 'source');
  const deployment = join(directory, 'deployment');
  await mkdir(join(source, 'syncslot/src'), { recursive: true });
  await mkdir(deployment);
  const version = '0.1.0';
  const revision = 'a'.repeat(40);
  const archive = releaseArchiveName(version, revision);
  await writeFile(join(source, 'syncslot/package.json'), JSON.stringify({ name: 'syncslot', version }));
  await writeFile(join(source, 'syncslot/src/server.js'), '');
  await writeFile(join(source, 'syncslot/release-revision.json'), JSON.stringify({ version, revision: 'b'.repeat(40) }));
  await run('tar', ['-czf', join(directory, archive), '-C', source, 'syncslot']);
  const checksum = sha256(await readFile(join(directory, archive)));
  await writeFile(join(directory, 'release.json'), JSON.stringify({ version, revision, archive, sha256: checksum }));
  await writeFile(join(directory, archive + '.sha256'), checksum + '  ' + archive + '\n');

  for (const args of [
    ['src/release-verify-cli.js', directory, revision],
    ['src/deployment-install-cli.js', directory, deployment, revision],
  ]) {
    await assert.rejects(run(process.execPath, args, { cwd: root }), /archived release revision or version does not match/);
  }
  assert.deepEqual(await readdir(deployment), []);
});

test('the unpacked release passes HTTPS, database cutover and release switching checks', { timeout: 60_000 }, async (t) => {
  const directory = await temporaryDirectory(t);
  const [bundle, baseline] = await Promise.all([
    packageRevision(join(directory, 'bundle')),
    packageRevision(join(directory, 'baseline-bundle'), process.env.SYNCSLOT_RELEASE_BASELINE || 'HEAD^'),
  ]);
  assert.notEqual(bundle.revision, baseline.revision, 'The upgrade rehearsal requires two distinct releases');
  const appRoot = await extractRelease(bundle, join(directory, 'unpacked'));

  const args = ['--test', 'acceptance/https-staging.js', 'acceptance/recovery.js', 'acceptance/release-switch.js'];
  try {
    const { stdout } = await run(process.execPath, args, {
      cwd: root,
      env: {
        ...process.env, NODE_TEST_CONTEXT: undefined, SYNCSLOT_ACCEPTANCE_ROOT: appRoot,
        SYNCSLOT_ACCEPTANCE_REVISION: bundle.revision,
        SYNCSLOT_ACCEPTANCE_BUNDLE: bundle.directory,
        SYNCSLOT_ACCEPTANCE_BASELINE_BUNDLE: baseline.directory, SYNCSLOT_ACCEPTANCE_BASELINE_REVISION: baseline.revision,
      },
      timeout: 45_000,
    });
    t.diagnostic(stdout.trim());
    assert.match(stdout, /30 simultaneous HTTPS requests reached both workers and produced 1 booking and 29 conflicts/);
    assert.match(stdout, /The recovery tools rejected an intact SQLite copy with a weakened booking index/);
    assert.match(stdout, /Recovery rejected a weakened trigger, overlapping inventory and a hidden booking before publication/);
    assert.match(stdout, /After cutover, 12 competing slot publications reached both workers and produced 1 slot and 11 conflicts/);
    assert.match(stdout, /The maintenance check rejected two ready workers using different SQLite files/);
    assert.match(stdout, /The maintenance check rejected a mismatched worker release revision/);
    assert.match(stdout, /The production check rejected drift in one ready worker without logging mail settings/);
    assert.match(stdout, /After cutover, 30 HTTPS requests reached both recovered workers and produced 1 booking and 29 conflicts/);
    assert.match(stdout, /The candidate retained the original booking reference after switching both workers/);
    assert.match(stdout, /The previous release retained a booking accepted by the candidate after rollback/);
  } catch (error) {
    if (error.stdout) t.diagnostic(error.stdout.trim());
    throw error;
  }

  const installed = await readdir(appRoot);
  assert.ok(!installed.includes('node_modules'));
});
