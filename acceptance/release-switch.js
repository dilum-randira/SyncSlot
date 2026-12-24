import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { enroll } from './account-fixture.js';
import { stagingRoot, startStaging } from './staging-fixture.js';

const run = promisify(execFile);
const revision = process.env.SYNCSLOT_ACCEPTANCE_REVISION;
const baseline = process.env.SYNCSLOT_ACCEPTANCE_BASELINE_REVISION;
const baselineRoot = process.env.SYNCSLOT_ACCEPTANCE_BASELINE_ROOT;
const bookings = '/api/bookings';

test('both workers can switch between real packaged revisions under HTTPS maintenance', { timeout: 25_000 }, async (t) => {
  assert.ok(revision && baseline && baselineRoot, 'Run this rehearsal through npm run test:release.');
  const deployment = await mkdtemp(join(tmpdir(), 'syncslot-release-switch-'));
  t.after(() => rm(deployment, { recursive: true, force: true }));
  const releases = join(deployment, 'releases');
  await mkdir(releases);
  await Promise.all([
    cp(stagingRoot, join(releases, revision), { recursive: true }),
    cp(baselineRoot, join(releases, baseline), { recursive: true }),
  ]);

  async function select(target) {
    const { stdout } = await run(process.execPath, [
      join(stagingRoot, 'src/deployment-select-cli.js'), deployment, target,
    ], { cwd: stagingRoot });
    const selected = JSON.parse(stdout);
    assert.equal(selected.revision, target);
    return selected.previous;
  }

  assert.equal(await select(baseline), null);
  const staging = await startStaging(t, { workerRoot: join(deployment, 'current') });

  async function verifyWorkers(target, maintenance) {
    const report = await staging.deploymentCheck({ maintenance, revision: target, database: staging.databasePath });
    assert.ok(report.checks.every(({ passed }) => passed));
    const check = report.checks.find(({ name }) => name === 'worker release revision');
    assert.equal(check.expected, target);
    assert.deepEqual(Object.values(check.observed), [target, target]);
  }

  await verifyWorkers(baseline, false);
  const credentials = { email: 'release-switch@example.test', name: 'Switch rehearsal', password: 'release switch password' };
  const headers = await enroll(staging, staging.request, credentials);
  await run(process.execPath, [join(stagingRoot, 'src/operator-cli.js'), 'grant', credentials.email], {
    cwd: stagingRoot, env: { ...process.env, SYNCSLOT_DB: staging.databasePath },
  });
  const room = await staging.request('/api/operator/rooms', {
    method: 'POST', headers, body: { name: 'Release rehearsal room', location: 'Test floor', capacity: 4 },
  });
  assert.equal(room.status, 201);
  const startsAt = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 2 * 86_400_000).toISOString();
  const slot = await staging.request('/api/operator/rooms/' + room.body.room.id + '/slots', {
    method: 'POST', headers, body: { startsAt },
  });
  assert.equal(slot.status, 201);
  const key = randomUUID();
  const book = () => staging.request(bookings, {
    method: 'POST', headers: { ...headers, 'Idempotency-Key': key },
    body: { slotId: slot.body.slot.id, name: credentials.name },
  });
  const first = await book();
  assert.equal(first.status, 201);

  await staging.setMaintenance(true);
  assert.equal((await book()).status, 503);
  await staging.stopBackends();
  assert.equal(await select(revision), 'releases/' + baseline);
  await staging.startRecoveredBackends(staging.databasePath);
  await verifyWorkers(revision, true);
  await staging.setMaintenance(false);
  await verifyWorkers(revision, false);

  const replay = await book();
  assert.equal(replay.status, 200);
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.body, first.body);
  t.diagnostic('The candidate retained the original booking reference after switching both workers.');
});
