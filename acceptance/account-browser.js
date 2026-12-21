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

async function newHistory(t, { width = 390, signedIn = true, bookingCount = 2 } = {}) {
  const { page, origin } = await newBookingPage(t, width, { slotCount: Math.max(3, bookingCount) });
  const registered = await page.request.post(origin + '/api/account', { data: credentials });
  assert.equal(registered.status(), 201);
  const bookings = [];
  for (let index = 0; index < bookingCount; index++) {
    const slotId = 'slot-' + index;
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
  await waitForFocus(page, '#history-view');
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

  await page.getByRole('button', { name: 'Sign out' }).press('Enter');
  await waitForFocus(page, '#account-email');
  assert.equal(await page.locator('#account-announcement').textContent(), 'Signed out.');
});

async function confirmCancellation(page, id) {
  await page.locator(bookingRow(id) + ' .cancel-booking').press('Enter');
  await waitForFocus(page, keep);
  await page.keyboard.press('Tab');
  await waitForFocus(page, confirm);
  await page.keyboard.press('Enter');
}

test('a lost cancellation response keeps the same action ready to retrieve the result', { timeout: 25_000 }, async (t) => {
  const { page, bookings: [booking] } = await newHistory(t);
  const row = bookingRow(booking.id);
  const trigger = row + ' .cancel-booking';
  const requests = [];
  let original;
  let replay;
  await page.route(cancellationUrl, async (route) => {
    requests.push({ method: route.request().method(), url: route.request().url() });
    const response = await route.fetch();
    if (requests.length === 1) {
      original = await response.json();
      await route.abort();
      return;
    }
    replay = await response.json();
    await route.fulfill({ response });
  });

  await confirmCancellation(page, booking.id);
  await page.locator('#account-status').filter({ hasText: 'We couldn’t confirm your cancellation' }).waitFor();
  await waitForFocus(page, trigger);
  assert.equal(await page.locator(trigger).getAttribute('aria-disabled'), 'false');
  assert.equal(original.id, booking.id);

  await confirmCancellation(page, booking.id);
  await waitForFocus(page, row + ' h3');
  assert.deepEqual(requests, [
    { method: 'PUT', url: new URL('/api/bookings/' + booking.id + '/cancellation', page.url()).href },
    { method: 'PUT', url: new URL('/api/bookings/' + booking.id + '/cancellation', page.url()).href },
  ]);
  assert.equal(replay.cancelledAt, original.cancelledAt);
  assert.equal(await page.locator(row + ' .booking-status').textContent(), 'Cancelled');
});

test('a pending cancellation guards other actions and respects the customer’s current focus', { timeout: 25_000 }, async (t) => {
  const { page, bookings: [booking, another] } = await newHistory(t);
  const row = bookingRow(booking.id);
  const otherAction = bookingRow(another.id) + ' .cancel-booking';
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  let requests = 0;
  await page.route(cancellationUrl, async (route) => {
    requests++;
    arrived.resolve();
    await release.promise;
    await route.continue();
  });

  try {
    await confirmCancellation(page, booking.id);
    await arrived.promise;
    await waitForFocus(page, row + ' .cancel-booking');
    assert.equal(await page.locator('#booking-history').getAttribute('aria-busy'), 'true');
    assert.equal(await page.locator(otherAction).getAttribute('aria-disabled'), 'true');
    await page.locator(otherAction).press('Enter');
    assert.equal(await page.locator('#cancel-dialog').isVisible(), false);
    assert.equal(requests, 1);
    release.resolve();
    await page.locator(row + ' .booking-status').filter({ hasText: 'Cancelled' }).waitFor();
    await waitForFocus(page, otherAction);
    assert.equal(await page.locator(otherAction).getAttribute('aria-disabled'), 'false');
    assert.equal(await page.locator('#booking-history').getAttribute('aria-busy'), 'false');
  } finally {
    release.resolve();
  }
});

