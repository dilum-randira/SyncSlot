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
  `
    CREATE TABLE bookings_v4 (
      id TEXT PRIMARY KEY,
      slot_id TEXT NOT NULL REFERENCES slots(id),
      customer_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      idempotency_key TEXT,
      customer_id TEXT REFERENCES customers(id),
      cancelled_at TEXT
    ) STRICT;

    INSERT INTO bookings_v4 (id, slot_id, customer_name, created_at, idempotency_key, customer_id)
      SELECT id, slot_id, customer_name, created_at, idempotency_key, customer_id FROM bookings;

    DROP TABLE bookings;
    ALTER TABLE bookings_v4 RENAME TO bookings;

    CREATE UNIQUE INDEX bookings_by_active_slot ON bookings(slot_id)
      WHERE cancelled_at IS NULL;
    CREATE UNIQUE INDEX bookings_by_idempotency_key ON bookings(idempotency_key)
      WHERE idempotency_key IS NOT NULL;
    CREATE INDEX bookings_by_customer ON bookings(customer_id, created_at DESC, id DESC);
  `,
  `
    ALTER TABLE customers ADD COLUMN role TEXT NOT NULL DEFAULT 'customer'
      CHECK (role IN ('customer', 'operator'));
    CREATE UNIQUE INDEX rooms_by_name_and_location ON rooms(name COLLATE NOCASE, location COLLATE NOCASE);
  `,
  `
    ALTER TABLE slots ADD COLUMN withdrawn_at TEXT;

    CREATE TRIGGER slots_reject_published_overlap_insert
    BEFORE INSERT ON slots
    WHEN NEW.withdrawn_at IS NULL AND EXISTS (
      SELECT 1 FROM slots
      WHERE room_id = NEW.room_id AND withdrawn_at IS NULL
        AND starts_at < NEW.ends_at AND ends_at > NEW.starts_at
    )
    BEGIN
      SELECT RAISE(ABORT, 'slot_overlap');
    END;

    CREATE TRIGGER slots_reject_published_overlap_update
    BEFORE UPDATE OF room_id, starts_at, ends_at, withdrawn_at ON slots
    WHEN NEW.withdrawn_at IS NULL AND EXISTS (
      SELECT 1 FROM slots
      WHERE room_id = NEW.room_id AND id <> OLD.id AND withdrawn_at IS NULL
        AND starts_at < NEW.ends_at AND ends_at > NEW.starts_at
    )
    BEGIN
      SELECT RAISE(ABORT, 'slot_overlap');
    END;
  `,
  `
    CREATE TABLE sign_in_attempts (
      identifier_hash TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL CHECK (attempts > 0),
      ends_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX sign_in_attempts_by_expiry ON sign_in_attempts(ends_at);
  `,
  `
    ALTER TABLE customers ADD COLUMN email_verified_at INTEGER;
    ALTER TABLE customers ADD COLUMN email_verification_required INTEGER NOT NULL DEFAULT 0
      CHECK (email_verification_required IN (0, 1));
    CREATE TABLE email_verification_tokens (
      customer_id TEXT PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL,
      issued_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
  `,
  `
    CREATE TABLE password_reset_tokens (
      customer_id TEXT PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX password_reset_tokens_by_hash ON password_reset_tokens(token_hash);

    CREATE TABLE password_reset_requests (
      identifier_hash TEXT PRIMARY KEY,
      ends_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX password_reset_requests_by_expiry ON password_reset_requests(ends_at);
    CREATE INDEX customer_sessions_by_customer ON customer_sessions(customer_id);
  `,
];

export const schemaVersion = migrations.length;

export function migrate(database) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const { user_version: version } = database.prepare('PRAGMA user_version').get();
    if (version < 0 || version > schemaVersion) {
      throw new Error(`Unsupported SyncSlot database version: ${version}`);
    }

    for (let index = version; index < schemaVersion; index++) {
      database.exec(migrations[index]);
      database.exec(`PRAGMA user_version = ${index + 1}`);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
