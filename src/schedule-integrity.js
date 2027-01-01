// Keep the v6 migration and verification tied to the same persisted definitions.
export const scheduleTriggers = {
  slots_reject_published_overlap_insert: `CREATE TRIGGER slots_reject_published_overlap_insert
    BEFORE INSERT ON slots
    WHEN NEW.withdrawn_at IS NULL AND EXISTS (
      SELECT 1 FROM slots
      WHERE room_id = NEW.room_id AND withdrawn_at IS NULL
        AND starts_at < NEW.ends_at AND ends_at > NEW.starts_at
    )
    BEGIN
      SELECT RAISE(ABORT, 'slot_overlap');
    END`,
  slots_reject_published_overlap_update: `CREATE TRIGGER slots_reject_published_overlap_update
    BEFORE UPDATE OF room_id, starts_at, ends_at, withdrawn_at ON slots
    WHEN NEW.withdrawn_at IS NULL AND EXISTS (
      SELECT 1 FROM slots
      WHERE room_id = NEW.room_id AND id <> OLD.id AND withdrawn_at IS NULL
        AND starts_at < NEW.ends_at AND ends_at > NEW.starts_at
    )
    BEGIN
      SELECT RAISE(ABORT, 'slot_overlap');
    END`,
};

export function verifyScheduleTriggers(database, version) {
  if (version < 6) return;
  const read = database.prepare(`
    SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'slots' AND name = ?
  `);
  for (const [name, expected] of Object.entries(scheduleTriggers)) {
    const actual = read.get(name)?.sql;
    if (!actual) throw new Error(`The SyncSlot database is missing the ${name} trigger.`);
    if (actual.replace(/\s+/g, ' ') !== expected.replace(/\s+/g, ' ')) {
      throw new Error(`The SyncSlot database has an unexpected ${name} trigger definition.`);
    }
  }
}

// Triggers protect future writes. A snapshot can already contain conflicting rows.
export function verifyScheduleRows(database, version) {
  // The overlap comparisons order UTC text. Reject offsets and invalid dates
  // before comparing intervals, including on databases predating withdrawal.
  const invalid = database.prepare(`
    SELECT 1 FROM slots
    WHERE starts_at IS NOT strftime('%Y-%m-%dT%H:%M:%fZ', starts_at, '+0 seconds')
       OR ends_at IS NOT strftime('%Y-%m-%dT%H:%M:%fZ', ends_at, '+0 seconds')
       OR starts_at >= ends_at
    LIMIT 1
  `).get();
  if (invalid) throw new Error('The SyncSlot database contains an invalid slot interval.');

  const overlap = database.prepare(`
    SELECT 1 FROM (
      SELECT starts_at, lag(ends_at) OVER (PARTITION BY room_id ORDER BY starts_at) AS previous_end
      FROM slots ${version >= 6 ? 'WHERE withdrawn_at IS NULL' : ''}
    ) WHERE starts_at < previous_end LIMIT 1
  `).get();
  if (overlap) throw new Error('The SyncSlot database contains overlapping published slots in one room.');

  if (version < 6) return;
  const hidden = database.prepare(`
    SELECT 1 FROM slots JOIN bookings ON bookings.slot_id = slots.id
    WHERE slots.withdrawn_at IS NOT NULL AND bookings.cancelled_at IS NULL LIMIT 1
  `).get();
  if (hidden) throw new Error('The SyncSlot database contains an active booking on a withdrawn slot.');
}
