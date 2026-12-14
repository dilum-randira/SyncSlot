import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function enroll(staging, request, credentials) {
  const account = await request('/api/account', { method: 'POST', body: credentials });
  assert.equal(account.status, 201);
  const cookie = account.headers['set-cookie'][0];
  assert.match(cookie, /; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
  const headers = { Cookie: cookie.split(';', 1)[0] };
  const path = '/api/account/email-verification';
  assert.equal((await request(path, { method: 'POST', body: {}, headers })).status, 202);
  const token = await readToken(staging, credentials.email, '/account', 'verify');
  assert.equal((await request(path, { method: 'PUT', body: { token }, headers })).status, 200);
  return headers;
}

export async function readToken(staging, email, path, purpose) {
  for (const file of await readdir(staging.outbox)) {
    const message = JSON.parse(await readFile(join(staging.outbox, file), 'utf8'));
    const link = new URL(message.link);
    if (message.to !== email || link.pathname !== path) continue;
    assert.equal(link.origin, staging.publicUrl);
    const token = new URLSearchParams(link.hash.slice(1)).get(purpose);
    assert.match(token, /^[0-9a-f]{64}$/);
    return token;
  }
  assert.fail(`No ${purpose} message in the staging outbox.`);
}
