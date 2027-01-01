import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, cp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { enroll, readToken } from './account-fixture.js';
import { stagingRoot, startStaging } from './staging-fixture.js';

const run = promisify(execFile);
const operatorCli = join(stagingRoot, 'src/operator-cli.js');
const databaseCli = join(stagingRoot, 'src/database-cli.js');
const bookings = '/api/bookings';
const releaseRevision = process.env.SYNCSLOT_ACCEPTANCE_REVISION;

test('a database cutover behind HTTPS retains the final receipts and invalidates old account links', { timeout: 25_000 }, async (t) => {
  const staging = await startStaging(t);
  const credentials = { email: 'cutover@example.test', name: 'Cutover rehearsal', password: 'the original staging password' };
  const customer = await enroll(staging, staging.request, credentials);
  const env = { ...process.env, SYNCSLOT_DB: staging.databasePath };
  await run(process.execPath, [operatorCli, 'grant', credentials.email], { cwd: stagingRoot, env });
  const db = (...args) => run(process.execPath, [databaseCli, ...args], { cwd: stagingRoot, env });
  const directory = dirname(staging.databasePath);
  const earlier = join(directory, 'online.sqlite');
  const final = join(directory, 'final.sqlite');
  const recovered = join(directory, 'recovered.sqlite');
  const rejected = join(directory, 'rejected.sqlite');

  const room = await staging.request('/api/operator/rooms', {
    method: 'POST', headers: customer, body: { name: 'Recovery room', location: 'Test floor', capacity: 4 },
  });
  assert.equal(room.status, 201);
  const schedule = '/api/operator/rooms/' + room.body.room.id + '/slots';
  const firstHour = Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 2 * 86_400_000;
  const slots = [];
  for (const hour of [0, 1, 2]) {
    const startsAt = new Date(firstHour + hour * 3_600_000).toISOString();
    const result = await staging.request(schedule, { method: 'POST', headers: customer, body: { startsAt } });
    assert.equal(result.status, 201);
    slots.push(result.body.slot.id);
  }
  const [firstSlot, lateSlot, availableSlot] = slots;

  const book = (slotId, key, headers) => staging.request(bookings, {
    method: 'POST', headers: { ...headers, 'Idempotency-Key': key }, body: { slotId, name: credentials.name },
  });
  const firstKey = randomUUID();
  const first = await book(firstSlot, firstKey, customer);
  assert.equal(first.status, 201);
  await db('backup', earlier);

  const lateKey = randomUUID();
  const late = await book(lateSlot, lateKey, customer);
  assert.equal(late.status, 201);
  assert.deepEqual(activeBookings(earlier, lateSlot), []);
  const resetPath = '/api/account/password-reset';
  assert.equal((await staging.request(resetPath, { method: 'POST', body: { email: credentials.email } })).status, 202);
  const resetToken = await readToken(staging, credentials.email, '/reset', 'reset');

  await staging.setMaintenance(true);
  const blocked = await book(availableSlot, randomUUID(), customer);
  assert.equal(blocked.status, 503);
  assert.equal(blocked.body.error, 'maintenance');

  await staging.stopBackends();
  assert.equal((await staging.request('/readyz')).body.error, 'maintenance');
  await assert.rejects(staging.deploymentCheck({ maintenance: true }), (error) => {
    assert.equal(error.code, 1);
    const { checks } = JSON.parse(error.stdout);
    assert.deepEqual(checks.slice(0, 6).map(({ passed }) => passed), [true, true, true, false, false, false]);
    return true;
  });
  await db('backup', final);
  assert.deepEqual(activeBookings(final, lateSlot), [late.body.id]);
  async function rejectSnapshot(name, change, error) {
    const path = join(directory, name + '.sqlite');
    await cp(final, path);
    const snapshot = new DatabaseSync(path);
    try {
      change(snapshot);
      assert.equal(snapshot.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally {
      snapshot.close();
    }
    await assert.rejects(db('verify', path), error);
    await assert.rejects(db('restore', path, rejected), error);
    await assert.rejects(access(rejected), { code: 'ENOENT' });
  }

  await rejectSnapshot('weak-index', (snapshot) => {
    snapshot.exec(`
      DROP INDEX bookings_by_active_slot;
      CREATE INDEX bookings_by_active_slot ON bookings(slot_id) WHERE cancelled_at IS NULL;
    `);
  }, /unexpected bookings_by_active_slot index definition/);
  t.diagnostic('The recovery tools rejected an intact SQLite copy with a weakened booking index.');

  await rejectSnapshot('weak-trigger', (snapshot) => {
    snapshot.exec(`
      DROP TRIGGER slots_reject_published_overlap_insert;
      CREATE TRIGGER slots_reject_published_overlap_insert BEFORE INSERT ON slots BEGIN SELECT 1; END;
    `);
  }, /unexpected slots_reject_published_overlap_insert trigger definition/);
  await rejectSnapshot('overlap', (snapshot) => {
    const trigger = 'slots_reject_published_overlap_update';
    const original = snapshot.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').get(trigger).sql;
    snapshot.exec('DROP TRIGGER ' + trigger);
    snapshot.prepare('UPDATE slots SET starts_at = ? WHERE id = ?')
      .run(new Date(firstHour + 1_800_000).toISOString(), lateSlot);
    snapshot.exec(original);
  }, /overlapping published slots/);
  await rejectSnapshot('hidden', (snapshot) => {
    snapshot.prepare('UPDATE slots SET withdrawn_at = ? WHERE id = ?').run(new Date().toISOString(), firstSlot);
  }, /active booking on a withdrawn slot/);
  t.diagnostic('Recovery rejected a weakened trigger, overlapping inventory and a hidden booking before publication.');

  await db('restore', final, recovered);
  const verification = await db('verify', recovered);
  assert.match(verification.stdout, /passed integrity and foreign key checks/);

  await staging.startRecoveredBackends(recovered, staging.databasePath);
  await assert.rejects(staging.deploymentCheck({ maintenance: true, database: recovered }), (error) => {
    assert.equal(error.code, 1);
    const { checks } = JSON.parse(error.stdout);
    assert.deepEqual(checks.slice(0, 7).map(({ passed }) => passed), [true, true, true, true, true, false, false]);
    return true;
  });
  t.diagnostic('The maintenance check rejected two ready workers using different SQLite files.');
  await staging.stopBackends();

  if (releaseRevision) {
    const alternateRoot = join(directory, 'alternate-release');
    await cp(stagingRoot, alternateRoot, { recursive: true });
    const otherRevision = (releaseRevision.startsWith('a') ? 'b' : 'a') + releaseRevision.slice(1);
    const stampPath = join(alternateRoot, 'release-revision.json');
    const stamp = JSON.parse(await readFile(stampPath, 'utf8'));
    await writeFile(stampPath, JSON.stringify({ ...stamp, revision: otherRevision }) + '\n');
    await staging.startRecoveredBackends(recovered, recovered, { secondRoot: alternateRoot });
    await assert.rejects(staging.deploymentCheck({ maintenance: true, database: recovered }), (error) => {
      assert.equal(error.code, 1);
      const { checks } = JSON.parse(error.stdout);
      assert.ok(checks.slice(0, 7).every(({ passed }) => passed));
      const revision = checks.find(({ name }) => name === 'worker release revision');
      assert.equal(revision.passed, false);
      assert.equal(revision.expected, releaseRevision);
      assert.deepEqual(Object.values(revision.observed), [releaseRevision, otherRevision]);
      return true;
    });
    t.diagnostic('The maintenance check rejected a mismatched worker release revision.');
    await staging.stopBackends();
  }

  await staging.startRecoveredBackends(recovered);
  const workers = await staging.backendReadiness();
  assert.deepEqual(workers.map(({ body }) => body), [{ status: 'ready' }, { status: 'ready' }]);
  assert.equal((await staging.request('/readyz')).status, 503);
  const gated = await staging.deploymentCheck({ maintenance: true, database: recovered, revision: releaseRevision });
  assert.deepEqual(gated.checks.slice(0, 5).map(({ status, passed }) => [status, passed]),
    [[308, true], [503, true], [503, true], [200, true], [200, true]]);
  assert.deepEqual(gated.checks.slice(5, 7), [
    { name: 'shared SQLite database', passed: true },
    { name: 'expected SQLite database', passed: true },
  ]);
  if (releaseRevision) {
    const revision = gated.checks.find(({ name }) => name === 'worker release revision');
    assert.equal(revision.expected, releaseRevision);
    assert.equal(revision.passed, true);
    assert.deepEqual(Object.values(revision.observed), [releaseRevision, releaseRevision]);
  }
  await assert.rejects(staging.deploymentCheck({ maintenance: true, database: staging.databasePath }), (error) => {
    assert.equal(error.code, 1);
    const { checks } = JSON.parse(error.stdout);
    assert.deepEqual(checks.slice(0, 7).map(({ passed }) => passed), [true, true, true, true, true, true, false]);
    return true;
  });
  await staging.setMaintenance(false);
  assert.equal((await staging.request('/readyz')).status, 200);
  const reopened = await staging.deploymentCheck({ database: recovered });
  assert.deepEqual(reopened.checks.slice(0, 5).map(({ status, passed }) => [status, passed]),
    [[308, true], [200, true], [200, true], [200, true], [200, true]]);
  const dataChecks = (report) => report.checks.filter(({ name }) =>
    ['shared SQLite database', 'expected SQLite database', 'worker release revision'].includes(name));
  assert.deepEqual(dataChecks(reopened), dataChecks(gated));

  assert.equal((await staging.request(bookings, { headers: customer })).status, 401);
  const staleReset = await staging.request(resetPath, {
    method: 'PUT', body: { token: resetToken, password: 'a replacement staging password' },
  });
  assert.equal(staleReset.status, 400);
  assert.equal(staleReset.body.error, 'invalid_reset_link');
  const signedIn = await staging.request('/api/session', { method: 'POST', body: credentials });
  assert.equal(signedIn.status, 200);
  const session = { Cookie: signedIn.headers['set-cookie'][0].split(';', 1)[0] };
  const history = await staging.request(bookings, { headers: session });
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.bookings.map(({ id }) => id).sort(), [first.body.id, late.body.id].sort());
  const page = await staging.request(bookings + '?view=active', { headers: session });
  assert.equal(page.status, 200);
  assert.deepEqual(page.body.bookings.map(({ id }) => id).sort(), [first.body.id, late.body.id].sort());
  assert.equal(page.body.nextBefore, null);
  assert.equal((await staging.request('/api/operator/rooms', { headers: session })).status, 200);
  const lookup = (headers) => staging.request('/api/operator/bookings/lookup', {
    method: 'POST', headers, body: { reference: late.body.id },
  });
  assert.equal((await lookup(customer)).status, 401);
  const recoveredBooking = await lookup(session);
  assert.equal(recoveredBooking.status, 200);
  assert.deepEqual(recoveredBooking.body.booking, {
    id: late.body.id, room: 'Recovery room', location: 'Test floor', status: 'upcoming', cancelledAt: null,
    startsAt: new Date(firstHour + 3_600_000).toISOString(), endsAt: new Date(firstHour + 7_200_000).toISOString(),
  });
  t.diagnostic('A fresh operator session found the original booking reference after recovery.');

  const context = await staging.request(bookings + '/context', { headers: session });
  assert.equal(context.status, 200);
  const replay = await staging.request(bookings + '/submit', {
    method: 'POST', headers: { ...session, 'Idempotency-Key': lateKey },
    body: { slotId: lateSlot, name: credentials.name, bookingOwner: context.body.owner },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.body, late.body);
  assert.deepEqual(activeBookings(recovered, availableSlot), []);
  t.diagnostic('The final backup captured the booking committed after the online snapshot.');

  const logOffset = (await readFile(staging.accessLog, 'utf8')).length;
  const attempts = await Promise.all(Array.from({ length: 30 }, () => book(availableSlot, randomUUID(), session)));
  const confirmed = attempts.filter(({ status }) => status === 201);
  const conflicts = attempts.filter(({ status, body }) => status === 409 && body.error === 'slot_taken');
  assert.equal(confirmed.length, 1);
  assert.equal(conflicts.length, 29);

  const proxyLog = (await readFile(staging.accessLog, 'utf8')).slice(logOffset).split('\n');
  for (const address of staging.addresses) {
    assert.ok(proxyLog.some((line) => line.startsWith('POST /api/bookings ') && line.endsWith(' ' + address)));
  }
  assert.deepEqual(activeBookings(recovered, availableSlot), [confirmed[0].body.id]);
  assert.deepEqual(activeBookings(staging.databasePath, availableSlot), []);
  assert.deepEqual(activeBookings(final, availableSlot), []);
  t.diagnostic('After cutover, 30 HTTPS requests reached both recovered workers and produced 1 booking and 29 conflicts.');

  const scheduleOffset = (await readFile(staging.accessLog, 'utf8')).length;
  const competingStarts = Array.from({ length: 12 }, (_, index) =>
    new Date(firstHour + 4 * 3_600_000 + index * 4 * 60_000).toISOString());
  const competing = await Promise.all(competingStarts.map((startsAt) =>
    staging.request(schedule, { method: 'POST', headers: session, body: { startsAt } })));
  const published = competing.filter(({ status }) => status === 201);
  assert.equal(published.length, 1);
  assert.equal(competing.filter(({ status, body }) => status === 409 && body.error === 'slot_overlap').length, 11);
  const scheduleLog = (await readFile(staging.accessLog, 'utf8')).slice(scheduleOffset).split('\n');
  for (const address of staging.addresses) {
    assert.ok(scheduleLog.some((line) => line.startsWith('POST ' + schedule + ' ') && line.endsWith(' ' + address)));
  }
  const after = await staging.request(schedule, { headers: session });
  assert.equal(after.status, 200);
  assert.deepEqual(after.body.slots.map(({ id }) => id), [...slots, published[0].body.slot.id]);
  t.diagnostic('After cutover, 12 competing slot publications reached both workers and produced 1 slot and 11 conflicts.');
});

function activeBookings(path, slotId) {
  const copy = new DatabaseSync(path, { readOnly: true });
  try {
    const query = 'SELECT id FROM bookings WHERE slot_id = ? AND cancelled_at IS NULL';
    return copy.prepare(query).all(slotId).map(({ id }) => id);
  } finally {
    copy.close();
  }
}
