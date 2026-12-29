import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newBookingPage, waitForFocus } from './browser-fixture.js';

const firstSlot = '#slots [data-id="slot-0"]';
const secondSlot = '#slots [data-id="slot-1"]';
const submit = '#submit';

async function selectFirstSlot(page, origin, name) {
  await page.goto(origin);
  await page.locator(firstSlot).press('Enter');
  await waitForFocus(page, '#customer-name');
  await page.locator('#customer-name').fill(name);
}

test('keyboard users can reach the form, correct a name and reach their receipt at 320px', { timeout: 20_000 }, async (t) => {
  const { page, origin } = await newBookingPage(t, 320);
  await page.goto(origin);
  await page.locator(firstSlot).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  assert.match(await page.locator(firstSlot).getAttribute('aria-label'), /11:30–12:30, Conference room/);
  assert.match(await page.locator('#availability-announcement').textContent(), /3 available times/);

  await page.keyboard.press('Tab');
  await waitForFocus(page, '.skip-link');
  await page.keyboard.press('Enter');
  await waitForFocus(page, '#booking');
  await page.keyboard.press('Tab');
  await waitForFocus(page, '#room-filter');
  await page.keyboard.press('Tab');
  await waitForFocus(page, '.date-button');
  await page.keyboard.press('Tab');
  await waitForFocus(page, firstSlot);
  await page.keyboard.press('Enter');
  await waitForFocus(page, '#customer-name');

  await page.keyboard.press('Shift+Tab');
  await waitForFocus(page, '#change-time');
  await page.keyboard.press('Enter');
  await waitForFocus(page, firstSlot);
  await page.keyboard.press('Enter');

  const name = page.locator('#customer-name');
  await name.fill('   ');
  await page.keyboard.press('Tab');
  await waitForFocus(page, submit);
  await page.keyboard.press('Enter');
  await waitForFocus(page, '#customer-name');
  assert.equal(await name.getAttribute('aria-invalid'), 'true');
  assert.ok(await page.locator('#name-error').isVisible());

  await name.fill('Keyboard guest');
  assert.equal(await name.getAttribute('aria-invalid'), null);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await waitForFocus(page, '#receipt');
  assert.match(await page.locator('#booking-id').textContent(), /^[a-f0-9-]{36}$/);
  assert.match(await page.locator('#booking-announcement').textContent(), /^Booked Conference room/);
});

test('a lost confirmation puts focus on Retry booking and replays the same request', { timeout: 20_000 }, async (t) => {
  const { page, origin } = await newBookingPage(t);
  const attempts = [];
  let booked;
  await page.route('**/api/bookings/submit', async (route) => {
    const request = route.request();
    attempts.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() });
    if (attempts.length === 1) {
      const original = await route.fetch();
      booked = await original.json();
      await route.abort();
    } else {
      await route.continue();
    }
  });

  await selectFirstSlot(page, origin, 'Retry guest');
  await page.locator(submit).press('Enter');
  await waitForFocus(page, '#retry-booking');
  assert.match(await page.locator('#booking-announcement').textContent(), /Retry to get the result/);
  assert.equal(await page.locator(secondSlot).getAttribute('aria-disabled'), 'true');
  await page.keyboard.press('Enter');
  await waitForFocus(page, '#receipt');
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal(await page.locator('#booking-id').textContent(), booked.id);
});

test('a guest can recover a saved receipt after reload while availability is offline', { timeout: 25_000 }, async (t) => {
  const { page, origin } = await newBookingPage(t);
  const attempts = [];
  let booked;
  await page.route('**/api/bookings/submit', async (route) => {
    const request = route.request();
    attempts.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() });
    if (attempts.length === 1) {
      const stored = await page.evaluate(() => JSON.parse(sessionStorage.getItem('syncslot.pending-booking')));
      assert.equal(stored.key, attempts[0].key);
      assert.equal(stored.owner, null);
      const original = await route.fetch();
      assert.equal(original.status(), 201);
      booked = await original.json();
      await route.abort();
    } else {
      await route.continue();
    }
  });

  await selectFirstSlot(page, origin, 'Reload guest');
  await page.locator(submit).press('Enter');
  await waitForFocus(page, '#retry-booking');
  await page.route('**/api/availability', (route) => route.abort(), { times: 1 });
  await page.reload();
  await page.locator('#reload').waitFor();
  assert.equal(attempts.length, 1);
  assert.match(await page.locator('#booking-announcement').textContent(), /saved booking attempt/);
  await page.locator('#retry-booking').press('Enter');
  await waitForFocus(page, '#receipt');
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal(await page.locator('#booking-id').textContent(), booked.id);
  await page.reload();
  assert.equal(await page.locator('#retry-booking').isVisible(), false);
});

