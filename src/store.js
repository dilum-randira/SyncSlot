import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';

const rooms = [
  { id: 'lotus', name: 'Lotus Room', capacity: 6, location: 'Level 1' },
  { id: 'canopy', name: 'Canopy Studio', capacity: 10, location: 'Level 2' },
  { id: 'harbour', name: 'Harbour Room', capacity: 4, location: 'Level 2' },
];
const openingHours = ['09:00', '10:30', '13:00', '14:30', '16:00'];
const localCalendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Colombo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export async function openStore(databasePath) {
  if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);

  try {
    await enableWriteAheadLog(database);
    database.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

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
    `);

    seedInventory(database);
  } catch (error) {
    database.close();
    throw error;
  }

  const listRooms = database.prepare('SELECT id, name, capacity, location FROM rooms ORDER BY name');
  const listSlots = database.prepare(`
    SELECT slots.id, room_id AS roomId, starts_at AS startsAt, ends_at AS endsAt,
      bookings.id IS NULL AS available
    FROM slots
    LEFT JOIN bookings ON bookings.slot_id = slots.id
    WHERE slots.starts_at > ?
    ORDER BY slots.starts_at, room_id
  `);
  const readSlot = database.prepare('SELECT starts_at FROM slots WHERE id = ?');
  const insertBooking = database.prepare(`
    INSERT INTO bookings (id, slot_id, customer_name, created_at)
    SELECT ?, id, ?, ? FROM slots WHERE id = ? AND starts_at > ?
    ON CONFLICT(slot_id) DO NOTHING
  `);

  return {
    availability() {
      return {
        timeZone: 'Asia/Colombo',
        rooms: listRooms.all(),
        slots: listSlots.all(new Date().toISOString()).map((slot) => ({
          ...slot,
          available: Boolean(slot.available),
        })),
      };
    },
    book(slotId, name) {
      const id = randomUUID();
      const now = new Date().toISOString();
      const result = insertBooking.run(id, name, now, slotId, now);

      if (result.changes === 1) return { booking: { id, slotId, createdAt: now } };

      const slot = readSlot.get(slotId);
      if (!slot) return { reason: 'slot_not_found' };
      if (slot.starts_at <= now) return { reason: 'slot_elapsed' };
      return { reason: 'slot_taken' };
    },
    close() {
      database.close();
    },
  };
}

export function isDatabaseBusy(error) {
  return error.code === 'ERR_SQLITE_ERROR' && (error.errcode & 0xff) === 5;
}

async function enableWriteAheadLog(database) {
  // SQLite can return BUSY immediately when multiple processes switch journal mode.
  database.exec('PRAGMA busy_timeout = 100');
  const deadline = performance.now() + 5000;
  for (;;) {
    try {
      database.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (error) {
      if (!isDatabaseBusy(error) || performance.now() >= deadline) throw error;
      await setTimeout(50);
    }
  }
}

function seedInventory(database) {
  const insertRoom = database.prepare('INSERT OR IGNORE INTO rooms VALUES (?, ?, ?, ?)');
  const insertSlot = database.prepare('INSERT OR IGNORE INTO slots VALUES (?, ?, ?, ?)');
  const today = new Date();

  database.exec('BEGIN IMMEDIATE');
  try {
    for (const room of rooms) {
      insertRoom.run(room.id, room.name, room.capacity, room.location);

      for (let offset = 0; offset < 7; offset++) {
        const date = new Date(today.getTime() + offset * 86_400_000);
        const parts = Object.fromEntries(localCalendar.formatToParts(date).map(({ type, value }) => [type, value]));
        const day = `${parts.year}-${parts.month}-${parts.day}`;
        for (const hour of openingHours) {
          const start = new Date(`${day}T${hour}:00+05:30`);
          const end = new Date(start.getTime() + 60 * 60 * 1000);
          insertSlot.run(`${room.id}-${day}-${hour}`, room.id, start.toISOString(), end.toISOString());
        }
      }
    }

    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
