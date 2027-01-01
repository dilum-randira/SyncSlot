import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { verifyBookingIndexes } from './booking-indexes.js';
import { createCustomerStore } from './customers.js';
import { databaseFileIdentity } from './database-identity.js';
import { migrate, schemaVersion } from './migrations.js';
import { createRoomStore } from './rooms.js';
import { verifyScheduleTriggers } from './schedule-integrity.js';
import { createScheduleStore, sqliteNow } from './scheduling.js';

const rooms = [
  { id: 'lotus', name: 'Lotus Room', capacity: 6, location: 'Level 1' },
  { id: 'canopy', name: 'Canopy Studio', capacity: 10, location: 'Level 2' },
  { id: 'harbour', name: 'Harbour Room', capacity: 4, location: 'Level 2' },
];
const openingHours = ['09:00', '10:30', '13:00', '14:30', '16:00'];
const historyPageSize = 20;
const localCalendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Colombo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export async function openStore(databasePath, { demoData = true } = {}) {
  if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  let location;
  let openedIdentity;

  try {
    location = database.location();
    openedIdentity = location === null ? null : databaseFileIdentity(location);
    await enableWriteAheadLog(database);
    database.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);

    migrate(database);
    if (demoData) seedInventory(database);
  } catch (error) {
    database.close();
    throw error;
  }

  const readSchemaVersion = database.prepare('PRAGMA user_version');
  const checkInventory = database.prepare(`
    SELECT id FROM rooms
    UNION ALL SELECT id FROM slots
    UNION ALL SELECT id FROM bookings
    LIMIT 1
  `);
  const catalog = createRoomStore(database);
  const listSlots = database.prepare(`
    SELECT slots.id, room_id AS roomId, starts_at AS startsAt, ends_at AS endsAt,
      bookings.id IS NULL AS available
    FROM slots
    LEFT JOIN bookings ON bookings.slot_id = slots.id AND bookings.cancelled_at IS NULL
    WHERE slots.starts_at > ? AND slots.withdrawn_at IS NULL
    ORDER BY slots.starts_at, room_id
  `);
  const readSlot = database.prepare('SELECT starts_at, withdrawn_at FROM slots WHERE id = ?');
  const insertBooking = database.prepare(`
    INSERT INTO bookings (id, slot_id, customer_name, created_at, idempotency_key, customer_id)
    SELECT ?, id, ?, ${sqliteNow}, ?, ? FROM slots WHERE id = ? AND starts_at > ${sqliteNow} AND withdrawn_at IS NULL
    ON CONFLICT(slot_id) WHERE cancelled_at IS NULL DO NOTHING
    ON CONFLICT(idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
    RETURNING id, slot_id AS slotId, created_at AS createdAt
  `);
  const readAttempt = database.prepare(`
    SELECT id, slot_id AS slotId, created_at AS createdAt, customer_name AS name,
      customer_id AS customerId, cancelled_at AS cancelledAt
    FROM bookings WHERE idempotency_key = ?
  `);

  const bookingSummary = `
      bookings.id,
      starts_at AS startsAt, ends_at AS endsAt, rooms.name AS room, cancelled_at AS cancelledAt,
      CASE
        WHEN cancelled_at IS NOT NULL THEN 'cancelled'
        WHEN starts_at > ${sqliteNow} THEN 'upcoming'
        WHEN ends_at > ${sqliteNow} THEN 'in_progress'
        ELSE 'completed'
      END AS status`;
  const bookingRooms = `
    FROM bookings
    JOIN slots ON slots.id = bookings.slot_id
    JOIN rooms ON rooms.id = slots.room_id`;
  const historyRows = `
    SELECT ${bookingSummary}, customer_name AS name, created_at AS createdAt
    ${bookingRooms}
    WHERE customer_id = $customerId`;
  const bookingHistory = database.prepare(`
    ${historyRows}
    ORDER BY created_at DESC, bookings.id DESC
  `);
  const historyAnchor = database.prepare('SELECT created_at AS createdAt FROM bookings WHERE customer_id = ? AND id = ?');
  const bookingHistoryPage = database.prepare(`
    SELECT * FROM (
      ${historyRows}
      AND ($createdAt IS NULL OR (created_at, bookings.id) < ($createdAt, $before))
    )
    WHERE $view = 'all'
      OR ($view = 'active' AND status IN ('upcoming', 'in_progress'))
      OR ($view = 'past' AND status = 'completed')
      OR ($view = 'cancelled' AND status = 'cancelled')
    ORDER BY createdAt DESC, id DESC
    LIMIT ${historyPageSize + 1}
  `);
  const operatorBooking = database.prepare(`
    SELECT ${bookingSummary}, rooms.location
    ${bookingRooms}
    WHERE bookings.id = ?
      AND EXISTS (SELECT 1 FROM customers WHERE id = ? AND role = 'operator')
  `);

  const cancelActiveBooking = database.prepare(`
    UPDATE bookings SET cancelled_at = ${sqliteNow}
    WHERE id = ? AND customer_id = ? AND cancelled_at IS NULL
      AND EXISTS (
        SELECT 1 FROM slots WHERE slots.id = bookings.slot_id AND starts_at > ${sqliteNow}
      )
    RETURNING id, cancelled_at AS cancelledAt
  `);
  const readCancellation = database.prepare(`
    SELECT id, cancelled_at AS cancelledAt FROM bookings WHERE id = ? AND customer_id = ?
  `);

  return {
    databaseIdentity: openedIdentity,
    isReady() {
      if (readSchemaVersion.get().user_version !== schemaVersion) return false;
      if (location !== null && databaseFileIdentity(location) !== openedIdentity) return false;
      verifyBookingIndexes(database, schemaVersion);
      verifyScheduleTriggers(database, schemaVersion);
      checkInventory.get();
      return true;
    },
    rooms: catalog,
    schedule: createScheduleStore(database),
    customers: createCustomerStore(database),
    lookupBooking(reference, operatorId) {
      return operatorBooking.get(reference, operatorId);
    },
    history(customerId) {
      return bookingHistory.all({ customerId });
    },
    historyPage(customerId, view, before) {
      const anchor = before === null ? null : historyAnchor.get(customerId, before);
      if (before !== null && !anchor) return null;
      const createdAt = anchor?.createdAt ?? null;
      const rows = bookingHistoryPage.all({ customerId, createdAt, before, view });
      const bookings = rows.slice(0, historyPageSize);
      return { bookings, nextBefore: rows.length > historyPageSize ? bookings.at(-1).id : null };
    },
    cancel(bookingId, customerId) {
      const booking = cancelActiveBooking.get(bookingId, customerId) ?? readCancellation.get(bookingId, customerId);
      if (!booking) return { reason: 'booking_not_found' };
      if (!booking.cancelledAt) return { reason: 'booking_started' };
      return { booking };
    },
    availability() {
      return {
        timeZone: 'Asia/Colombo',
        rooms: catalog.list(),
        slots: listSlots.all(new Date().toISOString()).map((slot) => ({
          ...slot,
          available: Boolean(slot.available),
        })),
      };
    },
    book(slotId, name, idempotencyKey = null, customerId = null) {
      const booking = insertBooking.get(randomUUID(), name, idempotencyKey, customerId, slotId);
      if (booking) return { booking };

      const previous = idempotencyKey && readAttempt.get(idempotencyKey);
      if (previous) {
        if (previous.slotId !== slotId || previous.name !== name || previous.customerId !== customerId) {
          return { reason: 'idempotency_key_reused' };
        }
        const receipt = { id: previous.id, slotId, createdAt: previous.createdAt };
        if (previous.cancelledAt) receipt.cancelledAt = previous.cancelledAt;
        return { replayed: true, booking: receipt };
      }

      const slot = readSlot.get(slotId);
      if (!slot) return { reason: 'slot_not_found' };
      if (slot.starts_at <= new Date().toISOString()) return { reason: 'slot_elapsed' };
      if (slot.withdrawn_at) return { reason: 'slot_withdrawn' };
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
  const insertSlot = database.prepare(`
    INSERT OR IGNORE INTO slots (id, room_id, starts_at, ends_at)
    SELECT ?, ?, ?, ?
    WHERE NOT EXISTS (
      SELECT 1 FROM slots
      WHERE room_id = ? AND withdrawn_at IS NULL AND starts_at < ? AND ends_at > ?
    )
  `);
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
          const startsAt = start.toISOString();
          const endsAt = end.toISOString();
          insertSlot.run(`${room.id}-${day}-${hour}`, room.id, startsAt, endsAt, room.id, endsAt, startsAt);
        }
      }
    }

    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
