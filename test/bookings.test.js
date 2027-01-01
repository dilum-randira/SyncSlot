import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { schemaVersion } from '../src/migrations.js';

test('one slot has exactly one owner across two server processes', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const { slots } = await availability(first.url);
  const [contested, ...otherSlots] = slots.filter(isStableSlot);

  const attempts = await Promise.all(Array.from({ length: 30 }, (_, index) => (
    reserve(index % 2 === 0 ? first.url : second.url, contested.id, `Customer ${index}`)
  )));
  const successes = attempts.filter(({ status }) => status === 201);
  const conflicts = attempts.filter(({ status }) => status === 409);
  assert.equal(successes.length, 1);
  assert.equal(conflicts.length, 29);
  assert.ok(conflicts.every(({ body }) => body.error === 'slot_taken'));
  assert.equal(successes[0].body.slotId, contested.id);

  const [another, third] = otherSlots;
  const otherResults = await Promise.all([
    reserve(first.url, another.id, 'Customer A'),
    reserve(second.url, third.id, 'Customer B'),
  ]);
  assert.deepEqual(otherResults.map(({ status }) => status), [201, 201]);

  await Promise.all([first.stop(), second.stop()]);
  const restarted = await fixture.start();
  const restored = await availability(restarted.url);
  assert.equal(restored.slots.find(({ id }) => id === contested.id).available, false);
  assert.equal((await reserve(restarted.url, contested.id, 'Another customer')).status, 409);

  const database = new DatabaseSync(fixture.path, { readOnly: true });
  try {
    const rows = database.prepare('SELECT id FROM bookings WHERE slot_id = ?').all(contested.id);
    assert.deepEqual(rows.map(({ id }) => id), [successes[0].body.id]);
  } finally {
    database.close();
  }
});

test('idempotent retries converge across processes and survive restart', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const { slots } = await availability(first.url);
  const [slot, other] = slots.filter(isStableSlot);
  const key = 'client-key-with-a-unique-booking-001';

  const sends = await Promise.all(Array.from({ length: 24 }, (_, index) => {
    const url = index % 2 === 0 ? first.url : second.url;
    return reserve(url, slot.id, '  Same customer  ', key);
  }));
  const created = sends.find(({ status }) => status === 201);
  assert.equal(sends.filter(({ status }) => status === 201).length, 1);
  assert.equal(created.replayed, null);
  const replays = sends.filter(({ status }) => status === 200);
  assert.equal(replays.length, 23);
  for (const replay of replays) {
    assert.equal(replay.replayed, 'true');
    assert.deepEqual(replay.body, created.body);
  }

  const changedName = await reserve(second.url, slot.id, 'Different customer', key);
  const changedSlot = await reserve(second.url, other.id, 'Same customer', key);
  for (const result of [changedName, changedSlot]) {
    assert.equal(result.status, 409);
    assert.equal(result.body.error, 'idempotency_key_reused');
  }

  const independent = await reserve(second.url, slot.id, 'Another customer', 'other-client-key-for-booking-001');
  assert.equal(independent.status, 409);
  assert.equal(independent.body.error, 'slot_taken');
  assert.equal((await availability(second.url)).slots.find(({ id }) => id === other.id).available, true);

  await Promise.all([first.stop(), second.stop()]);
  const database = new DatabaseSync(fixture.path);
  try {
    database.prepare('UPDATE slots SET starts_at = ?, ends_at = ? WHERE id = ?')
      .run('2000-01-01T00:00:00.000Z', '2000-01-01T01:00:00.000Z', slot.id);
    const rows = database.prepare('SELECT id, slot_id AS slotId FROM bookings WHERE idempotency_key = ?').all(key);
    assert.deepEqual(rows.map((row) => ({ ...row })), [{ id: created.body.id, slotId: slot.id }]);
  } finally {
    database.close();
  }

  const restarted = await fixture.start();
  const replay = await reserve(restarted.url, slot.id, 'Same customer', key);
  assert.equal(replay.status, 200);
  assert.equal(replay.replayed, 'true');
  assert.deepEqual(replay.body, created.body);
});

test('an owner-checked booking rejects an account switch even before a booking exists', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const ownerCookie = await registerCustomer(first.url, 'original-owner');
  const otherCookie = await registerCustomer(second.url, 'other-owner');
  const context = (url, cookie) => requestJson(url, '/api/bookings/context', 'GET', undefined, cookie);
  const original = await context(first.url, ownerCookie);
  assert.equal(original.status, 200);
  assert.match(original.body.owner, /^[a-f0-9-]{36}$/);
  assert.notEqual((await context(second.url, otherCookie)).body.owner, original.body.owner);
  assert.deepEqual((await context(second.url)).body, { owner: null });
  assert.equal((await context(first.url, 'syncslot_session=' + '0'.repeat(64))).status, 401);

  const { slots } = await availability(first.url);
  const slot = slots.find(isStableSlot);
  const attempt = { slotId: slot.id, name: 'Original owner', bookingOwner: original.body.owner };
  const key = 'original-owner-before-first-booking';
  const post = (url, body, cookie) =>
    requestJson(url, '/api/bookings/submit', 'POST', body, cookie, { 'Idempotency-Key': key });
  for (const [body, cookie] of [[attempt, otherCookie], [attempt, undefined], [{ ...attempt, bookingOwner: null }, otherCookie]]) {
    const result = await post(second.url, body, cookie);
    assert.equal(result.status, 409);
    assert.equal(result.body.error, 'booking_owner_changed');
  }
  assert.equal((await availability(first.url)).slots.find(({ id }) => id === slot.id).available, true);

  const booked = await post(second.url, attempt, ownerCookie);
  assert.equal(booked.status, 201);
  const replay = await post(first.url, attempt, ownerCookie);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, booked.body);
});

test('concurrent startup upgrades an original database without losing bookings', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const originalSchema = await readFile(new URL('./fixtures/initial-schema.sql', import.meta.url), 'utf8');
  const original = new DatabaseSync(fixture.path);
  const startsAt = new Date(Date.now() + 3_600_000).toISOString();
  const endsAt = new Date(Date.now() + 7_200_000).toISOString();

  try {
    original.exec(originalSchema);
    original.prepare('INSERT INTO rooms VALUES (?, ?, ?, ?)').run('legacy', 'Original Room', 3, 'Level 0');
    original.prepare('INSERT INTO slots (id, room_id, starts_at, ends_at) VALUES (?, ?, ?, ?)').run('legacy-slot', 'legacy', startsAt, endsAt);
    original.prepare('INSERT INTO bookings VALUES (?, ?, ?, ?)').run('legacy-booking', 'legacy-slot', 'Original customer', startsAt);
  } finally {
    original.close();
  }

  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const source = await availability(first.url);
  assert.equal(source.slots.find(({ id }) => id === 'legacy-slot').available, false);
  assert.equal((await reserve(second.url, 'legacy-slot', 'New customer')).status, 409);

  const upgraded = new DatabaseSync(fixture.path, { readOnly: true });
  try {
    const version = upgraded.prepare('PRAGMA user_version').get().user_version;
    assert.equal(version, schemaVersion);
    assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
    const booking = upgraded.prepare('SELECT customer_name, idempotency_key, customer_id, cancelled_at FROM bookings WHERE id = ?').get('legacy-booking');
    assert.deepEqual({ ...booking }, { customer_name: 'Original customer', idempotency_key: null, customer_id: null, cancelled_at: null });
  } finally {
    upgraded.close();
  }
});

test('booking requests return clear validation and stale inventory responses', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const { url } = await fixture.start();
  assert.equal((await fetch(url)).status, 200);
  assert.equal((await fetch(`${url}/app.js`)).status, 200);
  assert.equal((await fetch(`${url}/styles.css`)).status, 200);
  assert.equal((await fetch(`${url}/api/bookings`, { method: 'PUT' })).status, 405);
  assert.equal((await fetch(`${url}/api/bookings`)).status, 401);
  assert.equal((await reserve(url, 'unknown', 'Customer')).status, 404);
  assert.equal((await reserve(url, 'unknown', '  ')).status, 400);

  const invalidKey = await reserve(url, 'unknown', 'Customer', 'short-key');
  assert.equal(invalidKey.status, 400);
  assert.equal(invalidKey.body.error, 'invalid_idempotency_key');

  const invalidJson = await post(url, '{"slotId":');
  assert.equal(invalidJson.status, 400);
  assert.equal((await invalidJson.json()).error, 'invalid_json');
  assert.equal((await post(url, 'a'.repeat(5000))).status, 413);
  assert.equal((await post(url, '{}', 'text/plain')).status, 415);

  const database = new DatabaseSync(fixture.path);
  try {
    database.prepare('INSERT INTO slots (id, room_id, starts_at, ends_at) VALUES (?, ?, ?, ?)')
      .run('elapsed', 'lotus', '2000-01-01T00:00:00.000Z', '2000-01-01T01:00:00.000Z');
  } finally {
    database.close();
  }
  const expired = await reserve(url, 'elapsed', 'Customer');
  assert.equal(expired.status, 409);
  assert.equal(expired.body.error, 'slot_elapsed');
});

