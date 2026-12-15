import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('production settings deliver both account links and keep reset requests independent of mail latency', { timeout: 25_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-resend-test-'));
  const messages = [];
  const resetArrived = Promise.withResolvers();
  const releaseReset = Promise.withResolvers();
  let resetSent = false;
  const mail = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const message = { body, url: request.url, headers: request.headers };
    messages.push(message);
    if (body.subject === 'Reset your SyncSlot password') {
      resetArrived.resolve(message);
      await releaseReset.promise;
      resetSent = true;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":"test-mail-id"}');
  });
  mail.listen(0, '127.0.0.1');
  await once(mail, 'listening');
  const provider = `http://127.0.0.1:${mail.address().port}`;
  const testTransport = Buffer.from(`
    const request = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      if (url !== 'https://api.resend.com/emails') throw new Error('Unexpected outbound URL');
      // The stub controls when delivery finishes. Production fetch keeps its own deadline.
      return request(${JSON.stringify(provider + '/emails')}, { ...options, signal: undefined });
    };
  `).toString('base64');
  const entrypoint = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const publicUrl = 'https://bookings.example.test';
  const child = spawn(process.execPath, ['--import', `data:text/javascript;base64,${testTransport}`, entrypoint], {
    env: {
      ...process.env,
      HOST: '127.0.0.1', PORT: '0', SYNCSLOT_DB: join(directory, 'db.sqlite'),
      SYNCSLOT_DEMO_DATA: '0', SYNCSLOT_SECURE_COOKIES: '1', SYNCSLOT_PUBLIC_URL: publicUrl,
      SYNCSLOT_MAIL_OUTBOX: undefined, SYNCSLOT_RESEND_API_KEY: 're_test_transport',
      SYNCSLOT_MAIL_FROM: 'security@mail.example.test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  const log = createInterface({ input: child.stdout });
  let diagnostics = '';
  child.stderr.on('data', (chunk) => { diagnostics += chunk; });
  t.after(async () => {
    releaseReset.resolve();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    mail.closeAllConnections();
    await new Promise((resolve) => mail.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });

  const [started] = await Promise.race([
    once(log, 'line'),
    exited.then(([code]) => { throw new Error(`SyncSlot exited early (${code}): ${diagnostics}`); }),
  ]);
  const origin = started.match(/SyncSlot listening at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  assert.ok(origin);

  async function request(path, method, body, cookie) {
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    const response = await fetch(origin + path, {
      method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8_000),
    });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('Set-Cookie') };
  }
  function deliveredToken(message, path, key, email) {
    assert.equal(message.url, '/emails');
    assert.equal(message.headers.authorization, 'Bearer re_test_transport');
    assert.ok(message.headers['idempotency-key']);
    assert.deepEqual(message.body.to, [email]);
    assert.equal(message.body.from, 'security@mail.example.test');
    const link = new URL(message.body.text.split('\n\n')[1]);
    assert.equal(link.origin, publicUrl);
    assert.equal(link.pathname, path);
    assert.equal(link.search, '');
    const token = new URLSearchParams(link.hash.slice(1)).get(key);
    assert.match(token, /^[0-9a-f]{64}$/);
    return token;
  }

  const email = 'verified+prod@example.test';
  const credentials = { email, name: 'Production test', password: 'the original test password' };
  const invalid = await request('/api/account', 'POST', { ...credentials, email: 'first,second@example.test' });
  assert.equal(invalid.status, 400);
  assert.equal(messages.length, 0);
  const account = await request('/api/account', 'POST', credentials);
  assert.equal(account.status, 201);
  assert.match(account.cookie, /; Secure/);
  const cookie = account.cookie.split(';')[0];

  const verify = '/api/account/email-verification';
  assert.equal((await request(verify, 'POST', {}, cookie)).status, 202);
  const verifyToken = deliveredToken(messages[0], '/account', 'verify', email);
  assert.equal((await request(verify, 'PUT', { token: verifyToken }, cookie)).status, 200);

  const reset = '/api/account/password-reset';
  const [known, unknown] = await Promise.all([
    request(reset, 'POST', { email }),
    request(reset, 'POST', { email: 'unknown@example.test' }),
  ]);
  assert.deepEqual(known, { status: 202, body: { status: 'accepted' }, cookie: null });
  assert.deepEqual(known, unknown);
  const resetMessage = await resetArrived.promise;
  assert.equal(resetSent, false);
  const resetToken = deliveredToken(resetMessage, '/reset', 'reset', email);
  assert.equal(messages.length, 2);

  const newPassword = 'the replacement test password';
  assert.equal((await request(reset, 'PUT', { token: resetToken, password: newPassword })).status, 200);
  assert.equal((await request('/api/bookings', 'GET', undefined, cookie)).status, 401);
  assert.equal((await request('/api/session', 'POST', { email, password: newPassword })).status, 200);

  const stopping = once(log, 'line');
  child.kill('SIGTERM');
  assert.deepEqual(await stopping, ['SyncSlot is shutting down.']);
  assert.equal(child.exitCode, null);
  releaseReset.resolve();
  assert.deepEqual(await exited, [0, null]);
  assert.equal(resetSent, true);
  assert.equal(messages.length, 2);
  assert.doesNotMatch(diagnostics, new RegExp(`re_test_transport|${verifyToken}|${resetToken}`));
});
