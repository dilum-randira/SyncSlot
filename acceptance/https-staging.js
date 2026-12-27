import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { enroll, readToken } from './account-fixture.js';
import { stagingRoot, startStaging } from './staging-fixture.js';

test('SyncSlot HTTPS staging', { timeout: 25_000 }, async (t) => {
  const staging = await startStaging(t);

  await t.test('serves the app over TLS and redirects HTTP to its configured origin', async () => {
    const redirects = await staging.redirect('/account?next=bookings');
    assert.equal(redirects.status, 308);
    assert.equal(redirects.headers.location, staging.publicUrl + '/account?next=bookings');

    const health = await staging.request('/healthz');
    assert.equal(health.status, 200);
    assert.deepEqual(health.body, { status: 'ok' });
    const ready = await staging.request('/readyz');
    assert.equal(ready.status, 200);
    assert.deepEqual(ready.body, { status: 'ready' });
    const homepage = await staging.request('/');
    assert.equal(homepage.status, 200);
    assert.match(homepage.body, /<title>.*SyncSlot/);
    assert.equal(homepage.headers['cache-control'], 'no-store');
    assert.match(homepage.headers['content-security-policy'], /frame-ancestors 'none'/);
  });

  await t.test('the host check requires TLS trust and confirms the redirect and both workers', async () => {
    const report = await staging.deploymentCheck();
    assert.equal(report.origin, staging.publicUrl);
    assert.deepEqual(report.checks.slice(0, 5).map(({ status, passed }) => [status, passed]),
      [[308, true], [200, true], [200, true], [200, true], [200, true]]);
    assert.deepEqual(report.checks[5], { name: 'shared SQLite database', passed: true });
    const privateProbe = await staging.request('/internal/deployment-ready');
    assert.equal(privateProbe.status, 404);
    const route = (name) => report.checks.find((check) => check.name === name);
    assert.equal(route('public HTTPS availability').passed, true);
    assert.equal(route('worker readiness route is private').passed, true);
    assert.doesNotMatch(JSON.stringify(privateProbe.body), /databaseIdentity|revision|configuration/);
    await assert.rejects(staging.deploymentCheck({ trustCertificate: false }), (error) => {
      assert.equal(error.code, 1);
      const { checks } = JSON.parse(error.stdout);
      assert.deepEqual(checks.slice(0, 6).map(({ passed }) => passed), [true, false, false, true, true, true]);
      assert.equal(checks[1].error, 'DEPTH_ZERO_SELF_SIGNED_CERT');
      return true;
    });
  });

  await t.test('closes the HTTPS entry point during maintenance and reopens without a proxy restart', async () => {
    await staging.setMaintenance(true);
    try {
      const blocked = await staging.request('/api/bookings', { method: 'POST', body: {} });
      assert.equal(blocked.status, 503);
      assert.equal(blocked.body.error, 'maintenance');
      assert.equal(blocked.headers['retry-after'], '60');
      assert.equal(blocked.headers['cache-control'], 'no-store');
      assert.equal((await staging.request('/readyz')).status, 503);
      const workers = await staging.backendReadiness();
      assert.deepEqual(workers.map(({ status }) => status), [200, 200]);
      const gated = await staging.deploymentCheck({ maintenance: true });
      assert.deepEqual(gated.checks.filter(({ name }) => name === 'public HTTPS booking gated')
        .map(({ url, status, passed }) => [new URL(url).pathname, status, passed]), [
        ['/api/bookings', 503, true],
        ['/api/bookings/submit', 503, true],
      ]);
    } finally {
      await staging.setMaintenance(false);
    }
    assert.equal((await staging.request('/readyz')).status, 200);
    await assert.rejects(staging.deploymentCheck({ maintenance: true }), (error) => {
      const { checks } = JSON.parse(error.stdout);
      const routes = checks.filter(({ name }) => name === 'public HTTPS booking gated');
      assert.deepEqual(routes.map(({ status, passed }) => [status, passed]), [[400, false], [400, false]]);
      return true;
    });
  });

  await t.test('limits account writes per connection address while preserving application responses', async () => {
    const routes = [
      { path: '/api/account?source=staging', burst: 5 },
      { path: '/api/session', burst: 6 },
      { path: '/api/account/password-reset', burst: 6 },
    ];
    for (const { path, burst } of routes) {
      for (let attempt = 0; attempt < burst; attempt++) {
        const allowed = await staging.request(path, { method: 'POST', body: {} });
        assert.equal(allowed.status, 400, path);
      }

      const limited = await staging.request(path, {
        method: 'POST', body: {}, headers: { 'X-Forwarded-For': '192.0.2.1' },
      });
      assert.equal(limited.status, 429, path);
      assert.equal(limited.body.error, 'client_rate_limited', path);
      assert.equal(limited.headers['retry-after'], '6');
      assert.equal(limited.headers['cache-control'], 'no-store');
      const separateClient = await staging.request(path, {
        method: 'POST', body: {}, localAddress: '127.0.0.2',
      });
      assert.equal(separateClient.status, 400, path);
    }

    for (const [path, method] of [
      ['/api/account/email-verification', 'POST'],
      ['/api/account/email-verification', 'PUT'],
      ['/api/account/password-reset', 'PUT'],
    ]) {
      const limited = await staging.request(path, { method, body: {} });
      assert.equal(limited.body.error, 'client_rate_limited', method + ' ' + path);
    }
    assert.equal((await staging.request('/api/account')).status, 200);
    assert.equal((await staging.request('/api/session', { method: 'DELETE' })).status, 204);

    const large = await staging.request('/api/bookings', { method: 'POST', body: { name: 'a'.repeat(4096) } });
    assert.equal(large.status, 413);
    assert.equal(large.body.error, 'body_too_large');

    const credentials = { email: 'unknown@example.test', password: 'staging test password' };
    for (let attempt = 0; attempt < 5; attempt++) {
      const denied = await staging.request('/api/session', {
        method: 'POST', body: credentials, localAddress: '127.0.0.3',
      });
      assert.equal(denied.status, 401);
    }

    const appLimit = await staging.request('/api/session', {
      method: 'POST', body: credentials, localAddress: '127.0.0.4',
    });
    assert.equal(appLimit.status, 429);
    assert.equal(appLimit.body.error, 'sign_in_throttled');
    assert.ok(Number(appLimit.headers['retry-after']) > 6);
  });

  await t.test('verifies accounts, races one booking across both workers and manages the result', async (t) => {
    const password = 'a long staging password';
    const customerEmail = 'staging-customer@example.test';
    const operatorEmail = 'staging-operator@example.test';
    const request = (path, options) => staging.request(path, { localAddress: '127.0.0.10', ...options });

    const operator = await enroll(staging, request, { email: operatorEmail, name: 'Staging operator', password });
    const customer = await enroll(staging, request, { email: customerEmail, name: 'Staging customer', password });
    const operatorCli = join(stagingRoot, 'src/operator-cli.js');
    await promisify(execFile)(process.execPath, [operatorCli, 'grant', operatorEmail], {
      cwd: stagingRoot,
      env: { ...process.env, SYNCSLOT_DB: staging.databasePath },
    });
    const room = await request('/api/operator/rooms', {
      method: 'POST', headers: operator, body: { name: 'Staging meeting room', location: 'First floor', capacity: 6 },
    });
    assert.equal(room.status, 201);
    const startsAt = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 2 * 86_400_000).toISOString();
    const slot = await request(`/api/operator/rooms/${room.body.room.id}/slots`, {
      method: 'POST', headers: operator, body: { startsAt },
    });
    assert.equal(slot.status, 201);
    const { id: slotId } = slot.body.slot;
    const before = await request('/api/availability');
    assert.equal(before.body.slots.find(({ id }) => id === slotId).available, true);

    const bookings = '/api/bookings';
    const submit = bookings + '/submit';
    const context = await request(bookings + '/context', { headers: customer });
    assert.equal(context.status, 200);
    const book = (key, headers = customer) => request(submit, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': key },
      body: { slotId, name: 'Staging customer', bookingOwner: context.body.owner },
    });
    const wrongOwner = await book(randomUUID(), operator);
    assert.equal(wrongOwner.status, 409);
    assert.equal(wrongOwner.body.error, 'booking_owner_changed');
    const keys = Array.from({ length: 30 }, () => randomUUID());
    const results = await Promise.all(keys.map((key) => book(key)));
    const winner = results.findIndex(({ status }) => status === 201);
    assert.equal(results.filter(({ status }) => status === 201).length, 1);
    assert.equal(results.filter(({ status, body }) => status === 409 && body.error === 'slot_taken').length, 29);
    const receipt = results[winner].body;
    const log = (await readFile(staging.accessLog, 'utf8')).split('\n');
    for (const address of staging.addresses) {
      assert.ok(log.some((line) => line.startsWith('POST ' + submit + ' ') && line.endsWith(' ' + address)));
    }
    const database = new DatabaseSync(staging.databasePath, { readOnly: true });
    try {
      const owners = database.prepare('SELECT id FROM bookings WHERE slot_id = ? AND cancelled_at IS NULL').all(slotId);
      assert.deepEqual(owners.map(({ id }) => id), [receipt.id]);
    } finally {
      database.close();
    }
    t.diagnostic('30 simultaneous HTTPS requests reached both workers and produced 1 booking and 29 conflicts.');

    const replay = await book(keys[winner]);
    assert.equal(replay.status, 200);
    assert.equal(replay.headers['idempotency-replayed'], 'true');
    assert.deepEqual(replay.body, receipt);
    const cancelled = await request(`${bookings}/${receipt.id}/cancellation`, { method: 'PUT', headers: customer });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.id, receipt.id);
    assert.ok(Number.isFinite(Date.parse(cancelled.body.cancelledAt)));
    const cancelledReplay = await book(keys[winner]);
    assert.equal(cancelledReplay.status, 200);
    assert.equal(cancelledReplay.body.cancelledAt, cancelled.body.cancelledAt);
    const replacement = await book(randomUUID());
    assert.equal(replacement.status, 201);
    assert.notEqual(replacement.body.id, receipt.id);

    const lookup = '/api/operator/bookings/lookup';
    const oldReference = { reference: receipt.id };
    assert.equal((await request(lookup, { method: 'POST', headers: customer, body: oldReference })).status, 403);
    const oldResult = await request(lookup, { method: 'POST', headers: operator, body: oldReference });
    assert.equal(oldResult.status, 200);
    assert.equal(oldResult.body.booking.id, receipt.id);
    assert.equal(oldResult.body.booking.status, 'cancelled');
    const newResult = await request(lookup, { method: 'POST', headers: operator, body: { reference: replacement.body.id } });
    assert.equal(newResult.status, 200);
    assert.equal(newResult.body.booking.id, replacement.body.id);
    assert.equal(newResult.body.booking.status, 'upcoming');

    const reset = '/api/account/password-reset';
    assert.equal((await request(reset, { method: 'POST', body: { email: customerEmail } })).status, 202);
    const token = await readToken(staging, customerEmail, '/reset', 'reset');
    const newPassword = 'a different staging password';
    assert.equal((await request(reset, { method: 'PUT', body: { token, password: newPassword } })).status, 200);
    assert.equal((await request(bookings, { headers: customer })).status, 401);
    const signedIn = await request('/api/session', { method: 'POST', body: { email: customerEmail, password: newPassword } });
    assert.equal(signedIn.status, 200);
    const history = await request(bookings, {
      headers: { Cookie: signedIn.headers['set-cookie'][0].split(';', 1)[0] },
    });
    assert.equal(history.status, 200);
    const statuses = Object.fromEntries(history.body.bookings.map(({ id, status }) => [id, status]));
    assert.deepEqual(statuses, { [receipt.id]: 'cancelled', [replacement.body.id]: 'upcoming' });
  });
});