test('account history and receipt replays are private across servers', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(true), fixture.start(true)]);
  const { slots } = await availability(first.url);
  const [signedInSlot, guestSlot, unusedSlot] = slots.filter(isStableSlot);
  const credentials = { email: 'Alice@Example.test', name: 'Alice', password: 'a long test password 1' };
  const account = await requestJson(first.url, '/api/account', 'POST', credentials);
  assert.equal(account.status, 201);
  assert.equal(account.body.customer.email, 'alice@example.test');
  assert.match(account.setCookie, /HttpOnly; SameSite=Strict; Max-Age=86400; Secure$/);

  const cookie = account.setCookie.split(';')[0];
  const key = 'same-customer-replay-is-private-001';
  const signedIn = await requestJson(second.url, '/api/bookings', 'POST',
    { slotId: signedInSlot.id, name: 'Alice' }, cookie, { 'Idempotency-Key': key });
  assert.equal(signedIn.status, 201);
  assert.equal((await reserve(second.url, guestSlot.id, 'Alice')).status, 201);

  const accountHistory = await requestJson(second.url, '/api/bookings', 'GET', undefined, cookie);
  assert.equal(accountHistory.status, 200);
  assert.deepEqual(accountHistory.body.bookings.map(({ id }) => id), [signedIn.body.id]);
  assert.equal((await requestJson(second.url, '/api/bookings', 'GET')).status, 401);

  const other = await requestJson(first.url, '/api/account', 'POST',
    { ...credentials, email: 'bob@example.test' });
  assert.equal(other.status, 201);
  const otherCookie = other.setCookie.split(';')[0];
  const otherHistory = await requestJson(second.url, '/api/bookings', 'GET', undefined, otherCookie);
  assert.deepEqual(otherHistory.body, { bookings: [] });
  const retry = { slotId: signedInSlot.id, name: 'Alice' };
  const retryHeaders = { 'Idempotency-Key': key };
  const foreignReplay = await requestJson(second.url, '/api/bookings', 'POST', retry, otherCookie, retryHeaders);
  assert.equal(foreignReplay.status, 409);
  assert.equal(foreignReplay.body.error, 'idempotency_key_reused');

  const duplicate = await requestJson(second.url, '/api/account', 'POST', { ...credentials, email: 'alice@example.test' });
  assert.equal(duplicate.status, 409);
  const missingUser = await requestJson(second.url, '/api/session', 'POST', { ...credentials, email: 'no-user@example.test' });
  const incorrect = await requestJson(second.url, '/api/session', 'POST', { ...credentials, password: 'a wrong password phrase' });
  assert.equal(incorrect.status, 401);
  assert.equal(missingUser.status, 401);
  assert.deepEqual(incorrect.body, missingUser.body);

  const login = await requestJson(second.url, '/api/session', 'POST', credentials, cookie);
  assert.equal(login.status, 200);
  const rotatedCookie = login.setCookie.split(';')[0];
  assert.notEqual(rotatedCookie, cookie);
  assert.equal((await requestJson(first.url, '/api/bookings', 'GET', undefined, cookie)).status, 401);

  const ownerReplay = await requestJson(first.url, '/api/bookings', 'POST', retry, rotatedCookie, retryHeaders);
  assert.equal(ownerReplay.status, 200);
  assert.deepEqual(ownerReplay.body, signedIn.body);

  const crossOrigin = await requestJson(first.url, '/api/session', 'DELETE', undefined, rotatedCookie,
    { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(crossOrigin.status, 403);
  assert.equal((await requestJson(second.url, '/api/bookings', 'GET', undefined, rotatedCookie)).status, 200);

  const logout = await requestJson(first.url, '/api/session', 'DELETE', undefined, rotatedCookie);
  assert.equal(logout.status, 204);
  assert.match(logout.setCookie, /Max-Age=0; Secure$/);
  assert.equal((await requestJson(second.url, '/api/bookings', 'GET', undefined, rotatedCookie)).status, 401);
  const afterLogout = await requestJson(second.url, '/api/bookings', 'POST',
    { slotId: unusedSlot.id, name: 'Alice' }, rotatedCookie);
  assert.equal(afterLogout.status, 401);
  assert.equal((await availability(first.url)).slots.find(({ id }) => id === unusedSlot.id).available, true);
});

test('expired sessions cannot access history and the account page clears their cookie', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const { url } = await fixture.start();
  const credentials = { email: 'test@example.test', name: 'Customer', password: 'another long test password' };
  const registered = await requestJson(url, '/api/account', 'POST', credentials);
  assert.equal(registered.status, 201);
  const cookie = registered.setCookie.split(';')[0];

  const database = new DatabaseSync(fixture.path);
  try {
    database.prepare('UPDATE customer_sessions SET expires_at = 0').run();
    const row = database.prepare('SELECT password_hash, password_salt FROM customers').get();
    assert.match(row.password_salt, /^[a-f0-9]{32}$/);
    assert.match(row.password_hash, /^[a-f0-9]{128}$/);
    const session = database.prepare('SELECT token_hash FROM customer_sessions').get();
    assert.notEqual(session.token_hash, cookie.split('=')[1]);
  } finally {
    database.close();
  }

  assert.equal((await requestJson(url, '/api/bookings', 'GET', undefined, cookie)).status, 401);
  const account = await requestJson(url, '/api/account', 'GET', undefined, cookie);
  assert.equal(account.status, 200);
  assert.deepEqual(account.body, { customer: null });
  assert.match(account.setCookie, /Max-Age=0$/);
  assert.equal((await fetch(`${url}/account`)).status, 200);
  assert.equal((await fetch(`${url}/account.js`)).status, 200);
});

test('cancellation is limited to the owner of an upcoming booking', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const { url } = await fixture.start();
  const { slots } = await availability(url);
  const [upcoming, elapsed, guestSlot] = slots.filter(isStableSlot);
  const owner = await registerCustomer(url, 'owner');
  const stranger = await registerCustomer(url, 'stranger');
  const first = await requestJson(url, '/api/bookings', 'POST', { slotId: upcoming.id, name: 'owner' }, owner);
  const second = await requestJson(url, '/api/bookings', 'POST', { slotId: elapsed.id, name: 'owner' }, owner);
  const guest = await reserve(url, guestSlot.id, 'owner');
  for (const booking of [first, second, guest]) assert.equal(booking.status, 201);

  const cancel = `/api/bookings/${first.body.id}/cancellation`;
  const wrongMethod = await fetch(`${url}${cancel}`, { method: 'POST', headers: { Cookie: owner } });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('Allow'), 'PUT');
  assert.equal((await requestJson(url, cancel, 'PUT')).status, 401);
  assert.equal((await requestJson(url, cancel, 'PUT', undefined, owner, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const otherCustomer = await requestJson(url, cancel, 'PUT', undefined, stranger);
  const missing = await requestJson(url, '/api/bookings/00000000-0000-0000-0000-000000000000/cancellation', 'PUT', undefined, owner);
  const guestAttempt = await requestJson(url, `/api/bookings/${guest.body.id}/cancellation`, 'PUT', undefined, owner);
  for (const result of [otherCustomer, missing, guestAttempt]) {
    assert.equal(result.status, 404);
    assert.deepEqual(result.body, missing.body);
  }
  assert.equal((await availability(url)).slots.find(({ id }) => id === upcoming.id).available, false);

  const database = new DatabaseSync(fixture.path);
  try {
    database.prepare('UPDATE slots SET starts_at = ?, ends_at = ? WHERE id = ?')
      .run('2000-01-01T00:00:00.000Z', '2000-01-01T01:00:00.000Z', elapsed.id);
  } finally {
    database.close();
  }
  const tooLate = await requestJson(url, `/api/bookings/${second.body.id}/cancellation`, 'PUT', undefined, owner);
  assert.equal(tooLate.status, 409);
  assert.equal(tooLate.body.error, 'booking_started');

  const confirmed = await requestJson(url, cancel, 'PUT', undefined, owner);
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.id, first.body.id);
  assert.ok(Number.isFinite(Date.parse(confirmed.body.cancelledAt)));
  assert.equal((await availability(url)).slots.find(({ id }) => id === upcoming.id).available, true);
  const history = await requestJson(url, '/api/bookings', 'GET', undefined, owner);
  assert.equal(history.body.bookings.find(({ id }) => id === first.body.id).status, 'cancelled');
  assert.equal(history.body.bookings.find(({ id }) => id === second.body.id).status, 'completed');
});

