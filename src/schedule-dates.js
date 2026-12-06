export const maxBatchDays = 31;
const dayMilliseconds = 86_400_000;
const localOffset = '+05:30';

export function slotInterval(startsAt) {
  if (typeof startsAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/.test(startsAt)) return;
  const start = new Date(startsAt);
  if (!Number.isFinite(start.getTime()) || start.toISOString() !== startsAt) return;

  const endsAt = new Date(start.getTime() + 3_600_000).toISOString();
  if (endsAt.length === 24) return { startsAt, endsAt };
}

export function batchIntervals(body) {
  const { startDate, endDate, startTime, weekdaysOnly = false } = body ?? {};
  const firstDay = calendarDay(startDate);
  const lastDay = calendarDay(endDate);
  const span = lastDay - firstDay;

  if (!(span >= 0 && span < maxBatchDays * dayMilliseconds) || typeof weekdaysOnly !== 'boolean'
    || typeof startTime !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(startTime)) {
    return;
  }

  const slots = [];
  for (let day = firstDay; day <= lastDay; day += dayMilliseconds) {
    const date = new Date(day);
    if (weekdaysOnly && (date.getUTCDay() === 0 || date.getUTCDay() === 6)) continue;

    const localDay = date.toISOString().slice(0, 10);
    const start = new Date(`${localDay}T${startTime}:00${localOffset}`);
    const interval = slotInterval(start.toISOString());
    if (!interval) return;
    slots.push(interval);
  }

  if (slots.length) return slots;
}

function calendarDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date.getTime() : NaN;
}
