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
});