test('concurrent cancellations release at most one replacement booking and preserve receipt replays', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const cookie = await registerCustomer(first.url, 'owner');
  const { slots } = await availability(first.url);
  const slot = slots.find(isStableSlot);
  const booking = { slotId: slot.id, name: 'owner' };
  const headers = { 'Idempotency-Key': 'concurrent-cancellation-replay-001' };
  const original = await requestJson(first.url, '/api/bookings', 'POST', booking, cookie, headers);
  assert.equal(original.status, 201);
  const cancelPath = `/api/bookings/${original.body.id}/cancellation`;
  const cancellation = Promise.all(Array.from({ length: 12 }, (_, index) => (
    requestJson(index % 2 ? second.url : first.url, cancelPath, 'PUT', undefined, cookie)
  )));
  const submit = async () => Promise.all(Array.from({ length: 24 }, (_, index) => (
    reserve(index % 2 ? first.url : second.url, slot.id, `New customer ${index}`)
  )));
  const [cancellations, contenders] = await Promise.all([cancellation, submit()]);
  for (const response of cancellations) {
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, cancellations[0].body);
  }
  assert.ok(contenders.every(({ status }) => status === 201 || status === 409));
  const winners = contenders.filter(({ status }) => status === 201);
  assert.ok(winners.length <= 1);
  if (!winners.length) {
    const afterRelease = await submit();
    assert.ok(afterRelease.every(({ status }) => status === 201 || status === 409));
    winners.push(...afterRelease.filter(({ status }) => status === 201));
  }
  assert.equal(winners.length, 1);
  assert.notEqual(winners[0].body.id, original.body.id);
  assert.equal((await availability(first.url)).slots.find(({ id }) => id === slot.id).available, false);

  await Promise.all([first.stop(), second.stop()]);
  const restarted = await fixture.start();
  const replay = await requestJson(restarted.url, '/api/bookings', 'POST', booking, cookie, headers);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, { ...original.body, cancelledAt: cancellations[0].body.cancelledAt });
  const repeatedCancel = await requestJson(restarted.url, cancelPath, 'PUT', undefined, cookie);
  assert.deepEqual(repeatedCancel.body, cancellations[0].body);
  assert.equal((await availability(restarted.url)).slots.find(({ id }) => id === slot.id).available, false);

  const database = new DatabaseSync(fixture.path, { readOnly: true });
  try {
    const records = database.prepare('SELECT id, cancelled_at AS cancelledAt FROM bookings WHERE slot_id = ?').all(slot.id);
    assert.equal(records.length, 2);
    assert.equal(records.find(({ id }) => id === original.body.id).cancelledAt, repeatedCancel.body.cancelledAt);
    assert.deepEqual(records.filter(({ cancelledAt }) => cancelledAt === null).map(({ id }) => id), [winners[0].body.id]);
  } finally {
    database.close();
  }
});

test('operator grants and revocations govern room writes across servers', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const endpoint = '/api/operator/rooms';
  const roomDetails = { name: '  Oak Room  ', location: 'Extension', capacity: 11 };
  assert.equal((await requestJson(first.url, endpoint, 'GET')).status, 401);

  const credentials = { email: 'editrooms@example.test', name: 'Room operator', password: 'a local test password', role: 'operator' };
  const account = await requestJson(first.url, '/api/account', 'POST', credentials);
  assert.equal(account.status, 201);
  assert.equal(account.body.customer.role, 'customer');
  const cookie = account.setCookie.split(';')[0];
  assert.equal((await requestJson(second.url, endpoint, 'GET', undefined, cookie)).status, 403);
  const denied = await requestJson(second.url, endpoint, 'POST', { ...roomDetails, role: 'operator' }, cookie, { 'X-Role': 'operator' });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, 'operator_required');

  await setOperatorRole(fixture, 'grant', ' EDITROOMS@example.test ');
  const current = await requestJson(second.url, '/api/account', 'GET', undefined, cookie);
  assert.equal(current.body.customer.role, 'operator');
  const catalog = await requestJson(second.url, endpoint, 'GET', undefined, cookie);
  assert.equal(catalog.status, 200);
  assert.ok(catalog.body.rooms.some(({ id }) => id === 'lotus'));

  const badCapacity = await requestJson(second.url, endpoint, 'POST', { ...roomDetails, capacity: -1 }, cookie);
  assert.equal(badCapacity.status, 400);
  const blockedOrigin = await requestJson(second.url, endpoint, 'POST', roomDetails, cookie, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(blockedOrigin.status, 403);

  const requests = await Promise.all(Array.from({ length: 12 }, (_, index) => (
    requestJson(index % 2 ? second.url : first.url, endpoint, 'POST', {
      ...roomDetails, name: index % 2 ? '  OAK ROOM  ' : roomDetails.name,
    }, cookie)
  )));
  const successes = requests.filter(({ status }) => status === 201);
  assert.equal(successes.length, 1);
  assert.equal(requests.filter(({ status, body }) => status === 409 && body.error === 'room_exists').length, 11);
  const created = successes[0].body.room;
  assert.equal(created.name.trim().toLowerCase(), 'oak room');
  assert.equal(created.capacity, 11);

  const populated = await availability(first.url);
  const occupied = populated.slots.find((slot) => slot.roomId === 'lotus' && isStableSlot(slot));
  assert.equal((await reserve(first.url, occupied.id, 'Existing customer')).status, 201);
  const edited = { name: 'Renamed Lotus', location: 'Level 1', capacity: 14 };
  const update = await requestJson(second.url, `${endpoint}/lotus`, 'PUT', edited, cookie);
  assert.equal(update.status, 200);
  assert.deepEqual(update.body.room, { id: 'lotus', ...edited });
  assert.equal((await requestJson(second.url, `${endpoint}/missing`, 'PUT', edited, cookie)).status, 404);

  await Promise.all([first.stop(), second.stop()]);
  const restarted = await fixture.start();
  const restored = await availability(restarted.url);
  assert.deepEqual(restored.rooms.find(({ id }) => id === created.id), created);
  assert.deepEqual(restored.rooms.find(({ id }) => id === 'lotus'), { id: 'lotus', ...edited });
  assert.equal(restored.slots.find(({ id }) => id === occupied.id).available, false);

  await setOperatorRole(fixture, 'revoke', 'editrooms@example.test');
  const afterRevoke = await requestJson(restarted.url, `${endpoint}/lotus`, 'PUT', { ...edited, capacity: 100 }, cookie);
  assert.equal(afterRevoke.status, 403);
  assert.equal((await availability(restarted.url)).rooms.find(({ id }) => id === 'lotus').capacity, 14);
  assert.equal((await requestJson(restarted.url, '/api/bookings', 'GET', undefined, cookie)).status, 200);
});

test('operators can publish non-overlapping time slots and reopen withdrawn inventory', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const cookie = await registerCustomer(first.url, 'scheduler');
  const demoEndpoint = '/api/operator/rooms/lotus/slots';
  assert.equal((await requestJson(first.url, demoEndpoint, 'GET')).status, 401);
  assert.equal((await requestJson(first.url, demoEndpoint, 'GET', undefined, cookie)).status, 403);
  await setOperatorRole(fixture, 'grant', 'scheduler@example.test');
  const room = await requestJson(first.url, '/api/operator/rooms', 'POST',
    { name: 'Scheduling room', location: 'West Wing', capacity: 9 }, cookie);
  assert.equal(room.status, 201);
  const endpoint = `/api/operator/rooms/${room.body.room.id}/slots`;
  const listed = await requestJson(second.url, endpoint, 'GET', undefined, cookie);
  assert.deepEqual(listed.body, { room: room.body.room, slots: [] });

  const startsAt = scheduleStart();
  assert.equal((await requestJson(first.url, endpoint, 'POST', { startsAt: '2099-02-30T00:00:00.000Z' }, cookie)).status, 400);
  const elapsed = await requestJson(first.url, endpoint, 'POST', { startsAt: '2000-01-01T00:00:00.000Z' }, cookie);
  assert.equal(elapsed.body.error, 'slot_elapsed');
  const denied = await requestJson(first.url, endpoint, 'POST', { startsAt }, cookie, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(denied.status, 403);

  const attempts = await Promise.all(Array.from({ length: 12 }, (_, index) => (
    requestJson(index % 2 ? second.url : first.url, endpoint, 'POST', { startsAt: addMinutes(startsAt, index * 4) }, cookie)
  )));
  assert.equal(attempts.filter(({ status }) => status === 201).length, 1);
  assert.equal(attempts.filter(({ status, body }) => status === 409 && body.error === 'slot_overlap').length, 11);
  const original = attempts.find(({ status }) => status === 201).body.slot;
  assert.equal(original.endsAt, addMinutes(original.startsAt, 60));
  const adjacent = await requestJson(second.url, endpoint, 'POST', { startsAt: original.endsAt }, cookie);
  assert.equal(adjacent.status, 201);

  const crossRoom = await requestJson(first.url, demoEndpoint, 'PUT', { slotId: original.id, published: false }, cookie);
  assert.equal(crossRoom.status, 404);
  const closed = await requestJson(first.url, endpoint, 'PUT', { slotId: original.id, published: false }, cookie);
  assert.equal(closed.status, 200);
  const repeated = await requestJson(second.url, endpoint, 'PUT', { slotId: original.id, published: false }, cookie);
  assert.deepEqual(repeated.body, closed.body);
  assert.ok((await availability(second.url)).slots.every(({ id }) => id !== original.id));
  const stale = await reserve(second.url, original.id, 'Customer with old availability');
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, 'slot_withdrawn');

  const exact = await requestJson(first.url, endpoint, 'POST', { startsAt: original.startsAt }, cookie);
  assert.equal(exact.status, 409);
  const replacement = await requestJson(first.url, endpoint, 'POST', { startsAt: addMinutes(original.startsAt, -10) }, cookie);
  assert.equal(replacement.status, 201);
  const blocked = await requestJson(second.url, endpoint, 'PUT', { slotId: original.id, published: true }, cookie);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, 'slot_overlap');
  assert.equal((await requestJson(second.url, endpoint, 'PUT', { slotId: replacement.body.slot.id, published: false }, cookie)).status, 200);
  const reopened = await requestJson(first.url, endpoint, 'PUT', { slotId: original.id, published: true }, cookie);
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.slot.withdrawnAt, null);
  assert.equal((await availability(second.url)).slots.find(({ id }) => id === original.id).available, true);
});

