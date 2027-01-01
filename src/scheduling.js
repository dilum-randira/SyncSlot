import { randomUUID } from 'node:crypto';

export const sqliteNow = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

const slotFields = 'id, starts_at AS startsAt, ends_at AS endsAt, withdrawn_at AS withdrawnAt';
const activeBooking = 'EXISTS (SELECT 1 FROM bookings WHERE slot_id = slots.id AND cancelled_at IS NULL)';
const operatorCanWrite = "EXISTS (SELECT 1 FROM customers WHERE id = :operatorId AND role = 'operator')";

export function createScheduleStore(database, inventory) {
  const slotView = `SELECT ${slotFields}, ${activeBooking} AS booked FROM slots`;
  const list = database.prepare(`${slotView} WHERE room_id = ? AND starts_at > ${sqliteNow} ORDER BY starts_at`);
  const read = database.prepare(`${slotView} WHERE id = ? AND room_id = ?`);
  const atStart = database.prepare(`${slotView} WHERE room_id = ? AND starts_at = ?`);
  const hasOperator = database.prepare(`SELECT ${operatorCanWrite} AS allowed`);
  const readNow = database.prepare(`SELECT ${sqliteNow} AS now`);
  const insert = database.prepare(`
    INSERT INTO slots (id, room_id, starts_at, ends_at)
    SELECT :id, :roomId, :startsAt, :endsAt
    WHERE :startsAt > ${sqliteNow} AND ${operatorCanWrite}
    RETURNING ${slotFields}
  `);
  const changePublication = database.prepare(`
    UPDATE slots SET withdrawn_at = CASE WHEN :published THEN NULL ELSE ${sqliteNow} END
    WHERE id = :id AND room_id = :roomId AND starts_at > ${sqliteNow}
      AND (withdrawn_at IS NULL) <> :published AND (:published OR NOT ${activeBooking})
      AND ${operatorCanWrite}
    RETURNING ${slotFields}
  `);

  function insertSlot(roomId, startsAt, endsAt, operatorId) {
    try {
      const slot = insert.get({ id: randomUUID(), roomId, startsAt, endsAt, operatorId });
      if (slot) return { slot: normalize(slot) };
      return { reason: startsAt <= new Date().toISOString() ? 'slot_elapsed' : 'operator_required' };
    } catch (error) {
      if (scheduleConflict(error)) return { reason: 'slot_overlap' };
      throw error;
    }
  }

  return {
    list(roomId) {
      return inventory.read(() => list.all(roomId).map(normalize));
    },
    create(roomId, startsAt, endsAt, operatorId) {
      return inventory.write(() => insertSlot(roomId, startsAt, endsAt, operatorId));
    },
    createBatch(roomId, intervals, operatorId) {
      return inventory.write(() => {
        if (!hasOperator.get({ operatorId }).allowed) return { reason: 'operator_required' };
        const { now } = readNow.get();
        const slots = [];
        let created = 0;
        for (const { startsAt, endsAt } of intervals) {
          if (startsAt <= now) return { reason: 'slot_elapsed', startsAt };
          const current = atStart.get(roomId, startsAt);
          if (current) {
            if (current.withdrawnAt || current.endsAt !== endsAt) return { reason: 'slot_overlap', startsAt };
            slots.push(normalize(current));
            continue;
          }

          const result = insertSlot(roomId, startsAt, endsAt, operatorId);
          if (!result.slot) return { reason: result.reason, startsAt };
          slots.push(result.slot);
          created++;
        }

        return { slots, created, existing: slots.length - created };
      });
    },
    setPublished(roomId, id, published, operatorId) {
      try {
        const changed = inventory.write(() => changePublication.get({ roomId, id, published: Number(published), operatorId }));
        if (changed) return { slot: normalize(changed) };
        const slot = read.get(id, roomId);
        if (!slot) return { reason: 'slot_not_found' };
        if ((slot.withdrawnAt === null) === published) return { slot: normalize(slot) };
        if (slot.startsAt <= new Date().toISOString()) return { reason: 'slot_elapsed' };
        return { reason: slot.booked ? 'slot_booked' : 'slot_state_changed' };
      } catch (error) {
        if (scheduleConflict(error)) return { reason: 'slot_overlap' };
        throw error;
      }
    },
  };
}

function scheduleConflict(error) {
  return error.code === 'ERR_SQLITE_ERROR' && (error.errcode === 2067
    || (error.errcode === 1811 && error.message === 'slot_overlap'));
}

function normalize(slot) {
  return { ...slot, booked: Boolean(slot.booked) };
}
