import { verifyBookingIndexes } from './booking-indexes.js';
import { verifyScheduleRows, verifyScheduleTriggers } from './schedule-integrity.js';

export class InventoryUnavailable extends Error {}

export function verifyInventory(database, version) {
  verifyBookingIndexes(database, version);
  verifyScheduleTriggers(database, version);
  verifyScheduleRows(database, version);
}

export function createInventoryGuard(database, version, validatedSchema) {
  const readVersion = database.prepare('PRAGMA user_version');
  const readSchema = database.prepare('PRAGMA schema_version');

  function check() {
    if (readVersion.get().user_version !== version) throw new InventoryUnavailable('Unexpected database version.');
    // SQLite changes schema_version on DDL. Even a restored trigger can hide
    // overlapping rows inserted while the trigger was missing.
    const current = readSchema.get().schema_version;
    if (current === validatedSchema) return;
    try {
      verifyInventory(database, version);
    } catch (cause) {
      throw new InventoryUnavailable('Inventory verification failed.', { cause });
    }
    validatedSchema = current;
  }

  function run(begin, operation) {
    database.exec(begin);
    try {
      check();
      const result = operation();
      // A schedule batch can report a conflict after earlier inserts.
      database.exec(result?.reason ? 'ROLLBACK' : 'COMMIT');
      return result;
    } catch (error) {
      if (database.isTransaction) database.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    read: (operation) => run('BEGIN', operation),
    // Acquire SQLite's writer lock before validating so the schema cannot
    // change between the check and the booking or publication.
    write: (operation) => run('BEGIN IMMEDIATE', operation),
  };
}
