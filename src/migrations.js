const migrations = [
  `
  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    capacity INTEGER NOT NULL CHECK (capacity > 0),
    location TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS slots (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id),
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL CHECK (ends_at > starts_at),
    UNIQUE (room_id, starts_at)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS bookings (
    id TEXT PRIMARY KEY,
    slot_id TEXT NOT NULL UNIQUE REFERENCES slots(id),
    customer_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS slots_by_start ON slots(starts_at);
  `,
  `
    ALTER TABLE bookings ADD COLUMN idempotency_key TEXT;
    CREATE UNIQUE INDEX bookings_by_idempotency_key ON bookings(idempotency_key)
      WHERE idempotency_key IS NOT NULL;
  `,
  `
    CREATE TABLE customers (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      password_hash TEXT NOT NULL
    ) STRICT;

    CREATE TABLE customer_sessions (
      token_hash TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX customer_sessions_by_expiry ON customer_sessions(expires_at);

    ALTER TABLE bookings ADD COLUMN customer_id TEXT REFERENCES customers(id);
    CREATE INDEX bookings_by_customer ON bookings(customer_id, created_at DESC, id DESC);
  `,
];

export function migrate(database) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const { user_version: version } = database.prepare('PRAGMA user_version').get();
    if (version < 0 || version > migrations.length) {
      throw new Error(`Unsupported SyncSlot database version: ${version}`);
    }

    for (let index = version; index < migrations.length; index++) {
      database.exec(migrations[index]);
      database.exec(`PRAGMA user_version = ${index + 1}`);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
