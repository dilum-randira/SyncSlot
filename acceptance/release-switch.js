import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { enroll } from './account-fixture.js';
import { stagingRoot, startStaging } from './staging-fixture.js';

const run = promisify(execFile);
const revision = process.env.SYNCSLOT_ACCEPTANCE_REVISION;
const baseline = process.env.SYNCSLOT_ACCEPTANCE_BASELINE_REVISION;
const candidateBundle = process.env.SYNCSLOT_ACCEPTANCE_BUNDLE;
const baselineBundle = process.env.SYNCSLOT_ACCEPTANCE_BASELINE_BUNDLE;
const bookings = '/api/bookings';

test('both workers can switch between real packaged revisions under HTTPS maintenance', { timeout: 25_000 }, async (t) => {
  assert.ok(revision && baseline && candidateBundle && baselineBundle, 'Run this rehearsal through npm run test:release.');
  const deployment = await mkdtemp(join(tmpdir(), 'syncslot-release-switch-'));
  t.after(() => rm(deployment, { recursive: true, force: true }));
  const install = async (bundle, target) => {
    const { stdout } = await run(process.execPath, [
      join(stagingRoot, 'src/deployment-install-cli.js'), bundle, deployment, target,
    ], { cwd: stagingRoot });
    return JSON.parse(stdout).directory;
  };
  assert.equal(await install(baselineBundle, baseline), join(deployment, 'releases', baseline));
  const competingInstalls = await Promise.allSettled([install(candidateBundle, revision), install(candidateBundle, revision)]);
  assert.equal(competingInstalls.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(competingInstalls.find(({ status }) => status === 'fulfilled').value, join(deployment, 'releases', revision));
  assert.match(competingInstalls.find(({ status }) => status === 'rejected').reason.message,
    /already exists|EEXIST|ENOTEMPTY/);
  assert.deepEqual((await readdir(join(deployment, 'releases'))).sort(), [baseline, revision].sort());
  assert.deepEqual(await readdir(deployment), ['releases']);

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
  const schedule = '/api/operator/rooms/' + room.body.room.id + '/slots';
  const firstHour = Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 2 * 86_400_000;
  const slots = [];
  for (const hour of [0, 1]) {
    const startsAt = new Date(firstHour + hour * 3_600_000).toISOString();
    const slot = await staging.request(schedule, { method: 'POST', headers, body: { startsAt } });
    assert.equal(slot.status, 201);
    slots.push(slot.body.slot.id);
  }
  const [firstSlot, secondSlot] = slots;
  const firstKey = randomUUID();
  const book = (slotId, key) => staging.request(bookings, {
    method: 'POST', headers: { ...headers, 'Idempotency-Key': key },
    body: { slotId, name: credentials.name },
  });
  const first = await book(firstSlot, firstKey);
  assert.equal(first.status, 201);

  await staging.setMaintenance(true);
  assert.equal((await book(firstSlot, firstKey)).status, 503);
  await staging.stopBackends();
  assert.equal(await select(revision), 'releases/' + baseline);
  await staging.startRecoveredBackends(staging.databasePath);
  await verifyWorkers(revision, true);
  await staging.setMaintenance(false);
  await verifyWorkers(revision, false);

  const replay = await book(firstSlot, firstKey);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.body, first.body);
  t.diagnostic('The candidate retained the original booking reference after switching both workers.');

  const secondKey = randomUUID();
  const second = await book(secondSlot, secondKey);
  assert.equal(second.status, 201);
  await staging.setMaintenance(true);
  assert.equal((await book(secondSlot, secondKey)).status, 503);
  await staging.stopBackends();
  assert.equal(await select(baseline), 'releases/' + revision);
  await staging.startRecoveredBackends(staging.databasePath);
  await verifyWorkers(baseline, true);
  await staging.setMaintenance(false);
  await verifyWorkers(baseline, false);

  const rolledBack = await book(secondSlot, secondKey);
  assert.equal(rolledBack.status, 200);
  assert.equal(rolledBack.headers['idempotency-replayed'], 'true');
  assert.deepEqual(rolledBack.body, second.body);
  const competing = await book(secondSlot, randomUUID());
  assert.equal(competing.status, 409);
  assert.equal(competing.body.error, 'slot_taken');
  const history = await staging.request(bookings, { headers });
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.bookings.map(({ id }) => id).sort(), [first.body.id, second.body.id].sort());
  t.diagnostic('The previous release retained a booking accepted by the candidate after rollback.');
});
