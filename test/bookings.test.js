import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('one slot has exactly one owner across two server processes', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([fixture.start(), fixture.start()]);
  const { slots } = await availability(first.url);
  const [contested, ...otherSlots] = slots.filter((slot) => slot.available);

  const attempts = await Promise.all(Array.from({ length: 30 }, (_, index) => (
    reserve(index % 2 === 0 ? first.url : second.url, contested.id, `Customer ${index}`)
  )));
  const successes = attempts.filter(({ status }) => status === 201);
  const conflicts = attempts.filter(({ status }) => status === 409);
  assert.equal(successes.length, 1);
  assert.equal(conflicts.length, 29);
  assert.ok(conflicts.every(({ body }) => body.error === 'slot_taken'));
  assert.equal(successes[0].body.slotId, contested.id);

  const [another, third] = otherSlots;
  const otherResults = await Promise.all([
    reserve(first.url, another.id, 'Customer A'),
    reserve(second.url, third.id, 'Customer B'),
  ]);
  assert.deepEqual(otherResults.map(({ status }) => status), [201, 201]);

  await Promise.all([first.stop(), second.stop()]);
  const restarted = await fixture.start();
  const restored = await availability(restarted.url);
  assert.equal(restored.slots.find(({ id }) => id === contested.id).available, false);
  assert.equal((await reserve(restarted.url, contested.id, 'Another customer')).status, 409);

  const database = new DatabaseSync(fixture.path, { readOnly: true });
  try {
    const rows = database.prepare('SELECT id FROM bookings WHERE slot_id = ?').all(contested.id);
    assert.deepEqual(rows.map(({ id }) => id), [successes[0].body.id]);
  } finally {
    database.close();
  }
});

test('booking requests return clear validation and stale inventory responses', { timeout: 15_000 }, async (t) => {
  const fixture = await createFixture(t);
  const { url } = await fixture.start();
  assert.equal((await fetch(url)).status, 200);
  assert.equal((await fetch(`${url}/app.js`)).status, 200);
  assert.equal((await fetch(`${url}/styles.css`)).status, 200);
  assert.equal((await fetch(`${url}/api/bookings`)).status, 405);
  assert.equal((await reserve(url, 'unknown', 'Customer')).status, 404);
  assert.equal((await reserve(url, 'unknown', '  ')).status, 400);

  const invalidJson = await post(url, '{"slotId":');
  assert.equal(invalidJson.status, 400);
  assert.equal((await invalidJson.json()).error, 'invalid_json');
  assert.equal((await post(url, 'a'.repeat(5000))).status, 413);
  assert.equal((await post(url, '{}', 'text/plain')).status, 415);

  const database = new DatabaseSync(fixture.path);
  try {
    database.prepare('INSERT INTO slots VALUES (?, ?, ?, ?)')
      .run('elapsed', 'lotus', '2000-01-01T00:00:00.000Z', '2000-01-01T01:00:00.000Z');
  } finally {
    database.close();
  }
  const expired = await reserve(url, 'elapsed', 'Customer');
  assert.equal(expired.status, 409);
  assert.equal(expired.body.error, 'slot_elapsed');
});

async function createFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-'));
  const path = join(directory, 'bookings.sqlite');
  const cleanup = [];
  t.after(async () => {
    try {
      await Promise.all(cleanup.map((stop) => stop()));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  return { path, start: () => startServer(path, cleanup) };
}

async function startServer(path, cleanup) {
  const serverPath = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', SYNCSLOT_DB: path },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
  cleanup.push(stop);

  const [line] = await Promise.race([
    once(output, 'line'),
    exited.then(([code]) => { throw new Error(`SyncSlot exited (${code}): ${stderr}`); }),
  ]);
  const url = line.match(/^SyncSlot listening at (http:\/\/127\.0\.0\.1:\d+)$/)?.[1];
  assert.ok(url, 'SyncSlot announced its listening port');
  return { url, stop };
}

async function availability(url) {
  const response = await fetch(`${url}/api/availability`);
  assert.equal(response.status, 200);
  return response.json();
}

async function reserve(url, slotId, name) {
  const response = await post(url, JSON.stringify({ slotId, name }));
  return { status: response.status, body: await response.json() };
}

function post(url, body, contentType = 'application/json') {
  return fetch(`${url}/api/bookings`, {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body,
  });
}