test('booking and withdrawal races can never leave a withdrawn slot booked', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const cookie = await registerCustomer(first.url, 'inventoryoperator');
  await setOperatorRole(fixture, 'grant', 'inventoryoperator@example.test');
  const created = await requestJson(first.url, '/api/operator/rooms', 'POST',
    { name: 'Race room', location: 'East Wing', capacity: 6 }, cookie);
  assert.equal(created.status, 201);
  const roomId = created.body.room.id;
  const endpoint = `/api/operator/rooms/${roomId}/slots`;
  const start = scheduleStart();
  const fixtures = [];

  for (let index = 0; index < 12; index++) {
    const result = await requestJson(first.url, endpoint, 'POST', { startsAt: addMinutes(start, 60 * index) }, cookie);
    assert.equal(result.status, 201);
    fixtures.push(result.body.slot);
  }
  const outcomes = await Promise.all(fixtures.map(async (slot, index) => {
    const book = () => reserve(second.url, slot.id, 'Booking race customer');
    const close = () => requestJson(first.url, endpoint, 'PUT', { slotId: slot.id, published: false }, cookie);
    const [booking, closure] = index % 2
      ? await Promise.all([book(), close()])
      : await Promise.all([close(), book()]).then(([closure, booking]) => [booking, closure]);
    if (booking.status === 201) {
      assert.equal(closure.status, 409);
      assert.equal(closure.body.error, 'slot_booked');
      return { id: slot.id, booked: true };
    }
    assert.equal(booking.status, 409);
    assert.equal(booking.body.error, 'slot_withdrawn');
    assert.equal(closure.status, 200);
    return { id: slot.id, booked: false };
  }));

  await Promise.all([first.stop(), second.stop()]);
  const restarted = await fixture.start();
  const schedule = await requestJson(restarted.url, endpoint, 'GET', undefined, cookie);
  assert.equal(schedule.status, 200);
  for (const result of outcomes) {
    const slot = schedule.body.slots.find(({ id }) => id === result.id);
    assert.equal(slot.booked, result.booked);
    assert.equal(slot.withdrawnAt === null, result.booked);
  }
});

test('a late batch conflict rolls back earlier dates and reports the conflicting start', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const cookie = await registerCustomer(first.url, 'batchrollback');
  const { endpoint, interval } = await prepareBatchRoom(fixture, first.url, 'batchrollback', cookie);

  const anonymous = await requestJson(first.url, `${endpoint}/batch`, 'POST', interval);
  assert.equal(anonymous.status, 401);
  const denied = await requestJson(first.url, `${endpoint}/batch`, 'POST', interval, cookie, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(denied.status, 403);
  const invalid = await requestJson(first.url, `${endpoint}/batch`, 'POST', { ...interval, startTime: '12:99' }, cookie);
  assert.equal(invalid.status, 400);

  const conflictAt = new Date(`${interval.endDate}T09:00:00+05:30`).toISOString();
  const conflictingSlot = await requestJson(second.url, endpoint, 'POST', { startsAt: addMinutes(conflictAt, 30) }, cookie);
  assert.equal(conflictingSlot.status, 201);
  const batch = await requestJson(first.url, `${endpoint}/batch`, 'POST', interval, cookie);
  assert.equal(batch.status, 409);
  assert.equal(batch.body.error, 'slot_overlap');
  assert.equal(batch.body.startsAt, conflictAt);
  const afterFailure = await requestJson(second.url, endpoint, 'GET', undefined, cookie);
  assert.deepEqual(afterFailure.body.slots, [conflictingSlot.body.slot]);

  const withdrawn = await requestJson(second.url, endpoint, 'PUT', { slotId: conflictingSlot.body.slot.id, published: false }, cookie);
  assert.equal(withdrawn.status, 200);
  const retried = await requestJson(first.url, `${endpoint}/batch`, 'POST', interval, cookie);
  assert.equal(retried.status, 201);
  assert.equal(retried.body.created, 3);
  assert.equal(retried.body.existing, 0);
});

test('concurrent slot batches reuse exact matches and preserve booking receipts', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const cookie = await registerCustomer(first.url, 'batchoperator');
  const { endpoint, interval } = await prepareBatchRoom(fixture, first.url, 'batchoperator', cookie);
  const submit = (url, body = interval) => requestJson(url, `${endpoint}/batch`, 'POST', body, cookie);

  const results = await Promise.all(Array.from({ length: 10 }, (_, index) => submit(index % 2 ? first.url : second.url)));
  const successes = results.filter(({ status }) => status === 201);
  assert.equal(successes.length, 1);
  const original = successes[0].body;
  assert.equal(original.created, 3);
  const repeats = results.filter(({ status }) => status === 200);
  assert.equal(repeats.length, 9);
  for (const repeat of repeats) {
    assert.equal(repeat.body.created, 0);
    assert.equal(repeat.body.existing, 3);
    assert.deepEqual(repeat.body.slots, original.slots);
  }

  const confirmed = await reserve(first.url, original.slots[0].id, 'Existing customer', 'batch-existing-customer-key-00031');
  assert.equal(confirmed.status, 201);
  const retry = await submit(second.url);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body.slots[0], { ...original.slots[0], booked: true });

  const withdraw = await requestJson(first.url, endpoint, 'PUT', { slotId: original.slots[1].id, published: false }, cookie);
  assert.equal(withdraw.status, 200);
  const hiddenMatch = await submit(second.url);
  assert.equal(hiddenMatch.status, 409);
  assert.equal(hiddenMatch.body.startsAt, original.slots[1].startsAt);

  const later = { ...interval, startDate: advanceDate(interval.endDate, 2), endDate: advanceDate(interval.endDate, 4) };
  const competitors = await Promise.all([submit(first.url, later), submit(second.url, { ...later, startTime: '09:30' })]);
  assert.deepEqual(competitors.map(({ status }) => status).sort(), [201, 409]);
  const winner = competitors.find(({ status }) => status === 201);
  assert.equal(winner.body.created, 3);
  assert.equal(competitors.find(({ status }) => status === 409).body.error, 'slot_overlap');

  await Promise.all([first.stop(), second.stop()]);
  const restarted = await fixture.start();
  const recounted = await requestJson(restarted.url, endpoint, 'GET', undefined, cookie);
  assert.equal(recounted.body.slots.length, 6);
  const replay = await reserve(restarted.url, original.slots[0].id, 'Existing customer', 'batch-existing-customer-key-00031');
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, confirmed.body);
});

test('an online backup restores booking history and concurrency on an unused database', { timeout: 20_000 }, async (t) => {
  const live = await createFixture(t);
  const recovered = await createFixture(t);
  const [first, second] = await Promise.all([live.start(), live.start()]);
  const owner = 'backupoperator';
  const cookie = await registerCustomer(first.url, owner);
  await setOperatorRole(live, 'grant', `${owner}@example.test`);
  const badSignIn = await requestJson(first.url, '/api/session', 'POST',
    { email: `${owner}@example.test`, password: 'wrong password during backup' });
  assert.equal(badSignIn.status, 401);
  const { slots } = await availability(first.url);
  const [activeSlot, cancelledSlot, laterSlot, raceSlot, ...concurrentSlots] = slots.filter(isStableSlot);
  const booking = { slotId: activeSlot.id, name: owner };
  const retry = { 'Idempotency-Key': 'backup-recovery-booking-receipt-001' };
  const active = await requestJson(first.url, '/api/bookings', 'POST', booking, cookie, retry);
  const cancelled = await requestJson(second.url, '/api/bookings', 'POST', { slotId: cancelledSlot.id, name: owner }, cookie);
  assert.equal(active.status, 201);
  assert.equal(cancelled.status, 201);
  const cancellation = await requestJson(second.url, `/api/bookings/${cancelled.body.id}/cancellation`, 'PUT', undefined, cookie);
  assert.equal(cancellation.status, 200);
  assert.ok((await stat(`${live.path}-wal`)).size > 0);

  const script = fileURLToPath(new URL('../src/database-cli.js', import.meta.url));
  const dbCommand = (...args) => promisify(execFile)(process.execPath, [script, ...args], {
    env: { ...process.env, SYNCSLOT_DB: live.path },
  });
  const snapshot = join(dirname(live.path), 'backups', 'live.sqlite');
  const [backup, writes] = await Promise.all([
    dbCommand('backup', snapshot),
    Promise.all(concurrentSlots.slice(0, 12).map((slot) => reserve(second.url, slot.id, 'Concurrent guest'))),
  ]);
  assert.match(backup.stdout, /Backup verified/);
  assert.ok(writes.every(({ status }) => status === 201));
  assert.match((await dbCommand('verify', snapshot)).stdout, /passed integrity and foreign key checks/);

  const later = await requestJson(first.url, '/api/bookings', 'POST', { slotId: laterSlot.id, name: owner }, cookie);
  assert.equal(later.status, 201);
  assert.match((await dbCommand('restore', snapshot, recovered.path)).stdout, /Database restored/);
  for (const [path, expected] of [[snapshot, 1], [recovered.path, 0]]) {
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(database.prepare('SELECT COUNT(*) AS count FROM sign_in_attempts').get().count, expected);
    } finally {
      database.close();
    }
  }
  const [restored, replica] = await Promise.all([recovered.start(), recovered.start()]);
  const expired = await requestJson(restored.url, '/api/bookings', 'GET', undefined, cookie);
  assert.equal(expired.status, 401);
  const login = await requestJson(restored.url, '/api/session', 'POST', {
    email: `${owner}@example.test`, password: 'a long test password 1',
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.customer.role, 'operator');
  const freshCookie = login.setCookie.split(';')[0];
  const history = await requestJson(replica.url, '/api/bookings', 'GET', undefined, freshCookie);
  assert.deepEqual(history.body.bookings.map(({ id, status }) => ({ id, status })).sort((a, b) => a.status.localeCompare(b.status)), [
    { id: cancelled.body.id, status: 'cancelled' }, { id: active.body.id, status: 'upcoming' },
  ]);
  const replay = await requestJson(replica.url, '/api/bookings', 'POST', booking, freshCookie, retry);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, active.body);
  assert.equal((await availability(replica.url)).slots.find(({ id }) => id === laterSlot.id).available, true);

  const contenders = await Promise.all(Array.from({ length: 20 }, (_, index) => (
    reserve(index % 2 ? restored.url : replica.url, raceSlot.id, `Restored customer ${index}`)
  )));
  assert.equal(contenders.filter(({ status }) => status === 201).length, 1);
  assert.equal(contenders.filter(({ status, body }) => status === 409 && body.error === 'slot_taken').length, 19);
  assert.equal((await requestJson(first.url, '/api/bookings', 'GET', undefined, cookie)).status, 200);
});

