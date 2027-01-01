import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { defaultDatabasePath, readServerConfig } from './config.js';
import { CredentialsBusy, normalizeEmail, sessionLifetime } from './customers.js';
import { InventoryUnavailable } from './inventory-guard.js';
import { isMailAddress } from './mail-message.js';
import { createMailOutbox } from './mail-outbox.js';
import { createResendDelivery } from './mail-resend.js';
import { readReleaseRevision } from './release-revision.js';
import { batchIntervals, maxBatchDays, slotInterval } from './schedule-dates.js';
import { isDatabaseBusy, openStore } from './store.js';

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/account', ['account.html', 'text/html; charset=utf-8']],
  ['/account.js', ['account.js', 'text/javascript; charset=utf-8']],
  ['/reset', ['reset.html', 'text/html; charset=utf-8']],
  ['/reset.js', ['reset.js', 'text/javascript; charset=utf-8']],
  ['/operator', ['operator.html', 'text/html; charset=utf-8']],
  ['/operator.js', ['operator.js', 'text/javascript; charset=utf-8']],
  ['/operator/schedule', ['schedule.html', 'text/html; charset=utf-8']],
  ['/schedule.js', ['schedule.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);

const bookingErrors = {
  slot_not_found: [404, 'This slot does not exist.'],
  slot_elapsed: [409, 'This slot has already started. Choose a later time.'],
  slot_taken: [409, 'Someone just booked this slot. Choose another time.'],
  slot_withdrawn: [409, 'This time is no longer available. Choose another slot.'],
  idempotency_key_reused: [409, 'This booking key belongs to a different request.'],
  booking_not_found: [404, 'This booking was not found.'],
  booking_started: [409, 'This booking has already started and can’t be cancelled.'],
};

const scheduleErrors = {
  slot_elapsed: [409, 'Choose a time that has not started.'],
  slot_not_found: [404, 'This slot was not found in the room.'],
  slot_overlap: [409, 'This time overlaps a published slot or already has a saved start time.'],
  slot_booked: [409, 'A booked slot cannot be withdrawn.'],
  slot_state_changed: [409, 'The slot changed. Reload the schedule and try again.'],
  operator_required: [403, 'Room management requires operator access.'],
};

const sessionCookieName = 'syncslot_session';
const minimumPasswordLength = 15;
const maximumPasswordBytes = 256;
const minimumResetResponseTime = 60;
const maxAccountDeliveries = 8;
const bookingHistoryViews = new Set(['all', 'active', 'past', 'cancelled']);

const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
};

class RequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function createApp(databasePath = defaultDatabasePath, {
  secureCookies = process.env.SYNCSLOT_SECURE_COOKIES === '1',
  demoData = true,
  deliverAccountMessage,
  deferResetDelivery = false,
  releaseRevision,
  deploymentConfig,
} = {}) {
  const store = await openStore(databasePath, { demoData });
  const emailVerificationAvailable = Boolean(deliverAccountMessage);
  const profile = (customer) => customer ? { ...customer, emailVerificationAvailable } : null;
  const accountDeliveries = new Set();

  function requireMailCapacity() {
    if (accountDeliveries.size >= maxAccountDeliveries) {
      throw new RequestError(503, 'account_mail_busy', 'Email delivery is busy. Try again in a moment.');
    }
  }

  async function sendAccountMessage(message) {
    const sending = Promise.resolve().then(() => deliverAccountMessage(message));
    accountDeliveries.add(sending);
    try {
      await sending;
    } finally {
      accountDeliveries.delete(sending);
    }
  }

  async function sendResetMessage(message) {
    try {
      await sendAccountMessage(message);
    } catch {
      console.error('Password reset delivery failed.');
    }
  }

  const server = createServer(async (request, response) => {
    try {
      const path = request.url.split('?', 1)[0];

      const deploymentProbe = path === '/internal/deployment-ready';
      if (deploymentProbe && !isDirectLoopback(request)) {
        return sendJson(response, 404, { error: 'not_found', message: 'Page not found.' });
      }

      if (path === '/healthz' || path === '/readyz' || deploymentProbe) {
        if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed(response, 'GET, HEAD');
        if (path === '/healthz') return sendJson(response, 200, { status: 'ok' });

        let ready = false;
        try {
          ready = server.listening && store.isReady() && (!deploymentProbe || store.databaseIdentity !== null);
        } catch {
          // Readiness can fail when the database is unavailable.
        }
        const payload = { status: ready ? 'ready' : 'unavailable' };
        if (ready && deploymentProbe) {
          payload.databaseIdentity = store.databaseIdentity;
          if (releaseRevision) payload.revision = releaseRevision;
          if (deploymentConfig) payload.configuration = deploymentConfig;
        }
        return sendJson(response, ready ? 200 : 503, payload);
      }

      if (path === '/api/availability') {
        if (request.method !== 'GET') return methodNotAllowed(response, 'GET');
        return sendJson(response, 200, store.availability());
      }

      if (path === '/api/account') {
        const token = sessionToken(request);
        if (request.method === 'GET') {
          const customer = store.customers.current(token);
          if (!customer && token !== null) setSessionCookie(response, '', 0, secureCookies);
          const account = { customer: profile(customer) };
          if (emailVerificationAvailable) account.passwordResetAvailable = true;
          return sendJson(response, 200, account);
        }
        if (request.method !== 'POST') return methodNotAllowed(response, 'GET, POST');

        requireSameOrigin(request);
        const input = await readCredentials(request, true);
        if (emailVerificationAvailable && !isMailAddress(input.email)) {
          throw new RequestError(400, 'invalid_email', 'Enter a single email address.');
        }
        const session = await store.customers.register(input, token, emailVerificationAvailable);
        if (!session) throw new RequestError(409, 'email_registered', 'An account already uses this email. Sign in to continue.');
        setSessionCookie(response, session.token, sessionLifetime, secureCookies);
        return sendJson(response, 201, { customer: profile(session.customer) });
      }

      if (path === '/api/account/email-verification') {
        if (request.method !== 'POST' && request.method !== 'PUT') return methodNotAllowed(response, 'POST, PUT');
        requireSameOrigin(request);
        const body = await readJson(request);
        const token = sessionToken(request);
        const customer = store.customers.current(token);
        if (!customer) throw new RequestError(401, 'sign_in_required', 'Sign in to verify your email.');

        if (request.method === 'PUT') {
          const code = body?.token;
          if (typeof code !== 'string' || !/^[0-9a-f]{64}$/.test(code)
            || !store.customers.confirmEmailVerification(customer.id, code)) {
            throw new RequestError(400, 'invalid_verification_link', 'This verification link is invalid or has expired.');
          }
          return sendJson(response, 200, { customer: profile(store.customers.current(token)) });
        }

        if (!deliverAccountMessage) {
          throw new RequestError(503, 'verification_unavailable', 'Email verification is unavailable on this server.');
        }
        if (customer.emailVerifiedAt !== null) return sendJson(response, 200, { status: 'already_verified' });
        if (!isMailAddress(customer.email)) {
          throw new RequestError(400, 'invalid_email', 'This account address cannot receive a verification link.');
        }
        requireMailCapacity();
        const delivery = store.customers.requestEmailVerification(customer.id);
        if (delivery.retryAfter) {
          response.setHeader('Retry-After', String(delivery.retryAfter));
          throw new RequestError(429, 'verification_throttled', 'Wait a minute before requesting another verification link.');
        }
        if (!delivery.token) return sendJson(response, 200, { status: 'already_verified' });

        try {
          await sendAccountMessage({ purpose: 'verify', email: customer.email, ...delivery });
        } catch {
          console.error('Email verification delivery failed.');
          throw new RequestError(503, 'verification_unavailable', 'Could not deliver the verification link. Try again in a minute.');
        }
        return sendJson(response, 202, { status: 'prepared' });
      }

      if (path === '/api/account/password-reset') {
        if (request.method !== 'POST' && request.method !== 'PUT') return methodNotAllowed(response, 'POST, PUT');
        requireSameOrigin(request);
        const body = await readJson(request);

        if (request.method === 'PUT') {
          const { token, password } = body ?? {};
          if (typeof password !== 'string' || [...password].length < minimumPasswordLength
            || Buffer.byteLength(password, 'utf8') > maximumPasswordBytes) {
            throw new RequestError(400, 'invalid_new_password', 'Use at least 15 characters and up to 256 UTF-8 bytes.');
          }
          if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token) || !await store.customers.resetPassword(token, password)) {
            throw new RequestError(400, 'invalid_reset_link', 'This password reset link is invalid or has expired. Request a new one.');
          }
          return sendJson(response, 200, { status: 'password_changed' });
        }

        if (!deliverAccountMessage) {
          throw new RequestError(503, 'password_reset_unavailable', 'Password recovery is currently unavailable.');
        }
        const email = normalizeEmail(body?.email);
        if (!email) throw new RequestError(400, 'invalid_email', 'Enter a valid email address.');

        requireMailCapacity();
        const minimumWait = delay(minimumResetResponseTime);
        const delivery = store.customers.requestPasswordReset(email);
        if (delivery) {
          const sending = sendResetMessage({ purpose: 'reset', email, ...delivery });
          // A remote mail round trip must not distinguish verified addresses from unknown ones.
          if (!deferResetDelivery) await sending;
        }
        await minimumWait;
        return sendJson(response, 202, { status: 'accepted' });
      }

      if (path === '/api/session') {
        const token = sessionToken(request);
        if (request.method === 'DELETE') {
          requireSameOrigin(request);
          store.customers.signOut(token);
          setSessionCookie(response, '', 0, secureCookies);
          return response.writeHead(204, headers).end();
        }
        if (request.method !== 'POST') return methodNotAllowed(response, 'POST, DELETE');

        requireSameOrigin(request);
        const input = await readCredentials(request);
        const session = await store.customers.authenticate(input, token);
        if (session?.retryAfter) {
          response.setHeader('Retry-After', String(session.retryAfter));
          return sendJson(response, 429, { error: 'sign_in_throttled', message: 'Too many sign-in attempts. Try again later.' });
        }
        if (!session) throw new RequestError(401, 'invalid_credentials', 'The email or password is incorrect.');
        setSessionCookie(response, session.token, sessionLifetime, secureCookies);
        return sendJson(response, 200, { customer: profile(session.customer) });
      }

      const operatorBatch = /^\/api\/operator\/rooms\/([a-z0-9-]{1,64})\/slots\/batch$/.exec(path);
      if (operatorBatch) {
        if (request.method !== 'POST') return methodNotAllowed(response, 'POST');
        requireSameOrigin(request);
        const body = await readJson(request);
        const operator = requireOperator(store, request);
        const roomId = operatorBatch[1];
        if (!store.rooms.get(roomId)) throw new RequestError(404, 'room_not_found', 'This room was not found.');

        const intervals = batchIntervals(body);
        if (!intervals) {
          throw new RequestError(400, 'invalid_slot_batch',
            `Choose a range of up to ${maxBatchDays} calendar days and a valid start time. Include at least one selected day.`);
        }
        const result = store.schedule.createBatch(roomId, intervals, operator.id);
        if (result.slots) return sendJson(response, result.created ? 201 : 200, result);
        const [status, message] = scheduleErrors[result.reason];
        return sendJson(response, status, { error: result.reason, message, startsAt: result.startsAt });
      }

      const operatorSchedule = /^\/api\/operator\/rooms\/([a-z0-9-]{1,64})\/slots$/.exec(path);
      if (operatorSchedule) {
        if (!['GET', 'POST', 'PUT'].includes(request.method)) return methodNotAllowed(response, 'GET, POST, PUT');
        requireOperator(store, request);
        const roomId = operatorSchedule[1];
        const room = store.rooms.get(roomId);
        if (!room) throw new RequestError(404, 'room_not_found', 'This room was not found.');
        if (request.method === 'GET') {
          return sendJson(response, 200, { room, slots: store.schedule.list(roomId) });
        }

        requireSameOrigin(request);
        const body = await readJson(request);
        const operator = requireOperator(store, request);
        let result;
        if (request.method === 'POST') {
          const { startsAt, endsAt } = readSlotTimes(body);
          result = store.schedule.create(roomId, startsAt, endsAt, operator.id);
        } else {
          const { slotId, published } = body ?? {};
          if (typeof slotId !== 'string' || !slotId || slotId.length > 100 || typeof published !== 'boolean') {
            throw new RequestError(400, 'invalid_slot', 'Choose a slot and specify whether it is published.');
          }
          result = store.schedule.setPublished(roomId, slotId, published, operator.id);
        }

        if (result.slot) return sendJson(response, request.method === 'POST' ? 201 : 200, result);
        const [status, message] = scheduleErrors[result.reason];
        throw new RequestError(status, result.reason, message);
      }

      const operatorRoom = /^\/api\/operator\/rooms\/([a-z0-9-]{1,64})$/.exec(path);
      if (path === '/api/operator/rooms' || operatorRoom) {
        const expectedMethod = operatorRoom ? 'PUT' : 'POST';
        if (!operatorRoom && request.method === 'GET') {
          requireOperator(store, request);
          return sendJson(response, 200, { rooms: store.rooms.list() });
        }
        if (request.method !== expectedMethod) {
          return methodNotAllowed(response, operatorRoom ? 'PUT' : 'GET, POST');
        }

        requireSameOrigin(request);
        const operator = requireOperator(store, request);
        const room = await readRoom(request);
        try {
          const saved = operatorRoom
            ? store.rooms.update(operatorRoom[1], room, operator.id)
            : store.rooms.create(room, operator.id);
          if (saved) return sendJson(response, operatorRoom ? 200 : 201, { room: saved });

          requireOperator(store, request);
          throw new RequestError(404, 'room_not_found', 'This room was not found.');
        } catch (error) {
          if (error.code === 'ERR_SQLITE_ERROR' && error.errcode === 2067) {
            throw new RequestError(409, 'room_exists', 'A room at this location already has that name.');
          }
          throw error;
        }
      }

      if (path === '/api/operator/bookings/lookup') {
        if (request.method !== 'POST') return methodNotAllowed(response, 'POST');
        requireSameOrigin(request);
        requireOperator(store, request);
        const body = await readJson(request);
        const operator = requireOperator(store, request);
        const reference = typeof body?.reference === 'string' ? body.reference.trim() : '';
        if (!/^[a-z0-9_-]{1,128}$/i.test(reference)) {
          throw new RequestError(400, 'invalid_booking_reference', 'Enter a complete booking reference.');
        }

        const booking = store.lookupBooking(reference, operator.id);
        if (booking) return sendJson(response, 200, { booking });
        requireOperator(store, request);
        throw new RequestError(404, 'booking_not_found', 'No booking matches this reference.');
      }

      const cancellation = /^\/api\/bookings\/([0-9a-f-]{36})\/cancellation$/.exec(path);
      if (cancellation) {
        if (request.method !== 'PUT') return methodNotAllowed(response, 'PUT');
        requireSameOrigin(request);
        const customer = store.customers.current(sessionToken(request));
        if (!customer) throw new RequestError(401, 'sign_in_required', 'Sign in to cancel your booking.');

        requireVerifiedAccount(customer);
        const result = store.cancel(cancellation[1], customer.id);
        if (result.booking) return sendJson(response, 200, result.booking);
        const [status, message] = bookingErrors[result.reason];
        throw new RequestError(status, result.reason, message);
      }

      if (path === '/api/bookings/context') {
        if (request.method !== 'GET') return methodNotAllowed(response, 'GET');
        const customer = bookingCustomer(store, sessionToken(request));
        return sendJson(response, 200, { owner: customer?.id ?? null });
      }

      const ownerCheckedBooking = path === '/api/bookings/submit';
      if (path === '/api/bookings' || ownerCheckedBooking) {
        const token = sessionToken(request);
        if (!ownerCheckedBooking && request.method === 'GET') {
          const customer = store.customers.current(token);
          if (!customer) throw new RequestError(401, 'sign_in_required', 'Sign in to see your bookings.');
          requireVerifiedAccount(customer);
          const history = readHistoryQuery(request.url.slice(path.length + 1));
          if (!history) return sendJson(response, 200, { bookings: store.history(customer.id) });
          const page = store.historyPage(customer.id, history.view, history.before);
          if (!page) throw new RequestError(400, 'invalid_history_cursor', 'Reload your booking history to continue.');
          return sendJson(response, 200, page);
        }
        if (request.method !== 'POST') return methodNotAllowed(response, ownerCheckedBooking ? 'POST' : 'GET, POST');

        requireSameOrigin(request);
        const body = await readJson(request);
        const customer = bookingCustomer(store, token);
        const owner = customer?.id ?? null;
        if (ownerCheckedBooking && body?.bookingOwner !== owner) {
          throw new RequestError(409, 'booking_owner_changed', 'The signed-in account changed. Check your account before retrying.');
        }
        const slotId = body?.slotId;
        const name = typeof body?.name === 'string' ? body.name.trim() : '';

        if (typeof slotId !== 'string' || !slotId.trim() || slotId.length > 100 || !name || name.length > 100) {
          throw new RequestError(400, 'invalid_booking', 'Choose a slot and enter a name of up to 100 characters.');
        }

        const key = request.headers['idempotency-key'];
        if (key !== undefined && !/^[A-Za-z0-9_-]{32,128}$/.test(key)) {
          throw new RequestError(400, 'invalid_idempotency_key', 'Use 32–128 letters, digits, hyphens or underscores for the booking key.');
        }

        const result = store.book(slotId, name, key, owner);
        if (result.booking) {
          if (result.replayed) response.setHeader('Idempotency-Replayed', 'true');
          return sendJson(response, result.replayed ? 200 : 201, result.booking);
        }

        const [status, message] = bookingErrors[result.reason];
        throw new RequestError(status, result.reason, message);
      }

      const asset = staticFiles.get(path);
      if (asset) {
        if (request.method !== 'GET') return methodNotAllowed(response, 'GET');

        const [filename, contentType] = asset;
        const body = await readFile(new URL(`../web/${filename}`, import.meta.url));
        response.writeHead(200, { ...headers, 'Content-Type': contentType });
        return response.end(body);
      }

      sendJson(response, 404, { error: 'not_found', message: 'Page not found.' });
    } catch (error) {
      if (error instanceof RequestError) {
        return sendJson(response, error.status, { error: error.code, message: error.message });
      }

      if (error instanceof CredentialsBusy) {
        response.setHeader('Retry-After', '1');
        return sendJson(response, 503, { error: 'auth_busy', message: 'Account requests are busy. Please try again.' });
      }

      if (error instanceof InventoryUnavailable) {
        return sendJson(response, 503, { error: 'inventory_unavailable', message: 'The room schedule is unavailable. Please try again later.' });
      }

      if (isDatabaseBusy(error)) {
        response.setHeader('Retry-After', '1');
        return sendJson(response, 503, { error: 'busy', message: 'Bookings are busy. Please try again.' });
      }

      console.error(error);
      sendJson(response, 500, { error: 'internal_error', message: 'Something went wrong. Please try again.' });
    }
  });

  server.drainAccountMail = () => Promise.allSettled(accountDeliveries);
  server.on('close', () => store.close());
  return server;
}

