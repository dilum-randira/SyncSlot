import { DatabaseSync } from 'node:sqlite';
import { verifyBookingIndexes } from './booking-indexes.js';
import { schemaVersion } from './migrations.js';
import { verifyScheduleRows, verifyScheduleTriggers } from './schedule-integrity.js';

const expectedFields = [
  [0, 'rooms', ['id', 'name', 'capacity', 'location']],
  [0, 'slots', ['id', 'room_id', 'starts_at', 'ends_at']],
  [0, 'bookings', ['id', 'slot_id', 'customer_name', 'created_at']],
  [2, 'bookings', ['idempotency_key']],
  [3, 'bookings', ['customer_id']],
  [3, 'customers', ['id', 'email', 'display_name', 'password_salt', 'password_hash']],
  [3, 'customer_sessions', ['token_hash', 'customer_id', 'expires_at']],
  [4, 'bookings', ['cancelled_at']],
  [5, 'customers', ['role']],
  [6, 'slots', ['withdrawn_at']],
  [7, 'sign_in_attempts', ['identifier_hash', 'attempts', 'ends_at']],
  [8, 'customers', ['email_verified_at', 'email_verification_required']],
  [8, 'email_verification_tokens', ['customer_id', 'token_hash', 'issued_at', 'expires_at']],
  [9, 'password_reset_tokens', ['customer_id', 'token_hash', 'expires_at']],
  [9, 'password_reset_requests', ['identifier_hash', 'ends_at']],
];

const expectedObjects = [
  [0, 'index', 'slots_by_start'],
  [3, 'index', 'bookings_by_customer'],
  [3, 'index', 'customer_sessions_by_expiry'],
  [5, 'index', 'rooms_by_name_and_location'],
  [7, 'index', 'sign_in_attempts_by_expiry'],
  [9, 'index', 'password_reset_tokens_by_hash'],
  [9, 'index', 'password_reset_requests_by_expiry'],
  [9, 'index', 'customer_sessions_by_customer'],
];

export function verifyDatabase(path) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN');
    const { user_version: version } = database.prepare('PRAGMA user_version').get();
    if (version < 0 || version > schemaVersion) {
      throw new Error(`Unsupported SyncSlot database version: ${version}`);
    }

    for (const [introduced, table, fields] of expectedFields) {
      if (introduced > version) continue;
      const columns = new Set(database.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(({ name }) => name));
      if (fields.some((field) => !columns.has(field))) {
        throw new Error(`The database does not have the expected SyncSlot ${table} schema.`);
      }
    }

    const exists = database.prepare('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?');
    for (const [introduced, type, name] of expectedObjects) {
      if (introduced <= version && !exists.get(type, name)) {
        throw new Error(`The SyncSlot database is missing the ${name} ${type}.`);
      }
    }

    verifyBookingIndexes(database, version);
    verifyScheduleTriggers(database, version);

    const integrity = database.prepare('PRAGMA integrity_check(1)').get();
    if (integrity?.integrity_check !== 'ok') throw new Error('SQLite integrity check failed.');
    if (database.prepare('PRAGMA foreign_key_check').get()) throw new Error('SQLite foreign key check failed.');
    verifyScheduleRows(database, version);

    return { version };
  } finally {
    database.close();
  }
}