test('a saved attempt waits for its original account when the session changes', { timeout: 25_000 }, async (t) => {
  const { page, origin } = await newBookingPage(t);
  const original = { email: 'original-retry@example.test', name: 'Original retry', password: 'a long acceptance password' };
  const other = { ...original, email: 'other-retry@example.test', name: 'Other retry' };
  const create = (data) => page.request.post(origin + '/api/account', { data });
  assert.equal((await create(original)).status(), 201);
  await page.route('**/api/bookings/submit', (route) => route.abort(), { times: 1 });
  await selectFirstSlot(page, origin, original.name);
  await page.locator(submit).press('Enter');
  await waitForFocus(page, '#retry-booking');
  assert.equal((await page.request.delete(origin + '/api/session')).status(), 204);
  assert.equal((await create(other)).status(), 201);
  await page.reload();
  await page.locator('#retry-booking').press('Enter');
  await page.locator('#booking-message').filter({ hasText: 'Sign in to the original account' }).waitFor();
  const otherHistory = await page.request.get(origin + '/api/bookings');
  assert.deepEqual((await otherHistory.json()).bookings, []);
  assert.equal(await page.locator('#retry-booking').isVisible(), true);

  const login = await page.request.post(origin + '/api/session', { data: original });
  assert.equal(login.status(), 200);
  await page.locator('#retry-booking').press('Enter');
  await waitForFocus(page, '#receipt');
  const reference = await page.locator('#booking-id').textContent();
  const originalHistory = await page.request.get(origin + '/api/bookings');
  assert.deepEqual((await originalHistory.json()).bookings.map(({ id }) => id), [reference]);
});

test('forgetting a saved retry releases the local booking controls without sending a request', { timeout: 20_000 }, async (t) => {
  const { page, origin } = await newBookingPage(t);
  let submissions = 0;
  await page.route('**/api/bookings/submit', (route) => {
    submissions++;
    return route.abort();
  });
  await selectFirstSlot(page, origin, 'Forget guest');
  await page.locator(submit).press('Enter');
  await waitForFocus(page, '#retry-booking');
  await page.reload();
  await page.locator('#forget-retry').press('Enter');
  await waitForFocus(page, '#booking-message');
  assert.equal(submissions, 1);
  assert.equal(await page.locator(firstSlot).getAttribute('aria-disabled'), 'false');
  await page.reload();
  assert.equal(await page.locator('#retry-booking').isVisible(), false);
});

test('a stale slot moves keyboard focus to another available time after refreshing', { timeout: 20_000 }, async (t) => {
  const { page, origin } = await newBookingPage(t);
  await selectFirstSlot(page, origin, 'Second guest');
  const booked = await fetch(origin + '/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slotId: 'slot-0', name: 'First guest' }),
  });
  assert.equal(booked.status, 201);

  await page.locator(submit).press('Enter');
  await waitForFocus(page, secondSlot);
  assert.ok(await page.locator(firstSlot).isDisabled());
  assert.match(await page.locator(firstSlot).getAttribute('aria-label'), /booked$/);
  assert.match(await page.locator('#booking-announcement').textContent(), /Someone just booked/);
  assert.equal(await page.locator('#customer-name').inputValue(), 'Second guest');
});

