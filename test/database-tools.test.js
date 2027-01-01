import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { verifyDatabase } from '../src/database-check.js';
import { backupDatabase, restoreDatabase } from '../src/database-copy.js';
import { schemaVersion } from '../src/migrations.js';
import { openStore } from '../src/store.js';

test('concurrent backups preserve a single verified file and refuse old names and sidecars', async (t) => {
  const directory = await temporaryDirectory(t);
  const source = join(directory, 'source.sqlite');
  const store = await openStore(source);
  store.close();
  const target = join(directory, 'backups', 'copy.sqlite');

  const attempts = await Promise.allSettled([backupDatabase(source, target), backupDatabase(source, target)]);
  assert.equal(attempts.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(attempts.filter(({ status }) => status === 'rejected').length, 1);
  assert.deepEqual(verifyDatabase(target), { version: schemaVersion });
  if (process.platform !== 'win32') assert.equal((await stat(target)).mode & 0o777, 0o600);

  const initial = await readFile(target);
  await assert.rejects(restoreDatabase(source, target), /Destination already has a file/);
  await assert.rejects(backupDatabase(source, source), /Destination already has a file/);
  assert.deepEqual(await readFile(target), initial);

  const unsafe = join(directory, 'backups', 'unused.sqlite');
  await writeFile(`${unsafe}-wal`, 'Existing sidecar');
  await assert.rejects(restoreDatabase(target, unsafe), /Destination already has a file/);
  assert.deepEqual((await readdir(join(directory, 'backups'))).sort(), ['copy.sqlite', 'unused.sqlite-wal']);
});

test('invalid, unrelated and unsupported database files never publish a recovery target', async (t) => {
  const directory = await temporaryDirectory(t);
  const target = join(directory, 'restored.sqlite');
  const corrupt = join(directory, 'corrupt.sqlite');
  await writeFile(corrupt, 'This file is not a database');
  assert.throws(() => verifyDatabase(corrupt), /not a database/);
  await assert.rejects(restoreDatabase(corrupt, target));

  const unrelated = join(directory, 'unrelated.sqlite');
  modifyDatabase(unrelated, 'CREATE TABLE notes (id INTEGER PRIMARY KEY)');
  assert.throws(() => verifyDatabase(unrelated), /expected SyncSlot rooms schema/);
  await assert.rejects(restoreDatabase(unrelated, target), /expected SyncSlot rooms schema/);

  const future = join(directory, 'future.sqlite');
  const store = await openStore(future);
  store.close();
  modifyDatabase(future, `PRAGMA user_version = ${schemaVersion + 1}`);
  assert.throws(() => verifyDatabase(future), /Unsupported SyncSlot database version/);
  await assert.rejects(restoreDatabase(future, target), /Unsupported SyncSlot database version/);
  const remaining = await readdir(directory);
  assert.ok(remaining.every((name) => /^(corrupt|future|unrelated)\.sqlite(?:-wal|-shm)?$/.test(name)));
});

test('verification detects broken relationships and missing booking constraints', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'invalid-relationships.sqlite');
  const store = await openStore(path);
  store.close();

  modifyDatabase(path, `
    PRAGMA foreign_keys = OFF;
    INSERT INTO bookings (id, slot_id, customer_name, created_at)
      VALUES ('fixture', 'missing-slot', 'Fixture', '2026-01-01T00:00:00.000Z');
  `);
  assert.throws(() => verifyDatabase(path), /foreign key check failed/);
  modifyDatabase(path, 'DELETE FROM bookings; DROP INDEX bookings_by_active_slot');
  assert.throws(() => verifyDatabase(path), /missing the bookings_by_active_slot index/);
});

test('verification, backup and restore reject booking indexes with altered definitions', async (t) => {
  const directory = await temporaryDirectory(t);
  const cases = [
    ['bookings_by_active_slot', 'CREATE INDEX', 'slot_id', 'cancelled_at IS NULL'],
    ['bookings_by_active_slot', 'CREATE UNIQUE INDEX', 'slot_id', 'cancelled_at IS NOT NULL'],
    ['bookings_by_idempotency_key', 'CREATE UNIQUE INDEX', 'idempotency_key', 'idempotency_key IS NOT NULL AND cancelled_at IS NULL'],
  ];
  for (const [number, [name, create, column, predicate]] of cases.entries()) {
    const path = join(directory, 'altered-' + number + '.sqlite');
    const store = await openStore(path, { demoData: false });
    store.close();
    modifyDatabase(path, `DROP INDEX ${name}; ${create} ${name} ON bookings(${column}) WHERE ${predicate}`);
    const error = new RegExp('unexpected ' + name + ' index definition');
    assert.throws(() => verifyDatabase(path), error);
    await assert.rejects(backupDatabase(path, join(directory, 'backup-' + number + '.sqlite')), error);
    await assert.rejects(restoreDatabase(path, join(directory, 'recovered-' + number + '.sqlite')), error);
  }
  assert.ok((await readdir(directory)).every((name) => /^altered-[0-9]\.sqlite(?:-wal|-shm)?$/.test(name)));
});