test('operators can verify exact booking references without receiving customer details', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const customer = await registerCustomer(first.url, 'lookup-customer');
  const operator = await registerCustomer(first.url, 'lookup-operator');
  await setOperatorRole(fixture, 'grant', 'lookup-operator@example.test');
  const inventory = await availability(first.url);
  const [ownedSlot, guestSlot] = inventory.slots.filter(isStableSlot);
  const owned = await requestJson(first.url, '/api/bookings', 'POST', { slotId: ownedSlot.id, name: 'Private name' }, customer);
  const guest = await reserve(first.url, guestSlot.id, 'Private guest name');
  assert.equal(owned.status, 201);
  assert.equal(guest.status, 201);

  const endpoint = '/api/operator/bookings/lookup';
  const lookup = (reference, cookie = operator) => requestJson(second.url, endpoint, 'POST', { reference }, cookie);
  assert.equal((await lookup(owned.body.id, '')).status, 401);
  assert.equal((await lookup(owned.body.id, customer)).status, 403);
  assert.equal((await requestJson(second.url, endpoint, 'GET', undefined, operator)).status, 405);
  assert.equal((await lookup(owned.body.id.slice(0, 8))).status, 404);
  assert.equal((await lookup('/not-a-reference')).status, 400);

  const room = inventory.rooms.find(({ id }) => id === ownedSlot.roomId);
  const expected = {
    id: owned.body.id, room: room.name, location: room.location, startsAt: ownedSlot.startsAt, endsAt: ownedSlot.endsAt,
    status: 'upcoming', cancelledAt: null,
  };
  assert.deepEqual((await lookup('  ' + owned.body.id + '  ')).body, { booking: expected });
  assert.equal((await lookup(guest.body.id)).body.booking.id, guest.body.id);

  const cancellation = await requestJson(first.url, '/api/bookings/' + owned.body.id + '/cancellation', 'PUT', undefined, customer);
  assert.equal(cancellation.status, 200);
  assert.deepEqual((await lookup(owned.body.id)).body, {
    booking: { ...expected, status: 'cancelled', cancelledAt: cancellation.body.cancelledAt },
  });

  await setOperatorRole(fixture, 'revoke', 'lookup-operator@example.test');
  assert.equal((await lookup(owned.body.id)).status, 403);
});

test('booking history views page with a stable order and an account-scoped cursor', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const { url } = await fixture.start(false, { SYNCSLOT_DEMO_DATA: '0' });
  const owner = await registerCustomer(url, 'history-owner');
  const other = await registerCustomer(url, 'history-other');
  const bookingsUrl = '/api/bookings';
  const history = (query = '', cookie = owner) => requestJson(url, bookingsUrl + query, 'GET', undefined, cookie);
  const database = new DatabaseSync(fixture.path);

  try {
    const account = database.prepare('SELECT id FROM customers WHERE email = ?');
    const ownerId = account.get('history-owner@example.test').id;
    const otherId = account.get('history-other@example.test').id;
    database.exec("INSERT INTO rooms VALUES ('history-room', 'History room', 6, 'Annex')");
    const slot = database.prepare('INSERT INTO slots (id, room_id, starts_at, ends_at) VALUES (?, ?, ?, ?)');
    const booking = database.prepare(`
      INSERT INTO bookings (id, slot_id, customer_name, created_at, customer_id, cancelled_at)
      VALUES (?, ?, 'Customer', ?, ?, ?)
    `);
    const now = Date.now();
    const hour = 3_600_000;
    const tied = '2020-01-01T00:00:00.000Z';
    const timestamp = (offset) => new Date(now + offset * hour).toISOString();
    function insert(id, start, customerId = ownerId, cancelledAt = null, createdAt = tied) {
      slot.run(id, 'history-room', timestamp(start), timestamp(start + 0.5));
      booking.run(id, id, createdAt, customerId, cancelledAt);
    }

    insert('in-progress', -0.25);
    insert('past-00', -1);
    insert('cancelled-00', 1, ownerId, tied);
    insert('other-booking', 2, otherId);
    for (let index = 0; index < 21; index++) {
      insert('upcoming-' + String(index).padStart(2, '0'), index + 3);
    }
    assert.equal((await history()).body.bookings.length, 24);

    const first = await history('?view=active');
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.bookings.map(({ id }) => id),
      Array.from({ length: 20 }, (_, index) => 'upcoming-' + String(20 - index).padStart(2, '0')));
    assert.equal(first.body.nextBefore, 'upcoming-01');

    insert('newer-booking', 30, ownerId, null, '2020-01-02T00:00:00.000Z');
    const second = await history('?view=active&before=upcoming-01');
    assert.deepEqual(second.body.bookings.map(({ id, status }) => [id, status]),
      [['upcoming-00', 'upcoming'], ['in-progress', 'in_progress']]);
    assert.equal(second.body.nextBefore, null);
    for (const [view, id, status] of [['past', 'past-00', 'completed'], ['cancelled', 'cancelled-00', 'cancelled']]) {
      const result = await history('?view=' + view);
      assert.deepEqual(result.body.bookings.map((row) => [row.id, row.status]), [[id, status]]);
      assert.equal(result.body.nextBefore, null);
    }

    assert.equal((await history('?view=all&before=other-booking')).body.error, 'invalid_history_cursor');
    assert.equal((await history('?view=all&before=upcoming-01', other)).body.error, 'invalid_history_cursor');
    assert.equal((await history('?view=all&before=upcoming-01', '')).status, 401);
    assert.equal((await history('?view=invalid')).body.error, 'invalid_history_view');
    assert.equal((await history('?view=active&before=')).body.error, 'invalid_history_cursor');
  } finally {
    database.close();
  }
});