function isDirectLoopback(request) {
  const { remoteAddress, localPort } = request.socket;
  const host = localPort === 80 ? '127.0.0.1' : '127.0.0.1:' + localPort;
  return ['127.0.0.1', '::ffff:127.0.0.1'].includes(remoteAddress) && request.headers.host === host
    && !['forwarded', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip'].some((name) => name in request.headers);
}

function sessionToken(request) {
  const prefix = `${sessionCookieName}=`;
  const cookies = (request.headers.cookie ?? '').split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(prefix));
  if (!cookies.length) return null;
  const value = cookies[0].slice(prefix.length);
  return cookies.length === 1 && /^[0-9a-f]{64}$/.test(value) ? value : '';
}

function setSessionCookie(response, token, maxAge, secure) {
  const attributes = [`${sessionCookieName}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAge}`];
  if (secure) attributes.push('Secure');
  response.setHeader('Set-Cookie', attributes.join('; '));
}

function requireSameOrigin(request) {
  const site = request.headers['sec-fetch-site'];
  if (site === 'cross-site' || site === 'same-site') {
    throw new RequestError(403, 'cross_origin_request', 'Submit this request from SyncSlot.');
  }
}

function requireVerifiedAccount(customer) {
  if (customer?.emailVerificationRequired && customer.emailVerifiedAt === null) {
    throw new RequestError(403, 'email_verification_required', 'Verify your email in My bookings before using this account.');
  }
}

