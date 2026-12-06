import assert from 'node:assert/strict';
import { test } from 'node:test';
import { batchIntervals, maxBatchDays, slotInterval } from '../src/schedule-dates.js';

test('weekday batches use the Sri Lanka calendar across month boundaries and UTC midnight', () => {
  const slots = batchIntervals({
    startDate: '2027-01-29',
    endDate: '2027-02-01',
    startTime: '01:00',
    weekdaysOnly: true,
  });
  assert.deepEqual(slots.map(({ startsAt }) => startsAt), [
    '2027-01-28T19:30:00.000Z', '2027-01-31T19:30:00.000Z',
  ]);
  assert.ok(slots.every(({ startsAt, endsAt }) => Date.parse(endsAt) - Date.parse(startsAt) === 3_600_000));
});

test('batch ranges require real calendar dates, valid times and at least one selected day', () => {
  const valid = { startDate: '2028-02-01', endDate: '2028-03-02', startTime: '23:30' };
  assert.equal(batchIntervals(valid).length, maxBatchDays);
  assert.equal(batchIntervals({ ...valid, endDate: '2028-03-03' }), undefined);
  assert.equal(batchIntervals({ ...valid, startDate: '2027-02-29' }), undefined);
  assert.equal(batchIntervals({ ...valid, startDate: '2028-03-03' }), undefined);
  assert.equal(batchIntervals({ ...valid, startTime: '24:00' }), undefined);
  assert.equal(batchIntervals({ ...valid, weekdaysOnly: 'false' }), undefined);
  assert.equal(batchIntervals({
    startDate: '2027-01-30', endDate: '2027-01-31', startTime: '09:00', weekdaysOnly: true,
  }), undefined);
  assert.deepEqual(slotInterval('2028-02-29T07:00:00.000Z'), {
    startsAt: '2028-02-29T07:00:00.000Z', endsAt: '2028-02-29T08:00:00.000Z',
  });
  assert.equal(slotInterval('2027-02-29T07:00:00.000Z'), undefined);
});
