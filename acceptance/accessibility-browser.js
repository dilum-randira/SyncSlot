import assert from 'node:assert/strict';
import { test } from 'node:test';
import AxeBuilder from '@axe-core/playwright';
import { newBookingPage } from './browser-fixture.js';

const wcagTags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function audit(page, state) {
  const { violations } = await new AxeBuilder({ page }).withTags(wcagTags).analyze();
  const findings = violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }));
  assert.deepEqual(findings, [], state);
}

test('Chromium accessibility rules pass for booking, account history and the cancellation dialog', { timeout: 30_000 }, async (t) => {
  const { page, origin } = await newBookingPage(t, 320);
  await page.goto(origin);
  const slot = page.locator('.time-button').first();
  await slot.waitFor();
  await audit(page, 'Booking availability');
  await slot.press('Enter');
  await audit(page, 'Selected booking time');

  await page.goto(origin + '/account');
  await page.locator('#credentials').waitFor();
  await audit(page, 'Account sign-in');
  await page.getByRole('button', { name: 'Create an account' }).press('Enter');
  await audit(page, 'Account registration');

  const registered = await page.request.post(origin + '/api/account', {
    data: { email: 'audit@example.test', name: 'Audit fixture', password: 'audit fixture password' },
  });
  assert.equal(registered.status(), 201);
  const booked = await page.request.post(origin + '/api/bookings', { data: { slotId: 'slot-0', name: 'Audit fixture' } });
  assert.equal(booked.status(), 201);
  await page.reload();
  const cancel = page.getByRole('button', { name: /Cancel booking for/ });
  await cancel.waitFor();
  await audit(page, 'Booking history');
  await cancel.press('Enter');
  await page.getByRole('dialog').waitFor();
  await audit(page, 'Cancellation dialog');
});

test('Chromium accessibility rules pass for recovery forms and a password error', { timeout: 30_000 }, async (t) => {
  const { page, origin } = await newBookingPage(t);
  await page.goto(origin + '/reset');
  await page.locator('#request-reset').waitFor();
  await audit(page, 'Request a reset link');

  await page.goto(origin + '/reset#reset=' + 'a'.repeat(64));
  await page.locator('#change-password').waitFor();
  await audit(page, 'Choose a new password');
  await page.getByLabel('New password', { exact: true }).fill('a sufficiently long password');
  await page.getByLabel('Confirm password').fill('a mismatched password');
  await page.getByRole('button', { name: 'Change password' }).press('Enter');
  await page.locator('#confirm-password-error').waitFor();
  await audit(page, 'Password mismatch');
});
