import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderAccountMessage } from '../src/mail-message.js';
import { newBookingPage, waitForFocus } from './browser-fixture.js';

const credentials = {
  email: 'recovery-owner@example.test',
  name: 'Recovery owner',
  password: 'original password for test',
};
const replacement = 'replacement password for test';
const endpoint = '/api/account/password-reset';

async function verifiedAccount(page, origin, messages) {
  assert.equal((await page.request.post(origin + '/api/account', { data: credentials })).status(), 201);
  const verification = origin + '/api/account/email-verification';
  assert.equal((await page.request.post(verification, { data: {} })).status(), 202);
  assert.equal((await page.request.put(verification, { data: { token: messages[0].token } })).status(), 200);
  assert.equal((await page.request.delete(origin + '/api/session')).status(), 204);
}

async function fillPasswords(page, confirmation = replacement) {
  await page.getByLabel('New password', { exact: true }).fill(replacement);
  await page.getByLabel('Confirm password').fill(confirmation);
}

test('keyboard recovery announces requests, links field errors and accepts a new password at 320px', { timeout: 25_000 }, async (t) => {
  const { page, origin, messages } = await newBookingPage(t, 320, { mail: true });
  await verifiedAccount(page, origin, messages);
  await page.goto(origin + '/reset');
  await page.keyboard.press('Tab');
  await waitForFocus(page, '.skip-link');
  await page.keyboard.press('Enter');
  await waitForFocus(page, '#reset-main');
  await page.keyboard.press('Tab');
  await waitForFocus(page, '#recovery-email');
  await page.keyboard.type(credentials.email);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.locator('#reset-status').filter({ hasText: 'a reset link will be sent' }).waitFor();
  assert.match(await page.locator('#reset-announcement').textContent(), /verified account/);
  await waitForFocus(page, '#request-reset button');

  const { link } = renderAccountMessage(origin, messages.find(({ purpose }) => purpose === 'reset'));
  await page.goto(link);
  await page.getByRole('heading', { name: 'Choose a new password' }).waitFor();
  assert.equal(new URL(page.url()).hash, '');
  await waitForFocus(page, '#new-password');
  await page.getByRole('link', { name: 'Skip to password recovery' }).press('Enter');
  await waitForFocus(page, '#reset-main');
  assert.ok(await page.locator('#change-password').isVisible());
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);

  await fillPasswords(page, credentials.password);
  await page.getByRole('button', { name: 'Change password' }).press('Enter');
  await waitForFocus(page, '#confirm-password');
  assert.equal(await page.locator('#confirm-password').getAttribute('aria-invalid'), 'true');
  assert.equal(await page.locator('#confirm-password').getAttribute('aria-describedby'), 'confirm-password-error');
  assert.equal(await page.locator('#reset-announcement').textContent(), 'The passwords do not match.');
  await page.getByLabel('Confirm password').fill(replacement);
  assert.equal(await page.locator('#confirm-password').getAttribute('aria-invalid'), null);
  await page.getByRole('button', { name: 'Change password' }).press('Enter');
  await waitForFocus(page, '#recovery-sign-in');
  assert.match(await page.locator('#reset-announcement').textContent(), /Sign in with your new password/);
  assert.equal((await page.request.post(origin + '/api/session', { data: { ...credentials, password: replacement } })).status(), 200);
});

test('a pending password change prevents repeat activation and preserves focus moved elsewhere', { timeout: 25_000 }, async (t) => {
  const { page, origin, messages } = await newBookingPage(t, 390, { mail: true });
  await verifiedAccount(page, origin, messages);
  assert.equal((await page.request.post(origin + endpoint, { data: { email: credentials.email } })).status(), 202);
  const { link } = renderAccountMessage(origin, messages.find(({ purpose }) => purpose === 'reset'));
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  let requests = 0;
  await page.route('**' + endpoint, async (route) => {
    requests++;
    arrived.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await page.goto(link);
    await fillPasswords(page);
    await page.getByRole('button', { name: 'Change password' }).press('Enter');
    await arrived.promise;
    await waitForFocus(page, '#change-password button');
    assert.equal(await page.locator('#change-password').getAttribute('aria-busy'), 'true');
    await page.keyboard.press('Enter');
    assert.equal(requests, 1);
    await page.getByRole('link', { name: 'Book a room' }).focus();
    release.resolve();
    await page.getByRole('heading', { name: 'Password changed' }).waitFor();
    await waitForFocus(page, '.header-link');
  } finally {
    release.resolve();
  }
});
