import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before } from 'node:test';
import { chromium } from 'playwright';
import { createApp } from '../src/server.js';

let browser;
const roomName = 'Conference room ' + 'A'.repeat(70);

before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
});

after(async () => {
  await browser?.close();
});

export async function newBookingPage(t, width = 390, { mail = false, slotCount = 3 } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-booking-browser-'));
  const path = join(directory, 'browser.sqlite');
  const messages = [];
  const server = await createApp(path, {
    demoData: false,
    secureCookies: false,
    deliverAccountMessage: mail ? (message) => messages.push(message) : undefined,
  });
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
    for (let index = 0; index < slotCount; index++) {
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
  return { page, origin, messages, databasePath: path };
}

export async function waitForFocus(page, selector) {
  await page.waitForFunction((target) => document.activeElement?.matches(target), selector, { timeout: 5_000 });
}
