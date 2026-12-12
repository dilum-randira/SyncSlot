import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isMailAddress } from '../src/mail-message.js';
import { createResendDelivery } from '../src/mail-resend.js';

const configuration = {
  publicUrl: 'https://bookings.example.test',
  from: 'accounts@mail.example.test',
  apiKey: 're_test_key',
};
const fixture = {
  email: 'customer+rooms@example.test',
  token: 'a'.repeat(64),
  expiresAt: Date.parse('2026-12-13T03:30:00Z'),
};

test('account mail accepts a single mailbox and rejects address lists and display names', () => {
  assert.equal(isMailAddress(fixture.email), true);
  for (const invalid of [
    'first,second@example.test', 'SyncSlot <accounts@example.test>', 'first..second@example.test',
    'first@-example.test', 'first@example.test\n', 'first@example.test@another.test',
  ]) {
    assert.equal(isMailAddress(invalid), false, invalid);
  }
});

test('Resend receives the intended account links and retries with the same body and idempotency key', async () => {
  const attempts = [];
  const deliver = createResendDelivery(configuration, {
    request: async (url, options) => {
      attempts.push({ url, ...options });
      return attempts.length === 1
        ? new Response('busy', { status: 429, headers: { 'Retry-After': '0' } })
        : Response.json({ id: 'fixture-id' });
    },
  });
  await deliver({ ...fixture, purpose: 'verify' });
  await deliver({ ...fixture, purpose: 'reset' });
  assert.equal(attempts.length, 3);
  const [first, retry, reset] = attempts;
  for (const attempt of attempts) {
    assert.equal(attempt.url, 'https://api.resend.com/emails');
    assert.equal(attempt.method, 'POST');
    assert.equal(attempt.redirect, 'manual');
    assert.equal(attempt.headers.Authorization, 'Bearer re_test_key');
    assert.equal(attempt.headers['Content-Type'], 'application/json');
    assert.ok(attempt.signal instanceof AbortSignal);
  }
  assert.equal(first.headers['Idempotency-Key'], retry.headers['Idempotency-Key']);
  assert.equal(first.body, retry.body);
  assert.notEqual(first.headers['Idempotency-Key'], reset.headers['Idempotency-Key']);

  for (const [attempt, path, purpose, subject] of [
    [first, '/account', 'verify', 'Verify your SyncSlot email'],
    [reset, '/reset', 'reset', 'Reset your SyncSlot password'],
  ]) {
    const body = JSON.parse(attempt.body);
    assert.equal(body.from, configuration.from);
    assert.deepEqual(body.to, [fixture.email]);
    assert.equal(body.subject, subject);
    assert.ok(body.text.includes(`\n${configuration.publicUrl}${path}#${purpose}=${fixture.token}\n`));
    assert.match(body.text, /2026-12-13T03:30:00\.000Z/);
  }
});

test('permanent failures and longer provider rate limits never retry or expose provider content', async () => {
  for (const status of [307, 401, 429]) {
    let sends = 0;
    const deliver = createResendDelivery(configuration, {
      request: async () => {
        sends++;
        return new Response('sensitive provider payload', {
          status, headers: { 'Retry-After': '30', Location: 'https://untrusted.example.test/' },
        });
      },
    });
    await assert.rejects(deliver({ ...fixture, purpose: 'reset' }), {
      message: `Resend delivery failed (HTTP ${status}).`,
    });
    assert.equal(sends, 1);
  }
});

test('network errors retry once and malformed addresses never reach the mail provider', async () => {
  let sends = 0;
  const deliver = createResendDelivery(configuration, {
    request: async () => {
      sends++;
      throw new Error('sensitive network details');
    },
  });
  await assert.rejects(deliver({ ...fixture, purpose: 'reset', email: 'a,b@example.test' }), /single recipient/);
  assert.equal(sends, 0);
  await assert.rejects(deliver({ ...fixture, purpose: 'reset' }), {
    message: 'Resend delivery failed (network request).',
  });
  assert.equal(sends, 2);
});
