export const requestKeyIndex = {
  name: 'bookings_by_idempotency_key',
  sql: `CREATE UNIQUE INDEX bookings_by_idempotency_key ON bookings(idempotency_key)
      WHERE idempotency_key IS NOT NULL`,
};

export const activeSlotIndex = {
  name: 'bookings_by_active_slot',
  sql: `CREATE UNIQUE INDEX bookings_by_active_slot ON bookings(slot_id)
      WHERE cancelled_at IS NULL`,
};

export function verifyBookingIndexes(database, version) {
  if (version < 4) {
    // Before cancellation, the table constraint allowed only one booking per slot.
    const uniqueSlot = database.prepare(`
      SELECT indexes.name
      FROM pragma_index_list('bookings') AS indexes, pragma_index_info(indexes.name) AS columns
      WHERE indexes."unique" = 1 AND indexes.partial = 0
      GROUP BY indexes.name
      HAVING COUNT(*) = 1 AND MAX(columns.name) = 'slot_id'
    `).get();
    if (!uniqueSlot) throw new Error('The SyncSlot database is missing the legacy booking slot uniqueness constraint.');
  }

  const readIndex = database.prepare(`
    SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'bookings' AND name = ?
  `);
  if (version >= 2) verifyIndex(readIndex, requestKeyIndex);
  if (version >= 4) verifyIndex(readIndex, activeSlotIndex);
}

function verifyIndex(readIndex, { name, sql }) {
  const actual = readIndex.get(name)?.sql;
  if (!actual) throw new Error(`The SyncSlot database is missing the ${name} index.`);
  if (normalizeSql(actual) !== normalizeSql(sql)) {
    throw new Error(`The SyncSlot database has an unexpected ${name} index definition.`);
  }
}

function normalizeSql(sql) {
  // SQLite can quote the table name after ALTER TABLE RENAME.
  return sql.trim().replace(/\s+/g, ' ').replace(/\bON "bookings"(?=[ (])/i, 'ON bookings')
    .replace(/\s*([()])\s*/g, '$1').toUpperCase();
}