test('production host checks detect drift even when both workers are ready', { timeout: 25_000 }, async (t) => {
  const staging = await startStaging(t);
  await staging.setMaintenance(true);
  await staging.stopBackends();

  const providerEnvironment = {
    SYNCSLOT_MAIL_OUTBOX: undefined,
    SYNCSLOT_RESEND_API_KEY: 're_rehearsal_placeholder',
    SYNCSLOT_MAIL_FROM: 'accounts@example.test',
  };
  await staging.startRecoveredBackends(staging.databasePath, staging.databasePath, {
    firstEnvironment: providerEnvironment,
    secondEnvironment: {
      SYNCSLOT_SECURE_COOKIES: '0',
      SYNCSLOT_DEMO_DATA: '1',
      SYNCSLOT_PUBLIC_URL: 'https://other-origin.example.test',
    },
  });
  const options = { maintenance: true, production: true, database: staging.databasePath };
  const configurationChecks = ({ checks }) =>
    checks.filter(({ name }) => name === 'production worker configuration');
  await assert.rejects(staging.deploymentCheck(options), (error) => {
    assert.equal(error.code, 1);
    const output = JSON.parse(error.stdout);
    const configs = configurationChecks(output);
    assert.ok(output.checks.filter(({ name }) => name !== 'production worker configuration').every(({ passed }) => passed));
    assert.deepEqual(configs.map(({ passed, mismatches }) => [passed, mismatches]), [
      [true, []],
      [false, ['secureCookies', 'demoData', 'mailTransport', 'mailOrigin']],
    ]);
    assert.doesNotMatch(error.stdout, /re_rehearsal_placeholder|accounts@example.test|other-origin.example.test/);
    return true;
  });
  t.diagnostic('The production check rejected drift in one ready worker without logging mail settings.');

  await staging.stopBackends();
  await staging.startRecoveredBackends(staging.databasePath, staging.databasePath, {
    firstEnvironment: providerEnvironment,
    secondEnvironment: providerEnvironment,
  });
  const gated = await staging.deploymentCheck(options);
  assert.equal(configurationChecks(gated).length, 2);
  assert.ok(gated.checks.every(({ passed }) => passed));
  await staging.setMaintenance(false);
  const opened = await staging.deploymentCheck({ ...options, maintenance: false });
  assert.deepEqual(configurationChecks(opened), configurationChecks(gated));
  assert.ok(opened.checks.every(({ passed }) => passed));
});