function bookingCustomer(store, token) {
  const customer = store.customers.current(token);
  if (token !== null && !customer) {
    throw new RequestError(401, 'sign_in_required', 'Your session expired. Sign in before submitting this booking.');
  }
  requireVerifiedAccount(customer);
  return customer;
}

function requireOperator(store, request) {
  const customer = store.customers.current(sessionToken(request));
  if (!customer) throw new RequestError(401, 'sign_in_required', 'Sign in to open room management.');
  if (customer.role !== 'operator') throw new RequestError(403, 'operator_required', 'Room management requires operator access.');
  requireVerifiedAccount(customer);
  return customer;
}

function readHistoryQuery(query) {
  const params = new URLSearchParams(query);
  if (!params.has('view') && !params.has('before')) return null;
  const view = params.get('view');
  if (!bookingHistoryViews.has(view) || params.getAll('view').length !== 1) {
    throw new RequestError(400, 'invalid_history_view', 'Choose a valid booking history view.');
  }
  const before = params.get('before');
  if (params.getAll('before').length > 1 || (before !== null && !/^[a-z0-9_-]{1,128}$/i.test(before))) {
    throw new RequestError(400, 'invalid_history_cursor', 'Reload your booking history to continue.');
  }
  return { view, before };
}

function readSlotTimes(body) {
  const interval = slotInterval(body?.startsAt);
  if (interval) return interval;
  throw new RequestError(400, 'invalid_slot_time', 'Enter a valid slot start time as a UTC timestamp on a whole minute.');
}