test('operator-managed deployments start empty and report liveness separately from readiness', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const configuration = { SYNCSLOT_DEMO_DATA: '0' };
  const { url, stop } = await fixture.start(false, configuration);
  assert.deepEqual(await availability(url), { timeZone: 'Asia/Colombo', rooms: [], slots: [] });
  assert.deepEqual((await requestJson(url, '/healthz', 'GET')).body, { status: 'ok' });
  assert.deepEqual((await requestJson(url, '/readyz', 'GET')).body, { status: 'ready' });
  const head = await fetch(`${url}/readyz`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await fetch(`${url}/healthz`, { method: 'POST' })).status, 405);
  const localProbe = url + '/internal/deployment-ready';
  const identity = await fetch(localProbe);
  assert.equal(identity.status, 200);
  const deployment = await identity.json();
  assert.match(deployment.databaseIdentity, /^[0-9a-f]{64}$/);
  assert.deepEqual(deployment.configuration, {
    secureCookies: false, demoData: false, mailTransport: 'disabled', mailOrigin: null,
  });
  const proxied = await fetch(localProbe, { headers: { 'X-Forwarded-Proto': 'https' } });
  assert.equal(proxied.status, 404);
  assert.deepEqual(await proxied.json(), { error: 'not_found', message: 'Page not found.' });

  const operator = await registerCustomer(url, 'deployment');
  await setOperatorRole(fixture, 'grant', 'deployment@example.test');
  assert.deepEqual((await availability(url)).rooms, []);
  const room = await requestJson(url, '/api/operator/rooms', 'POST',
    { name: 'Deployment room', location: 'Annex', capacity: 10 }, operator);
  assert.equal(room.status, 201);
  const endpoint = `/api/operator/rooms/${room.body.room.id}/slots`;
  const created = await requestJson(url, endpoint, 'POST', { startsAt: scheduleStart() }, operator);
  assert.equal(created.status, 201);
  const confirmed = await reserve(url, created.body.slot.id, 'Deployment customer');
  assert.equal(confirmed.status, 201);

  const database = new DatabaseSync(fixture.path);
  try {
    database.exec(`PRAGMA user_version = ${schemaVersion + 1}`);
    const unhealthy = await requestJson(url, '/readyz', 'GET');
    assert.equal(unhealthy.status, 503);
    assert.deepEqual(unhealthy.body, { status: 'unavailable' });
    const localUnhealthy = await fetch(localProbe);
    assert.equal(localUnhealthy.status, 503);
    assert.deepEqual(await localUnhealthy.json(), { status: 'unavailable' });
    assert.equal((await requestJson(url, '/healthz', 'GET')).status, 200);
    database.exec(`PRAGMA user_version = ${schemaVersion}`);
    assert.equal((await requestJson(url, '/readyz', 'GET')).status, 200);

    database.exec('ALTER TABLE bookings RENAME TO unavailable_bookings');
    assert.equal((await requestJson(url, '/readyz', 'GET')).status, 503);
    assert.equal((await requestJson(url, '/healthz', 'GET')).status, 200);
    database.exec('ALTER TABLE unavailable_bookings RENAME TO bookings');
    assert.equal((await requestJson(url, '/readyz', 'GET')).status, 200);

    database.exec(`
      DROP INDEX bookings_by_active_slot;
      CREATE INDEX bookings_by_active_slot ON bookings(slot_id) WHERE cancelled_at IS NULL;
    `);
    assert.deepEqual(await (await fetch(localProbe)).json(), { status: 'unavailable' });
    assert.equal((await requestJson(url, '/readyz', 'GET')).status, 503);
    assert.equal((await requestJson(url, '/healthz', 'GET')).status, 200);
    await assert.rejects(fixture.start(false, configuration), /unexpected bookings_by_active_slot index definition/);

    database.exec(`
      DROP INDEX bookings_by_active_slot;
      CREATE UNIQUE INDEX bookings_by_active_slot ON bookings(slot_id) WHERE cancelled_at IS NULL;
    `);
    assert.equal((await requestJson(url, '/readyz', 'GET')).status, 200);
  } finally {
    database.close();
  }

  await stop();
  const restarted = await fixture.start(false, configuration);
  const restored = await availability(restarted.url);
  assert.deepEqual(restored.rooms, [room.body.room]);
  assert.equal(restored.slots.length, 1);
  assert.equal(restored.slots[0].available, false);
  assert.equal((await requestJson(restarted.url, '/readyz', 'GET')).status, 200);
});

test('both workers withdraw readiness when an overlap trigger changes', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const workers = await Promise.all([fixture.start(), fixture.start()]);
  const database = new DatabaseSync(fixture.path);
  try {
    const trigger = 'slots_reject_published_overlap_update';
    const original = database.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').get(trigger).sql;
    database.exec('DROP TRIGGER ' + trigger);
    database.exec(original.replace('ends_at > NEW.starts_at', 'ends_at < NEW.starts_at'));
    for (const { url } of workers) {
      for (const path of ['/readyz', '/internal/deployment-ready']) {
        const probe = await requestJson(url, path, 'GET');
        assert.equal(probe.status, 503);
        assert.deepEqual(probe.body, { status: 'unavailable' });
      }
      assert.equal((await requestJson(url, '/healthz', 'GET')).status, 200);
    }
    database.exec('DROP TRIGGER ' + trigger + '; ' + original);
    for (const { url } of workers) assert.equal((await requestJson(url, '/readyz', 'GET')).status, 200);
  } finally {
    database.close();
  }
});

test('inventory writes recheck changed schema before accepting traffic on either worker', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const cookie = await registerCustomer(first.url, 'guard');
  const { endpoint, interval } = await prepareBatchRoom(fixture, first.url, 'guard', cookie);
  const startsAt = scheduleStart();
  const publish = () => requestJson(first.url, endpoint, 'POST', { startsAt: addMinutes(startsAt, 30) }, cookie);
  const created = await requestJson(first.url, endpoint, 'POST', { startsAt }, cookie);
  assert.equal(created.status, 201);
  const slotId = created.body.slot.id;
  const key = randomUUID();
  const book = (url) => reserve(url, slotId, 'Test guest', key);
  const database = new DatabaseSync(fixture.path);
  try {
    const trigger = 'slots_reject_published_overlap_insert';
    const original = database.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').get(trigger).sql;
    database.exec('DROP TRIGGER ' + trigger);
    const attempts = await Promise.all([
      publish(), book(first.url), book(second.url),
      requestJson(first.url, endpoint, 'GET', undefined, cookie),
      requestJson(second.url, endpoint + '/batch', 'POST', interval, cookie),
      requestJson(second.url, endpoint, 'PUT', { slotId, published: false }, cookie),
      requestJson(first.url, '/api/availability', 'GET'),
      requestJson(second.url, '/api/bookings/submit', 'POST', { slotId, name: 'Test guest', bookingOwner: null }),
    ]);
    for (const attempt of attempts) {
      assert.equal(attempt.status, 503);
      assert.equal(attempt.body.error, 'inventory_unavailable');
    }
    const roomId = database.prepare('SELECT room_id FROM slots WHERE id = ?').get(slotId).room_id;
    const slots = database.prepare('SELECT id, withdrawn_at FROM slots WHERE room_id = ?').all(roomId);
    assert.deepEqual(slots.map((slot) => ({ ...slot })), [{ id: slotId, withdrawn_at: null }]);
    assert.equal(database.prepare('SELECT count(*) AS n FROM bookings').get().n, 0);

    database.prepare('INSERT INTO slots (id, room_id, starts_at, ends_at) VALUES (?, ?, ?, ?)')
      .run('overlap', roomId, addMinutes(startsAt, 30), addMinutes(startsAt, 90));
    database.exec(original);
    assert.equal((await book(first.url)).status, 503);
    assert.equal((await requestJson(second.url, '/readyz', 'GET')).status, 503);

    database.exec("DELETE FROM slots WHERE id = 'overlap'");
    assert.equal((await publish()).body.error, 'slot_overlap');
    const results = await Promise.all([book(first.url), book(second.url)]);
    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 201]);
    assert.equal(results[0].body.id, results[1].body.id);
    assert.equal(database.prepare('SELECT count(*) AS n FROM bookings').get().n, 1);
  } finally {
    database.close();
  }
});

test('SIGTERM drains an accepted booking before the service exits', {
  timeout: 15_000,
  skip: process.platform === 'win32' ? 'POSIX process signals' : false,
}, async (t) => {
  const fixture = await createFixture(t);
  const running = await fixture.start();
  const slot = (await availability(running.url)).slots.find(isStableSlot);
  const payload = JSON.stringify({ slotId: slot.id, name: 'Customer during shutdown' });
  const bookingRequest = request(`${running.url}/api/bookings`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      Expect: '100-continue',
    },
    agent: false,
  });

  try {
    const continued = once(bookingRequest, 'continue');
    const responseReady = once(bookingRequest, 'response');
    responseReady.catch(() => {});
    bookingRequest.flushHeaders();
    await continued;
    const stopping = once(running.output, 'line');
    assert.equal(running.child.kill('SIGTERM'), true);
    assert.deepEqual(await stopping, ['SyncSlot is shutting down.']);
    await assert.rejects(fetch(`${running.url}/healthz`));
    bookingRequest.end(payload);
    const [response] = await responseReady;
    assert.equal(response.statusCode, 201);
    for await (const _chunk of response) {
      // Drain the response so the server closes its connection.
    }
    assert.deepEqual(await running.exited, [0, null]);

    const restarted = await fixture.start();
    assert.equal((await availability(restarted.url)).slots.find(({ id }) => id === slot.id).available, false);
  } finally {
    bookingRequest.destroy();
  }
});

test('the same sign-in limit applies across processes, variants of an address and restart', { timeout: 20_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const signedIn = await registerCustomer(first.url, 'signinlimit');
  await registerCustomer(second.url, 'unrestricted');
  const email = 'signinlimit@example.test';
  const password = 'a long test password 1';
  const incorrect = 'incorrect passphrase';
  const signIn = (url, address, attempt = incorrect) => (
    requestJson(url, '/api/session', 'POST', { email: address, password: attempt })
  );

  for (let index = 0; index < 4; index++) {
    const result = await signIn(index % 2 ? second.url : first.url, index % 2 ? ' SIGNINLIMIT@example.test ' : email);
    assert.equal(result.status, 401);
  }
  const concurrent = await Promise.all([signIn(first.url, email), signIn(second.url, email)]);
  assert.deepEqual(concurrent.map(({ status }) => status).sort(), [401, 429]);
  const limited = concurrent.find(({ status }) => status === 429);
  assert.equal(limited.body.error, 'sign_in_throttled');
  assert.ok(Number(limited.retryAfter) > 0 && Number(limited.retryAfter) <= 300);
  assert.equal(limited.setCookie, null);
  assert.equal((await signIn(second.url, email, password)).status, 429);
  assert.equal((await signIn(second.url, 'unrestricted@example.test', password)).status, 200);
  assert.equal((await requestJson(second.url, '/api/account', 'GET', undefined, signedIn)).body.customer.email, email);

  await Promise.all([first.stop(), second.stop()]);
  const restarted = await fixture.start();
  assert.equal((await signIn(restarted.url, email, password)).status, 429);

  const database = new DatabaseSync(fixture.path);
  try {
    const key = createHash('sha256').update(email).digest('hex');
    const window = database.prepare('SELECT identifier_hash, attempts, ends_at FROM sign_in_attempts').get();
    assert.equal(window.identifier_hash, key);
    assert.equal(window.attempts, 5);
    assert.ok(window.ends_at > Date.now());
    database.prepare('UPDATE sign_in_attempts SET ends_at = 0 WHERE identifier_hash = ?').run(key);
    const wrong = await signIn(restarted.url, email);
    assert.equal(wrong.status, 401);
    assert.equal(database.prepare('SELECT attempts FROM sign_in_attempts WHERE identifier_hash = ?').get(key).attempts, 1);
    assert.equal((await signIn(restarted.url, email, password)).status, 200);
    assert.equal(database.prepare('SELECT 1 FROM sign_in_attempts WHERE identifier_hash = ?').get(key), undefined);
  } finally {
    database.close();
  }
});

