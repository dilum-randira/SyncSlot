import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newBookingPage, waitForFocus } from './browser-fixture.js';

const credentials = {
  email: 'keyboard-owner@example.test',
  name: 'Keyboard owner',
  password: 'account browser acceptance password',
};
const cancellationUrl = '**/api/bookings/*/cancellation';
const keep = '#cancel-dialog button[value="keep"]';
const confirm = '#cancel-dialog button[value="confirm"]';

async function newHistory(t, { width = 390, signedIn = true } = {}) {
  const { page, origin } = await newBookingPage(t, width);
  const registered = await page.request.post(origin + '/api/account', { data: credentials });
  assert.equal(registered.status(), 201);
  const bookings = [];
  for (const slotId of ['slot-0', 'slot-1']) {
    const booked = await page.request.post(origin + '/api/bookings', {
      data: { slotId, name: credentials.name },
    });
    assert.equal(booked.status(), 201);
    bookings.push({ id: (await booked.json()).id, slotId });
  }
  if (!signedIn) {
    const signedOut = await page.request.delete(origin + '/api/session');
    assert.equal(signedOut.status(), 204);
  }

  await page.goto(origin + '/account');
  return { page, origin, bookings };
}

function bookingRow(id) {
  return '[data-booking-id="' + id + '"]';
}

test('keyboard users sign in, dismiss cancellation and confirm it with a stable history reference at 320px', { timeout: 25_000 }, async (t) => {
  const { page, origin, bookings } = await newHistory(t, { width: 320, signedIn: false });
  await page.locator('#account-email').waitFor();
  await page.keyboard.press('Tab');
  await waitForFocus(page, '.skip-link');
  await page.keyboard.press('Enter');
  await waitForFocus(page, '#account-main');
  await page.keyboard.press('Tab');
  await waitForFocus(page, '#account-email');
  await page.keyboard.type(credentials.email);
  await page.keyboard.press('Tab');
  await waitForFocus(page, '#password');
  await page.keyboard.type(credentials.password);
  await page.keyboard.press('Tab');
  await waitForFocus(page, '#submit-credentials');
  await page.keyboard.press('Enter');
  await waitForFocus(page, '#history-title');

  const actions = page.locator('.cancel-booking');
  await actions.first().waitFor();
  assert.equal(await actions.count(), 2);
  assert.notEqual(await actions.nth(0).getAttribute('aria-label'), await actions.nth(1).getAttribute('aria-label'));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);

  await page.keyboard.press('Tab');
  await waitForFocus(page, '#sign-out');
  await page.keyboard.press('Tab');
  await waitForFocus(page, '.cancel-booking');
  const id = await page.locator(':focus').evaluate((element) => element.closest('li').dataset.bookingId);
  const row = bookingRow(id);
  const trigger = row + ' .cancel-booking';
  let requests = 0;
  await page.route(cancellationUrl, (route) => {
    requests++;
    return route.continue();
  });

  await page.keyboard.press('Enter');
  await waitForFocus(page, keep);
  const dialog = page.getByRole('dialog', { name: 'Cancel this booking?' });
  assert.ok(await dialog.isVisible());
  assert.match(await dialog.locator('#cancel-description').textContent(), new RegExp(id));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await page.keyboard.press('Escape');
  await waitForFocus(page, trigger);
  await dialog.waitFor({ state: 'hidden' });

  await page.keyboard.press('Enter');
  await waitForFocus(page, keep);
  await page.keyboard.press('Enter');
  await waitForFocus(page, trigger);
  assert.equal(requests, 0);

  await page.keyboard.press('Enter');
  await waitForFocus(page, keep);
  await page.keyboard.press('Tab');
  await waitForFocus(page, confirm);
  await page.keyboard.press('Enter');
  await waitForFocus(page, row + ' h3');
  assert.equal(requests, 1);
  assert.equal(await page.locator(row + ' .booking-status').textContent(), 'Cancelled');
  assert.equal(await page.locator(row + ' h3').getAttribute('aria-describedby'),
    'booking-status-' + id + ' booking-time-' + id + ' booking-reference-' + id);
  assert.equal(await page.locator('#booking-reference-' + id).textContent(), 'Reference ' + id);
  assert.equal(await page.locator('#account-announcement').textContent(), 'Booking cancelled.');

  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument');
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: row + ' h3' });
    const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
    assert.equal(nodes[0].role.value, 'heading');
    assert.match(nodes[0].description.value, new RegExp('^Cancelled .*Reference ' + id + '$'));
  } finally {
    await cdp.detach();
  }

  const availability = await (await page.request.get(origin + '/api/availability')).json();
  const { slotId } = bookings.find((booking) => booking.id === id);
  assert.equal(availability.slots.find((slot) => slot.id === slotId).available, true);
});