async function readRoom(request) {
  const body = await readJson(request);
  const name = typeof body?.name === 'string' ? body.name.normalize('NFC').trim() : '';
  const location = typeof body?.location === 'string' ? body.location.normalize('NFC').trim() : '';
  const capacity = body?.capacity;
  if (!name || name.length > 100 || !location || location.length > 120
    || !Number.isSafeInteger(capacity) || capacity <= 0) {
    throw new RequestError(400, 'invalid_room', 'Enter a name, a location, and a positive whole-number capacity.');
  }
  return { name, capacity, location };
}

async function readCredentials(request, registering = false) {
  const body = await readJson(request);
  const email = normalizeEmail(body?.email);
  const password = typeof body?.password === 'string' ? body.password : '';

  if (!email || !password || Buffer.byteLength(password, 'utf8') > maximumPasswordBytes) {
    throw new RequestError(400, 'invalid_credentials_input', 'Enter a valid email and a password of up to 256 UTF-8 bytes.');
  }

  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (registering && (!name || name.length > 100 || [...password].length < minimumPasswordLength)) {
    throw new RequestError(400, 'invalid_registration', 'Enter your name and use a password of at least 15 characters.');
  }
  return { email, password, name };
}

async function readJson(request) {
  const contentType = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new RequestError(415, 'unsupported_media_type', 'Send the booking as application/json.');
  }

  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 4096) throw new RequestError(413, 'body_too_large', 'The booking request is too large.');
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'invalid_json', 'The request body must be valid JSON.');
  }
}