test('sign-in limits apply to unregistered identifiers without disclosing account existence', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const { url } = await fixture.start();
  const address = 'unregistered-signin@example.test';
  const attempt = () => requestJson(url, '/api/session', 'POST', { email: address, password: 'a long test password 1' });
  for (let index = 0; index < 5; index++) {
    const denied = await attempt();
    assert.equal(denied.status, 401);
    assert.equal(denied.body.error, 'invalid_credentials');
  }
  const limited = await attempt();
  assert.equal(limited.status, 429);
  assert.deepEqual(limited.body, { error: 'sign_in_throttled', message: 'Too many sign-in attempts. Try again later.' });
});

test('email verification protects new accounts and consumes a valid link only once across processes', { timeout: 20_000 }, async (t) => {
  const fixture = await createFixture(t);
  const legacy = await fixture.start();
  const legacyCookie = await registerCustomer(legacy.url, 'previouscustomer');
  await legacy.stop();

  const directory = join(dirname(fixture.path), 'mail-outbox');
  const configuration = {
    SYNCSLOT_MAIL_OUTBOX: directory,
    SYNCSLOT_PUBLIC_URL: 'https://bookings.example.test',
  };
  const [first, second] = await Promise.all([fixture.start(false, configuration), fixture.start(false, configuration)]);
  const endpoint = '/api/account/email-verification';
  const email = 'verifyowner@example.test';
  const cookie = await registerCustomer(first.url, 'verifyowner');
  const another = await registerCustomer(first.url, 'otherenrollment');
  const profile = await requestJson(second.url, '/api/account', 'GET', undefined, cookie);
  const customer = profile.body.customer;
  assert.equal(customer.emailVerificationRequired, true);
  assert.equal(customer.emailVerificationAvailable, true);
  assert.equal(customer.emailVerifiedAt, null);
  const legacyHistory = await requestJson(first.url, '/api/bookings', 'GET', undefined, legacyCookie);
  assert.equal(legacyHistory.status, 200);

  const slot = (await availability(first.url)).slots.find(isStableSlot);
  const booking = { slotId: slot.id, name: 'New customer' };
  const unverified = await requestJson(second.url, '/api/bookings', 'POST', booking, cookie);
  assert.equal(unverified.status, 403);
  assert.equal(unverified.body.error, 'email_verification_required');
  assert.equal((await requestJson(second.url, '/api/bookings', 'GET', undefined, cookie)).status, 403);
  await setOperatorRole(fixture, 'grant', email);
  assert.equal((await requestJson(first.url, '/api/operator/rooms', 'GET', undefined, cookie)).status, 403);

  assert.equal((await requestJson(first.url, endpoint, 'POST', {})).status, 401);
  const sends = await Promise.all([
    requestJson(first.url, endpoint, 'POST', {}, cookie),
    requestJson(second.url, endpoint, 'POST', {}, cookie),
  ]);
  assert.deepEqual(sends.map(({ status }) => status).sort(), [202, 429]);
  assert.deepEqual(sends.find(({ status }) => status === 202).body, { status: 'prepared' });

  const files = await readdir(directory);
  assert.equal(files.length, 1);
  const messagePath = join(directory, files[0]);
  if (process.platform !== 'win32') assert.equal((await stat(messagePath)).mode & 0o777, 0o600);
  const message = JSON.parse(await readFile(messagePath, 'utf8'));
  const link = new URL(message.link);
  const oldToken = new URLSearchParams(link.hash.slice(1)).get('verify');
  assert.equal(message.to, email);
  assert.equal(link.origin, configuration.SYNCSLOT_PUBLIC_URL);
  assert.equal(link.pathname, '/account');
  assert.match(oldToken, /^[0-9a-f]{64}$/);
  const database = new DatabaseSync(fixture.path);
  try {
    const stored = database.prepare('SELECT token_hash FROM email_verification_tokens WHERE customer_id = ?').get(customer.id);
    assert.equal(stored.token_hash, createHash('sha256').update(oldToken).digest('hex'));
    database.prepare('UPDATE email_verification_tokens SET expires_at = 0, issued_at = 0 WHERE customer_id = ?').run(customer.id);
  } finally {
    database.close();
  }
  assert.equal((await requestJson(second.url, endpoint, 'PUT', { token: oldToken }, cookie)).status, 400);
  assert.equal((await requestJson(first.url, endpoint, 'POST', {}, cookie)).status, 202);
  const latest = (await readdir(directory)).find((file) => file !== files[0]);
  const fresh = JSON.parse(await readFile(join(directory, latest), 'utf8'));
  const token = new URLSearchParams(new URL(fresh.link).hash.slice(1)).get('verify');

  assert.equal((await requestJson(first.url, endpoint, 'PUT', { token })).status, 401);
  assert.equal((await requestJson(first.url, endpoint, 'PUT', { token }, another)).status, 400);
  assert.equal((await requestJson(first.url, endpoint, 'PUT', { token: oldToken }, cookie)).status, 400);
  const confirmations = await Promise.all([
    requestJson(first.url, endpoint, 'PUT', { token }, cookie),
    requestJson(second.url, endpoint, 'PUT', { token }, cookie),
  ]);
  assert.deepEqual(confirmations.map(({ status }) => status).sort(), [200, 400]);
  const verified = confirmations.find(({ status }) => status === 200).body.customer;
  assert.ok(verified.emailVerifiedAt > 0);
  assert.equal((await requestJson(second.url, '/api/operator/rooms', 'GET', undefined, cookie)).status, 200);
  const created = await requestJson(second.url, '/api/bookings', 'POST', booking, cookie);
  assert.equal(created.status, 201);

  await Promise.all([first.stop(), second.stop()]);
  const restarted = await fixture.start(false, configuration);
  const refreshed = await requestJson(restarted.url, '/api/account', 'GET', undefined, cookie);
  assert.equal(refreshed.body.customer.emailVerifiedAt, verified.emailVerifiedAt);
  assert.equal((await requestJson(restarted.url, endpoint, 'PUT', { token }, cookie)).status, 400);
  const owned = await requestJson(restarted.url, '/api/bookings', 'GET', undefined, cookie);
  assert.equal(owned.body.bookings[0].id, created.body.id);
});

