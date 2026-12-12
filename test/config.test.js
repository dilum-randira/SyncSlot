import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { defaultDatabasePath, readServerConfig } from '../src/config.js';

test('deployment settings retain local defaults and accept explicit overrides', () => {
  assert.deepEqual(readServerConfig({}), {
    host: '127.0.0.1',
    port: 3000,
    databasePath: defaultDatabasePath,
    secureCookies: false,
    demoData: true,
  });
  assert.deepEqual(readServerConfig({
    HOST: '::1', PORT: '0', SYNCSLOT_DB: 'data/live.sqlite',
    SYNCSLOT_SECURE_COOKIES: '1', SYNCSLOT_DEMO_DATA: '0',
  }), {
    host: '::1', port: 0, databasePath: resolve('data/live.sqlite'), secureCookies: true, demoData: false,
  });
  assert.throws(() => readServerConfig({ PORT: '65536' }), /PORT/);
  assert.throws(() => readServerConfig({ HOST: ' ' }), /HOST/);
  assert.throws(() => readServerConfig({ SYNCSLOT_DB: '' }), /SYNCSLOT_DB/);
  assert.throws(() => readServerConfig({ SYNCSLOT_SECURE_COOKIES: 'false' }), /SYNCSLOT_SECURE_COOKIES/);
});

test('invalid deployment settings stop the process before creating a database', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'syncslot-config-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const command = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const run = promisify(execFile);

  await assert.rejects(run(process.execPath, [command], {
    cwd,
    env: {
      ...process.env,
      HOST: '127.0.0.1', PORT: '0', SYNCSLOT_DB: 'live.sqlite',
      SYNCSLOT_SECURE_COOKIES: '0', SYNCSLOT_DEMO_DATA: 'yes',
      SYNCSLOT_MAIL_OUTBOX: undefined, SYNCSLOT_PUBLIC_URL: undefined,
      SYNCSLOT_RESEND_API_KEY: undefined, SYNCSLOT_MAIL_FROM: undefined,
    },
  }), (error) => error.code === 1 && /startup failed.*SYNCSLOT_DEMO_DATA/.test(error.stderr));
  assert.deepEqual(await readdir(cwd), []);
});

test('local verification links require a configured public origin', () => {
  assert.throws(() => readServerConfig({ SYNCSLOT_MAIL_OUTBOX: 'mail-outbox' }), /SYNCSLOT_PUBLIC_URL/);
  assert.throws(() => readServerConfig({
    SYNCSLOT_MAIL_OUTBOX: 'mail-outbox', SYNCSLOT_PUBLIC_URL: 'https://bookings.example.test/account',
  }), /SYNCSLOT_PUBLIC_URL/);
  assert.deepEqual(readServerConfig({
    SYNCSLOT_MAIL_OUTBOX: 'mail-outbox', SYNCSLOT_PUBLIC_URL: 'https://bookings.example.test/',
  }).mailOutbox, { directory: resolve('mail-outbox'), publicUrl: 'https://bookings.example.test' });
});

test('Resend requires a sender, secret, HTTPS account links and secure cookies', () => {
  const production = {
    SYNCSLOT_MAIL_FROM: 'accounts@mail.example.test',
    SYNCSLOT_RESEND_API_KEY: 're_fixture',
    SYNCSLOT_PUBLIC_URL: 'https://bookings.example.test/',
    SYNCSLOT_SECURE_COOKIES: '1',
  };
  assert.deepEqual(readServerConfig(production).resend, {
    from: 'accounts@mail.example.test', apiKey: 're_fixture', publicUrl: 'https://bookings.example.test',
  });
  for (const [setting, value, error] of [
    ['SYNCSLOT_MAIL_FROM', undefined, /SYNCSLOT_MAIL_FROM/],
    ['SYNCSLOT_MAIL_FROM', 'SyncSlot <accounts@example.test>', /single sender/],
    ['SYNCSLOT_RESEND_API_KEY', undefined, /SYNCSLOT_RESEND_API_KEY/],
    ['SYNCSLOT_RESEND_API_KEY', 're_fixture\nsecond header', /SYNCSLOT_RESEND_API_KEY/],
    ['SYNCSLOT_SECURE_COOKIES', '0', /SYNCSLOT_SECURE_COOKIES=1/],
    ['SYNCSLOT_PUBLIC_URL', 'http://bookings.example.test', /HTTPS/],
    ['SYNCSLOT_PUBLIC_URL', 'https://bookings.example.test/?preview=1', /origin/],
    ['SYNCSLOT_MAIL_OUTBOX', 'mail-outbox', /Choose either/],
  ]) {
    assert.throws(() => readServerConfig({ ...production, [setting]: value }), (failure) => {
      assert.match(failure.message, error);
      assert.doesNotMatch(failure.message, /re_fixture/);
      return true;
    });
  }
});