function methodNotAllowed(response, allowed) {
  response.setHeader('Allow', allowed);
  return sendJson(response, 405, { error: 'method_not_allowed', message: 'This method is not allowed.' });
}

function sendJson(response, status, content) {
  response.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  return response.end(JSON.stringify(content));
}

async function startServer() {
  const { host, port, databasePath, secureCookies, demoData, mailOutbox, resend } = readServerConfig();
  const releaseRevision = await readReleaseRevision();
  const deliverAccountMessage = resend ? createResendDelivery(resend) : mailOutbox && await createMailOutbox(mailOutbox);
  const server = await createApp(databasePath, {
    secureCookies, demoData, deliverAccountMessage, deferResetDelivery: Boolean(resend), releaseRevision,
    deploymentConfig: {
      secureCookies,
      demoData,
      mailTransport: resend ? 'resend' : mailOutbox ? 'outbox' : 'disabled',
      mailOrigin: resend?.publicUrl ?? mailOutbox?.publicUrl ?? null,
    },
  });
  try {
    const listening = once(server, 'listening');
    server.listen(port, host);
    await listening;
  } catch (error) {
    server.close();
    throw error;
  }

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    const timeout = setTimeout(() => {
      console.error('SyncSlot could not finish active requests and account mail before the shutdown deadline.');
      process.exit(1);
    }, 10_000).unref();

    server.close(async (error) => {
      await server.drainAccountMail();
      clearTimeout(timeout);
      if (error) {
        console.error(`SyncSlot shutdown failed. ${error.message}`);
        process.exitCode = 1;
      }
    });
    console.log('SyncSlot is shutting down.');
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const urlHost = host.includes(':') ? `[${host}]` : host;
  console.log(`SyncSlot listening at http://${urlHost}:${server.address().port}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await startServer();
  } catch (error) {
    console.error(`SyncSlot startup failed. ${error.message}`);
    process.exitCode = 1;
  }
}
