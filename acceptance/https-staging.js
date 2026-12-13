import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startStaging } from './staging-fixture.js';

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
});