test('password recovery accepts requests uniformly and changes credentials only once across processes', { timeout: 20_000 }, async (t) => {
  const fixture = await createFixture(t);
  const endpoint = '/api/account/password-reset';
  const disabled = await fixture.start();
  const legacy = 'legacyreset@example.test';
  const legacyCookie = await registerCustomer(disabled.url, 'legacyreset');
  assert.equal((await requestJson(disabled.url, '/api/account', 'GET')).body.passwordResetAvailable, undefined);
  assert.equal((await requestJson(disabled.url, endpoint, 'POST', { email: legacy })).status, 503);
  await disabled.stop();

  const directory = join(dirname(fixture.path), 'mail-outbox');
  const publicUrl = 'https://rooms.example.test';
  const configuration = { SYNCSLOT_MAIL_OUTBOX: directory, SYNCSLOT_PUBLIC_URL: publicUrl };
  const [first, second] = await Promise.all([fixture.start(false, configuration), fixture.start(false, configuration)]);
  const email = 'resetowner@example.test';
  const password = 'a long test password 1';
  const owner = await registerCustomer(first.url, 'resetowner');
  const pending = await registerCustomer(first.url, 'pendingreset');
  assert.equal((await requestJson(first.url, '/api/account', 'GET')).body.passwordResetAvailable, true);

  const messages = new Set();
  async function nextMessage() {
    const unread = (await readdir(directory)).filter((file) => !messages.has(file));
    assert.equal(unread.length, 1);
    messages.add(unread[0]);
    const messagePath = join(directory, unread[0]);
    if (process.platform !== 'win32') assert.equal((await stat(messagePath)).mode & 0o777, 0o600);
    const message = JSON.parse(await readFile(messagePath, 'utf8'));
    assert.equal(message.to, email);
    assert.equal(new URL(message.link).origin, publicUrl);
    return message;
  }
  async function nextResetToken() {
    const message = await nextMessage();
    const link = new URL(message.link);
    assert.equal(link.pathname, '/reset');
    assert.equal(link.search, '');
    assert.equal(message.subject, 'Reset your SyncSlot password');
    assert.ok(Date.parse(message.expiresAt) > Date.now());
    const token = new URLSearchParams(link.hash.slice(1)).get('reset');
    assert.match(token, /^[0-9a-f]{64}$/);
    return token;
  }
  const verification = '/api/account/email-verification';
  assert.equal((await requestJson(first.url, verification, 'POST', {}, owner)).status, 202);
  const verificationLink = new URL((await nextMessage()).link);
  const verificationToken = new URLSearchParams(verificationLink.hash.slice(1)).get('verify');
  const verified = await requestJson(second.url, verification, 'PUT', { token: verificationToken }, owner);
  assert.equal(verified.status, 200);
  const id = verified.body.customer.id;
  const login = (url, secret = password) => requestJson(url, '/api/session', 'POST', { email, password: secret });
  const ownerLogin = await login(second.url);
  assert.equal(ownerLogin.status, 200);
  const otherSession = ownerLogin.setCookie.split(';')[0];

  const slot = (await availability(first.url)).slots.find(isStableSlot);
  const booked = await requestJson(first.url, '/api/bookings', 'POST', { slotId: slot.id, name: 'Reset owner' }, owner);
  assert.equal(booked.status, 201);

  const requestLink = (url, address = email) => requestJson(url, endpoint, 'POST', { email: address });
  const newPassword = 'a new test password one';
  const accepted = { status: 202, body: { status: 'accepted' }, setCookie: null, retryAfter: null };
  assert.equal((await requestJson(first.url, endpoint, 'GET')).status, 405);
  assert.equal((await requestLink(first.url, 'malformed')).status, 400);
  assert.equal((await requestJson(first.url, endpoint, 'POST', { email }, undefined, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);

  const replies = await Promise.all([
    requestLink(first.url),
    requestLink(second.url, ' RESETOWNER@EXAMPLE.TEST '),
    requestLink(first.url, 'missingreset@example.test'),
    requestLink(second.url, 'pendingreset@example.test'),
    requestLink(first.url, legacy),
  ]);
  for (const result of replies) assert.deepEqual(result, accepted);
  const superseded = await nextResetToken();
  const emailDigest = createHash('sha256').update(email).digest('hex');
  const replaceCooldown = () => {
    const database = new DatabaseSync(fixture.path);
    try {
      database.prepare('UPDATE password_reset_requests SET ends_at = 0 WHERE identifier_hash = ?').run(emailDigest);
    } finally {
      database.close();
    }
  };
  const useLink = (url, token, secret = newPassword, cookie) =>
    requestJson(url, endpoint, 'PUT', { token, password: secret }, cookie);
  replaceCooldown();
  assert.deepEqual(await requestLink(second.url), accepted);
  const expired = await nextResetToken();
  assert.notEqual(expired, superseded);
  const old = await useLink(first.url, superseded);
  assert.equal(old.status, 400);
  assert.equal(old.body.error, 'invalid_reset_link');

  const database = new DatabaseSync(fixture.path);
  try {
    const stored = database.prepare('SELECT token_hash FROM password_reset_tokens WHERE customer_id = ?').get(id);
    assert.equal(stored.token_hash, createHash('sha256').update(expired).digest('hex'));
    database.prepare('UPDATE password_reset_tokens SET expires_at = 0 WHERE customer_id = ?').run(id);
    database.prepare('INSERT INTO sign_in_attempts VALUES (?, 5, ?)').run(emailDigest, Date.now() + 60_000);
  } finally {
    database.close();
  }
  assert.deepEqual(await useLink(second.url, expired), old);
  assert.equal((await login(first.url)).status, 429);

  replaceCooldown();
  assert.deepEqual(await requestLink(first.url), accepted);
  const token = await nextResetToken();
  assert.equal((await useLink(first.url, token, 'too short')).body.error, 'invalid_new_password');
  assert.equal((await useLink(second.url, token, '🧪'.repeat(65))).body.error, 'invalid_new_password');

  const proposed = [newPassword, 'another new test password'];
  const results = await Promise.all([
    useLink(first.url, token, proposed[0]),
    useLink(second.url, token, proposed[1], legacyCookie),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 400]);
  const winner = results.findIndex(({ status }) => status === 200);
  assert.deepEqual(results[winner], {
    status: 200, body: { status: 'password_changed' }, setCookie: null, retryAfter: null,
  });
  assert.deepEqual(results[1 - winner], old);
  assert.deepEqual(await useLink(first.url, token), old);
  assert.equal((await requestJson(first.url, '/api/bookings', 'GET', undefined, owner)).status, 401);
  assert.equal((await requestJson(second.url, '/api/bookings', 'GET', undefined, otherSession)).status, 401);
  assert.equal((await requestJson(first.url, '/api/account', 'GET', undefined, pending)).body.customer.email, 'pendingreset@example.test');
  assert.equal((await requestJson(second.url, '/api/bookings', 'GET', undefined, legacyCookie)).status, 200);

  await Promise.all([first.stop(), second.stop()]);
  const restarted = await fixture.start(false, configuration);
  assert.equal((await login(restarted.url)).status, 401);
  assert.equal((await login(restarted.url, proposed[1 - winner])).status, 401);
  const signedIn = await login(restarted.url, proposed[winner]);
  assert.equal(signedIn.status, 200);
  assert.equal(signedIn.body.customer.id, id);
  const current = signedIn.setCookie.split(';')[0];
  const history = await requestJson(restarted.url, '/api/bookings', 'GET', undefined, current);
  assert.equal(history.body.bookings[0].id, booked.body.id);
});

async function prepareBatchRoom(fixture, url, name, cookie) {
  await setOperatorRole(fixture, 'grant', `${name}@example.test`);
  const room = await requestJson(url, '/api/operator/rooms', 'POST', { name, location: 'Annex', capacity: 8 }, cookie);
  assert.equal(room.status, 201);
  const startDate = advanceDate(scheduleStart().slice(0, 10), 2);
  const interval = { startDate, endDate: advanceDate(startDate, 2), startTime: '09:00' };
  return { interval, endpoint: `/api/operator/rooms/${room.body.room.id}/slots` };
}

function advanceDate(date, days) {
  return addMinutes(`${date}T00:00:00.000Z`, days * 1440).slice(0, 10);
}

function scheduleStart() {
  return new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 2 * 86_400_000).toISOString();
}

function addMinutes(date, minutes) {
  return new Date(Date.parse(date) + minutes * 60_000).toISOString();
}

async function setOperatorRole(fixture, action, email) {
  const cli = fileURLToPath(new URL('../src/operator-cli.js', import.meta.url));
  await promisify(execFile)(process.execPath, [cli, action, email], {
    env: { ...process.env, SYNCSLOT_DB: fixture.path },
  });
}

async function registerCustomer(url, name) {
  const account = await requestJson(url, '/api/account', 'POST',
    { email: `${name}@example.test`, name, password: 'a long test password 1' });
  assert.equal(account.status, 201);
  return account.setCookie.split(';')[0];
}

async function requestJson(url, path, method, data, cookie, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (cookie) headers.Cookie = cookie;
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${url}${path}`, { method, headers, body: JSON.stringify(data) });
  const body = response.status === 204 ? null : await response.json();
  return {
    status: response.status, body,
    setCookie: response.headers.get('Set-Cookie'), retryAfter: response.headers.get('Retry-After'),
  };
}

async function createFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-'));
  const path = join(directory, 'bookings.sqlite');
  const cleanup = [];
  t.after(async () => {
    try {
      await Promise.all(cleanup.map((stop) => stop()));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  return { path, start: (secure = false, overrides = {}) => startServer(path, cleanup, secure, overrides) };
}

async function startServer(path, cleanup, secure, overrides) {
  const serverPath = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      SYNCSLOT_DB: path,
      SYNCSLOT_SECURE_COOKIES: secure ? '1' : '0',
      SYNCSLOT_DEMO_DATA: '1',
      SYNCSLOT_MAIL_OUTBOX: undefined,
      SYNCSLOT_PUBLIC_URL: undefined,
      SYNCSLOT_RESEND_API_KEY: undefined,
      SYNCSLOT_MAIL_FROM: undefined,
      ...overrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
  cleanup.push(stop);

  const [line] = await Promise.race([
    once(output, 'line'),
    exited.then(([code]) => { throw new Error(`SyncSlot exited (${code}): ${stderr}`); }),
  ]);
  const url = line.match(/^SyncSlot listening at (http:\/\/127\.0\.0\.1:\d+)$/)?.[1];
  assert.ok(url, 'SyncSlot announced its listening port');
  return { url, stop, child, output, exited };
}

async function availability(url) {
  const response = await fetch(`${url}/api/availability`);
  assert.equal(response.status, 200);
  return response.json();
}

function isStableSlot(slot) {
  return slot.available && Date.parse(slot.startsAt) > Date.now() + 60_000;
}

async function reserve(url, slotId, name, key) {
  const response = await post(url, JSON.stringify({ slotId, name }), 'application/json', key);
  return { status: response.status, replayed: response.headers.get('Idempotency-Replayed'), body: await response.json() };
}

function post(url, body, contentType = 'application/json', key) {
  const headers = { 'Content-Type': contentType };
  if (key !== undefined) headers['Idempotency-Key'] = key;
  return fetch(`${url}/api/bookings`, { method: 'POST', headers, body });
}