test('an expired session returns keyboard focus to sign-in and hides the booking history', { timeout: 25_000 }, async (t) => {
  const { page, origin, bookings: [booking] } = await newHistory(t);
  await page.locator(bookingRow(booking.id)).waitFor();
  const signOut = await page.request.delete(origin + '/api/session');
  assert.equal(signOut.status(), 204);

  await confirmCancellation(page, booking.id);
  await waitForFocus(page, '#account-email');
  assert.equal(await page.locator('#history-panel').isVisible(), false);
  assert.equal(await page.locator('#booking-history li').count(), 0);
  assert.match(await page.locator('#account-announcement').textContent(), /Your session ended/);
});

test('a booking that started during review provides a focused history result', { timeout: 25_000 }, async (t) => {
  const { page, bookings: [booking] } = await newHistory(t);
  const row = bookingRow(booking.id);
  await page.route(cancellationUrl, (route) => route.fulfill({
    status: 409,
    json: { error: 'booking_started', message: 'This booking has already started and cannot be cancelled.' },
  }));

  await confirmCancellation(page, booking.id);
  await waitForFocus(page, row + ' h3');
  assert.equal(await page.locator(row + ' .cancel-booking').count(), 0);
  assert.equal(await page.locator(row + ' .booking-status').textContent(), 'Started');
  assert.match(await page.locator('#account-announcement').textContent(), /already started/);
});

test('cancellation moves a reservation from current bookings to the cancelled view', { timeout: 25_000 }, async (t) => {
  const { page, bookings: [booking, another] } = await newHistory(t, { width: 320 });
  const view = page.getByLabel('Show bookings');
  await view.selectOption('active');
  const cancelled = bookingRow(booking.id);
  await page.locator(cancelled).waitFor();
  await page.getByRole('status').filter({ hasText: 'Booking history updated.' }).waitFor();

  await confirmCancellation(page, booking.id);
  await waitForFocus(page, '#history-title');
  await page.locator(cancelled).waitFor({ state: 'detached' });
  assert.equal(await page.locator(bookingRow(another.id)).isVisible(), true);
  assert.match(await page.locator('#account-announcement').textContent(), /Find it under Cancelled/);

  await view.selectOption('cancelled');
  await page.locator(cancelled + ' .booking-status').filter({ hasText: 'Cancelled' }).waitFor();
  assert.equal(await page.locator('#booking-reference-' + booking.id).textContent(), 'Reference ' + booking.id);
  assert.equal(await page.locator('#booking-history li').count(), 1);
  assert.equal(await page.locator(cancelled + ' .cancel-booking').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
});

test('loading another history page keeps the list and focuses the first new receipt', { timeout: 25_000 }, async (t) => {
  const { page, bookings } = await newHistory(t, { width: 320, bookingCount: 22 });
  const list = page.locator('#booking-history li');
  const more = page.getByRole('button', { name: 'Load more bookings' });
  await more.waitFor();
  assert.equal(await list.count(), 20);
  await more.press('Enter');
  await waitForFocus(page, '#booking-history li:nth-child(21) h3');
  assert.equal(await list.count(), 22);
  assert.equal(await more.isVisible(), false);
  const ids = await list.evaluateAll((rows) => rows.map((row) => row.dataset.bookingId));
  assert.deepEqual(ids.sort(), bookings.map(({ id }) => id).sort());
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
});

test('a newer history view wins when an earlier request is slow', { timeout: 25_000 }, async (t) => {
  const { page, bookings: [booking] } = await newHistory(t);
  await page.locator(bookingRow(booking.id)).waitFor();
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  const finished = Promise.withResolvers();
  await page.route(/\/api\/bookings\?view=active$/, async (route) => {
    const response = await route.fetch();
    arrived.resolve();
    try {
      await release.promise;
      await route.fulfill({ response });
    } finally {
      finished.resolve();
    }
  });

  const view = page.getByLabel('Show bookings');
  try {
    await view.focus();
    await view.selectOption('active');
    await arrived.promise;
    await view.selectOption('past');
    const empty = page.locator('#history-empty').filter({ hasText: 'You don’t have any past bookings.' });
    await empty.waitFor();
    release.resolve();
    await finished.promise;
    await waitForFocus(page, '#history-view');
    assert.equal(await view.inputValue(), 'past');
    assert.equal(await page.locator('#booking-history li').count(), 0);
  } finally {
    release.resolve();
  }
});
