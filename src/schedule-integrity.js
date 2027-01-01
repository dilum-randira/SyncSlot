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
