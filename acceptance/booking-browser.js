import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { createApp } from '../src/server.js';

let browser;
const roomName = 'Conference room ' + 'A'.repeat(70);
const firstSlot = '#slots [data-id="slot-0"]';
const secondSlot = '#slots [data-id="slot-1"]';
const submit = '#submit';

before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
});

after(async () => {
  await browser?.close();
});

async function newBookingPage(t, width = 390) {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-booking-browser-'));
  const path = join(directory, 'browser.sqlite');
  const server = await createApp(path, { demoData: false, secureCookies: false });
  let context;
  t.after(async () => {
    await context?.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  const database = new DatabaseSync(path);
  try {
    database.prepare('INSERT INTO rooms (id, name, location, capacity) VALUES (?, ?, ?, ?)')
      .run('booking-room', roomName, 'First floor', 5);
    const nextDay = new Date(Date.now() + 2 * 86_400_000);
    nextDay.setUTCHours(6, 0, 0, 0);
    const insert = database.prepare('INSERT INTO slots (id, room_id, starts_at, ends_at) VALUES (?, ?, ?, ?)');
    for (const index of [0, 1, 2]) {
      const startsAt = new Date(nextDay.getTime() + index * 3_600_000);
      const endsAt = new Date(startsAt.getTime() + 3_600_000);
      insert.run('slot-' + index, 'booking-room', startsAt.toISOString(), endsAt.toISOString());
    }
  } finally {
    database.close();
  }

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  context = await browser.newContext({ viewport: { width, height: 844 } });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  return { page, origin };
}

async function waitForFocus(page, selector) {
  await page.waitForFunction((target) => document.activeElement?.matches(target), selector, { timeout: 5_000 });
}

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
  await page.route('**/api/bookings', async (route) => {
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
  await page.route('**/api/bookings', async (route) => {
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