test('missing or weakened publication triggers stop startup, backup and recovery', async (t) => {
  const directory = await temporaryDirectory(t);
  for (const operation of ['insert', 'update']) {
    const path = join(directory, operation + '.sqlite');
    const trigger = 'slots_reject_published_overlap_' + operation;
    const store = await openStore(path, { demoData: false });
    store.close();
    modifyDatabase(path, 'DROP TRIGGER ' + trigger);
    const missing = new RegExp('missing the ' + trigger + ' trigger');
    assert.throws(() => verifyDatabase(path), missing);
    await assert.rejects(openStore(path), missing);

    modifyDatabase(path, 'CREATE TRIGGER ' + trigger + ' BEFORE ' + operation + ' ON slots BEGIN SELECT 1; END');
    const changed = new RegExp('unexpected ' + trigger + ' trigger definition');
    assert.throws(() => verifyDatabase(path), changed);
    await assert.rejects(openStore(path), changed);
    await assert.rejects(backupDatabase(path, join(directory, 'backup.sqlite')), changed);
    await assert.rejects(restoreDatabase(path, join(directory, 'restored.sqlite')), changed);
  }
  assert.ok((await readdir(directory)).every((name) => /^(insert|update)\.sqlite(?:-wal|-shm)?$/.test(name)));
});

test('recovery checks actual room intervals even with valid triggers and SQLite integrity', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'schedule.sqlite');
  const store = await openStore(path, { demoData: false });
  store.close();
  modifyDatabase(path, `
    INSERT INTO rooms VALUES ('a', 'Room A', 5, 'East'), ('b', 'Room B', 5, 'West');
    INSERT INTO slots VALUES
      ('first', 'a', '2099-01-01T09:00:00.000Z', '2099-01-01T10:00:00.000Z', NULL),
      ('next', 'a', '2099-01-01T10:00:00.000Z', '2099-01-01T11:00:00.000Z', NULL),
      ('parallel', 'b', '2099-01-01T09:00:00.000Z', '2099-01-01T10:00:00.000Z', NULL),
      ('old', 'a', '2099-01-01T09:30:00.000Z', '2099-01-01T10:30:00.000Z', '2026-01-02');
    INSERT INTO bookings (id, slot_id, customer_name, created_at, cancelled_at)
      VALUES ('receipt', 'old', 'Fixture', '2026-01-01', '2026-01-02');
  `);
  assert.deepEqual(verifyDatabase(path), { version: schemaVersion });
  await restoreDatabase(path, join(directory, 'valid.sqlite'));

  async function rejectCopy(error) {
    assert.throws(() => verifyDatabase(path), error);
    await assert.rejects(openStore(path, { demoData: false }), error);
    await assert.rejects(backupDatabase(path, join(directory, 'backup.sqlite')), error);
    await assert.rejects(restoreDatabase(path, join(directory, 'bad.sqlite')), error);
    assert.ok((await readdir(directory)).every((name) => /^(schedule|valid)\.sqlite(?:-wal|-shm)?$/.test(name)));
  }

  modifyDatabase(path, "UPDATE bookings SET cancelled_at = NULL WHERE id = 'receipt'");
  await rejectCopy(/active booking on a withdrawn slot/);
  modifyDatabase(path, `
    UPDATE bookings SET cancelled_at = '2026-01-02' WHERE id = 'receipt';
    UPDATE slots SET starts_at = '2099-01-01T09:30:00.000+05:30' WHERE id = 'old';
  `);
  await rejectCopy(/invalid slot interval/);

  const database = new DatabaseSync(path);
  try {
    const trigger = 'slots_reject_published_overlap_update';
    const original = database.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').get(trigger).sql;
    database.exec('DROP TRIGGER ' + trigger);
    database.exec("UPDATE slots SET starts_at = '2099-01-01T09:30:00.000Z', withdrawn_at = NULL WHERE id = 'old'");
    database.exec(original);
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    database.close();
  }
  await rejectCopy(/overlapping published slots/);
});