test('confirmation keeps focus on the room filter when the customer moves there while waiting', { timeout: 20_000 }, async (t) => {
  const { page, origin } = await newBookingPage(t);
  await selectFirstSlot(page, origin, 'Browsing guest');
  const received = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route('**/api/bookings/submit', async (route) => {
    received.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await page.locator(submit).press('Enter');
    await received.promise;
    assert.equal(await page.locator(submit).getAttribute('aria-disabled'), 'true');
    await page.locator('#room-filter').focus();
    release.resolve();
    await page.locator('#receipt').waitFor();
    await waitForFocus(page, '#room-filter');
  } finally {
    release.resolve();
  }
});

test('retrying availability returns focus to the schedule when the server responds', { timeout: 20_000 }, async (t) => {
  const { page, origin } = await newBookingPage(t);
  await page.route('**/api/availability', (route) => route.abort(), { times: 1 });
  await page.goto(origin);
  const reload = page.getByRole('button', { name: 'Reload availability' });
  await reload.waitFor();
  assert.match(await page.locator('#availability-announcement').textContent(), /could not be refreshed/);
  await reload.press('Enter');
  await waitForFocus(page, firstSlot);
});

test('a taken time stays unavailable when refreshing fails', { timeout: 20_000 }, async (t) => {
  const { page, origin } = await newBookingPage(t);
  await selectFirstSlot(page, origin, 'Waiting guest');
  const previous = await page.request.post(origin + '/api/bookings', {
    data: { slotId: 'slot-0', name: 'Earlier guest' },
  });
  assert.equal(previous.status(), 201);
  await page.route('**/api/availability', (route) => route.fulfill({ status: 503, body: '' }), { times: 1 });

  await page.locator(submit).press('Enter');
  await page.getByRole('button', { name: 'Reload availability' }).waitFor();
  await waitForFocus(page, secondSlot);
  assert.ok(await page.locator(firstSlot).isDisabled());
  assert.match(await page.locator('#booking-announcement').textContent(), /Someone just booked/);
  assert.match(await page.locator('#availability-announcement').textContent(), /could not be refreshed/);
});

test('a slow refresh cannot block the next booking or restore older availability', { timeout: 20_000 }, async (t) => {
  const { page, origin } = await newBookingPage(t);
  await selectFirstSlot(page, origin, 'First reservation');
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const completed = Promise.withResolvers();
  await page.route('**/api/availability', async (route) => {
    try {
      const snapshot = await route.fetch();
      held.resolve(route.request());
      await release.promise;
      await route.fulfill({ response: snapshot });
    } catch (error) {
      held.reject(error);
    } finally {
      completed.resolve();
    }
  }, { times: 1 });

  try {
    await page.locator(submit).press('Enter');
    await waitForFocus(page, '#receipt');
    const slowRequest = await held.promise;
    const cancelled = page.waitForEvent('requestfailed', (request) => request === slowRequest);
    const firstReference = await page.locator('#booking-id').textContent();
    assert.ok(await page.locator(firstSlot).isDisabled());
    assert.equal(await page.locator(secondSlot).getAttribute('aria-disabled'), 'false');

    await page.locator(secondSlot).press('Enter');
    await page.locator('#customer-name').fill('Second reservation');
    await page.locator(submit).press('Enter');
    await waitForFocus(page, '#receipt');
    assert.notEqual(await page.locator('#booking-id').textContent(), firstReference);
    await cancelled;
    release.resolve();
    await completed.promise;
    assert.ok(await page.locator(firstSlot).isDisabled());
    assert.ok(await page.locator(secondSlot).isDisabled());
    assert.equal(await page.locator('#availability-error').isVisible(), false);
  } finally {
    release.resolve();
  }
});

test('an availability deadline exposes a keyboard retry when the server stalls', { timeout: 20_000 }, async (t) => {
  const { page, origin } = await newBookingPage(t);
  const release = Promise.withResolvers();
  await page.route('**/api/availability', async (route) => {
    await release.promise;
    await route.abort().catch(() => {});
  }, { times: 1 });
  try {
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    const reload = page.getByRole('button', { name: 'Reload availability' });
    await reload.waitFor({ timeout: 12_000 });
    assert.match(await page.locator('#availability-announcement').textContent(), /could not be refreshed/);
    await reload.press('Enter');
    await waitForFocus(page, firstSlot);
    assert.equal(await reload.isVisible(), false);
  } finally {
    release.resolve();
  }
});
