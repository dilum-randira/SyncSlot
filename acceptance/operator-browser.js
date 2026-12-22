import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { newBookingPage, waitForFocus } from './browser-fixture.js';

const run = promisify(execFile);
const operatorCli = fileURLToPath(new URL('../src/operator-cli.js', import.meta.url));
const email = 'operator-browser@example.test';
const lookupUrl = '**/api/operator/bookings/lookup';

async function operatorWithBookings(t) {
  const { page, origin, databasePath } = await newBookingPage(t, 320);
  const bookings = [];
  for (const slotId of ['slot-0', 'slot-1']) {
    const response = await page.request.post(origin + '/api/bookings', {
      data: { slotId, name: 'Private guest name' },
    });
    assert.equal(response.status(), 201);
    bookings.push(await response.json());
  }
  const registered = await page.request.post(origin + '/api/account', {
    data: { email, name: 'Browser operator', password: 'a long operator browser password' },
  });
  assert.equal(registered.status(), 201);
  const setRole = (action) => run(process.execPath, [operatorCli, action, email], {
    env: { ...process.env, SYNCSLOT_DB: databasePath },
  });
  await setRole('grant');
  await page.goto(origin + '/operator');
  return { page, bookings, setRole };
}

test('operators can find a guest booking with the keyboard and a missing reference clears the result', { timeout: 25_000 }, async (t) => {
  const { page, bookings: [booking] } = await operatorWithBookings(t);
  const reference = page.getByLabel('Booking reference');
  const receipt = page.locator('#booking-lookup-result');
  await reference.fill(booking.id);
  await reference.press('Enter');
  await waitForFocus(page, '#booking-lookup-room');
  assert.match(await page.locator('#booking-lookup-room').textContent(), /Conference room/);
  assert.match(await receipt.textContent(), /Upcoming/);
  assert.match(await receipt.textContent(), /SLST/);
  assert.equal(await page.locator('#booking-lookup-id').textContent(), booking.id);
  assert.doesNotMatch(await receipt.textContent(), /Private guest name/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);

  await reference.fill('unrecognised-reference');
  await reference.press('Enter');
  await page.locator('#booking-lookup-status').filter({ hasText: 'No booking matches this reference.' }).waitFor();
  assert.equal(await receipt.isVisible(), false);
  await waitForFocus(page, '#booking-lookup-reference');
});

test('changing reference during lookup suppresses the old result and revocation hides management', { timeout: 25_000 }, async (t) => {
  const { page, bookings: [first, second], setRole } = await operatorWithBookings(t);
  const reference = page.getByLabel('Booking reference');
  const receipt = page.locator('#booking-lookup-result');
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  const finished = Promise.withResolvers();
  await page.route(lookupUrl, async (route) => {
    if (route.request().postDataJSON().reference !== first.id) {
      await route.continue();
      return;
    }
    try {
      const response = await route.fetch();
      arrived.resolve();
      await release.promise;
      await route.fulfill({ response });
    } finally {
      finished.resolve();
    }
  });

  try {
    await reference.fill(first.id);
    await reference.press('Enter');
    await arrived.promise;
    await reference.fill(second.id);
    await reference.press('Enter');
    await page.locator('#booking-lookup-id').filter({ hasText: second.id }).waitFor();
    release.resolve();
    await finished.promise;
    assert.equal(await page.locator('#booking-lookup-id').textContent(), second.id);

    await setRole('revoke');
    await reference.press('Enter');
    await waitForFocus(page, '#operator-title');
    assert.equal(await receipt.isVisible(), false);
    assert.equal(await reference.isVisible(), false);
    assert.match(await page.locator('#operator-status').textContent(), /requires operator access/);
  } finally {
    release.resolve();
  }
});