test('upgrading overlapping legacy inventory rolls back the migration', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'legacy.sqlite');
  modifyDatabase(path, await readFile(new URL('./fixtures/initial-schema.sql', import.meta.url), 'utf8'));
  modifyDatabase(path, `
    INSERT INTO rooms VALUES ('room', 'Room', 4, 'West');
    INSERT INTO slots VALUES
      ('one', 'room', '2099-01-01T09:00:00.000Z', '2099-01-01T10:00:00.000Z'),
      ('two', 'room', '2099-01-01T09:59:59.999Z', '2099-01-01T11:00:00.000Z');
  `);
  assert.throws(() => verifyDatabase(path), /overlapping published slots/);
  await assert.rejects(openStore(path), /overlapping published slots/);
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(database.prepare('PRAGMA user_version').get().user_version, 0);
    assert.equal(database.prepare('SELECT count(*) AS n FROM slots').get().n, 2);
    assert.equal(database.prepare("SELECT 1 FROM pragma_table_info('slots') WHERE name = 'withdrawn_at'").get(), undefined);
  } finally {
    database.close();
  }
});

test('legacy verification requires slot uniqueness before cancellation was supported', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'legacy.sqlite');
  const sql = await readFile(new URL('./fixtures/initial-schema.sql', import.meta.url), 'utf8');
  modifyDatabase(path, sql.replace('NOT NULL UNIQUE REFERENCES slots', 'NOT NULL REFERENCES slots'));
  modifyDatabase(path, 'CREATE UNIQUE INDEX wrong_key ON bookings(slot_id, customer_name)');
  assert.throws(() => verifyDatabase(path), /missing the legacy booking slot uniqueness constraint/);
});

test('verified recovery copies from the original schema can migrate on startup', async (t) => {
  const directory = await temporaryDirectory(t);
  const original = join(directory, 'original.sqlite');
  const recovered = join(directory, 'recovered.sqlite');
  const sql = await readFile(new URL('./fixtures/initial-schema.sql', import.meta.url), 'utf8');
  modifyDatabase(original, sql);
  assert.deepEqual(verifyDatabase(original), { version: 0 });
  assert.deepEqual(await restoreDatabase(original, recovered), { version: 0 });
  const store = await openStore(recovered);
  store.close();
  assert.deepEqual(verifyDatabase(recovered), { version: schemaVersion });
});

test('recovery keeps verified addresses and invalidates any still-pending links', async (t) => {
  const directory = await temporaryDirectory(t);
  const source = join(directory, 'source.sqlite');
  const recovered = join(directory, 'recovered.sqlite');
  const store = await openStore(source, { demoData: false });
  let verifiedId;
  let pendingId;
  let pendingToken;
  let resetToken;
  try {
    const customer = (email) => store.customers.register({
      email, name: 'Recovery fixture', password: 'recovery fixture password',
    }, undefined, true);
    const verified = await customer('verified@example.test');
    const pending = await customer('pending@example.test');
    verifiedId = verified.customer.id;
    pendingId = pending.customer.id;
    const first = store.customers.requestEmailVerification(verifiedId);
    pendingToken = store.customers.requestEmailVerification(pendingId).token;
    assert.equal(store.customers.confirmEmailVerification(verifiedId, first.token), true);
    resetToken = store.customers.requestPasswordReset(verified.customer.email).token;
  } finally {
    store.close();
  }

  await restoreDatabase(source, recovered);
  const database = new DatabaseSync(recovered, { readOnly: true });
  try {
    const state = database.prepare('SELECT email_verified_at, email_verification_required FROM customers WHERE id = ?');
    assert.ok(state.get(verifiedId).email_verified_at > 0);
    assert.equal(state.get(pendingId).email_verified_at, null);
    assert.equal(state.get(pendingId).email_verification_required, 1);
    for (const table of ['email_verification_tokens', 'password_reset_tokens', 'password_reset_requests']) {
      assert.equal(database.prepare(`SELECT 1 FROM ${table}`).get(), undefined);
    }
  } finally {
    database.close();
  }

  const restarted = await openStore(recovered, { demoData: false });
  try {
    assert.equal(restarted.customers.confirmEmailVerification(pendingId, pendingToken), false);
    assert.equal(await restarted.customers.resetPassword(resetToken, 'a different recovery password'), false);
    const signedIn = await restarted.customers.authenticate({
      email: 'verified@example.test', password: 'recovery fixture password',
    });
    assert.equal(signedIn.customer.id, verifiedId);
  } finally {
    restarted.close();
  }
});

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-database-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function modifyDatabase(path, sql) {
  const database = new DatabaseSync(path);
  try {
    database.exec(sql);
  } finally {
    database.close();
  }
}
