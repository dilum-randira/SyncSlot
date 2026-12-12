import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isMailAddress, renderAccountMessage } from './mail-message.js';

const endpoint = 'https://api.resend.com/emails';
const attemptTimeout = 2_000;
const maximumRetryDelay = 2_000;

export function createResendDelivery({ apiKey, from, publicUrl }, { request = fetch } = {}) {
  return async (delivery) => {
    if (!isMailAddress(delivery.email)) throw new Error('Account mail requires a single recipient address.');

    const { to, subject, link, expiresAt } = renderAccountMessage(publicUrl, delivery);
    const body = JSON.stringify({
      from,
      to: [to],
      subject,
      text: [
        subject,
        link,
        `This single-use link expires at ${expiresAt} (UTC).`,
        'If you did not request this, you can ignore this email.',
      ].join('\n\n'),
    });
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': randomUUID(),
    };

    let failure = await send(headers, body);
    if (failure?.retryDelay !== undefined) {
      await delay(failure.retryDelay);
      failure = await send(headers, body);
    }
    if (failure) throw new Error(`Resend delivery failed (${failure.reason}).`);
  };

  async function send(headers, body) {
    let response;
    try {
      response = await request(endpoint, {
        method: 'POST', headers, body, signal: AbortSignal.timeout(attemptTimeout), redirect: 'manual',
      });
    } catch {
      return { reason: 'network request', retryDelay: 250 };
    }

    await response.body?.cancel().catch(() => {});
    if (response.ok) return;

    const retryDelay = getRetryDelay(response);
    return { reason: `HTTP ${response.status}`, retryDelay };
  }
}

function getRetryDelay(response) {
  if (response.status === 429) {
    const seconds = response.headers.get('Retry-After') ?? '';
    const wait = /^\d+$/.test(seconds) ? Number(seconds) * 1000 : 1000;
    return wait <= maximumRetryDelay ? wait : undefined;
  }
  if (response.status === 408 || response.status >= 500) return 250;
}
