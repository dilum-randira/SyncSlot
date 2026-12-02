import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDatabaseBusy, openStore } from './store.js';

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);

const bookingErrors = {
  slot_not_found: [404, 'This slot does not exist.'],
  slot_elapsed: [409, 'This slot has already started. Choose a later time.'],
  slot_taken: [409, 'Someone just booked this slot. Choose another time.'],
  idempotency_key_reused: [409, 'This booking key belongs to a different request.'],
};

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

export async function createApp(databasePath = resolve('data/syncslot.sqlite')) {
  const store = await openStore(databasePath);
  const server = createServer(async (request, response) => {
    try {
      const path = request.url.split('?', 1)[0];

      if (path === '/api/availability') {
        if (request.method !== 'GET') return methodNotAllowed(response, 'GET');
        return sendJson(response, 200, store.availability());
      }

      if (path === '/api/bookings') {
        if (request.method !== 'POST') return methodNotAllowed(response, 'POST');
        const body = await readJson(request);
        const slotId = body?.slotId;
        const name = typeof body?.name === 'string' ? body.name.trim() : '';

        if (typeof slotId !== 'string' || !slotId.trim() || slotId.length > 100 || !name || name.length > 100) {
          throw new RequestError(400, 'invalid_booking', 'Choose a slot and enter a name of up to 100 characters.');
        }

        const key = request.headers['idempotency-key'];
        if (key !== undefined && !/^[A-Za-z0-9_-]{32,128}$/.test(key)) {
          throw new RequestError(400, 'invalid_idempotency_key', 'Use 32–128 letters, digits, hyphens or underscores for the booking key.');
        }

        const result = store.book(slotId, name, key);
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

      if (isDatabaseBusy(error)) {
        response.setHeader('Retry-After', '1');
        return sendJson(response, 503, { error: 'busy', message: 'Bookings are busy. Please try again.' });
      }

      console.error(error);
      sendJson(response, 500, { error: 'internal_error', message: 'Something went wrong. Please try again.' });
    }
  });

  server.on('close', () => store.close());
  return server;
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? 3000);
  const server = await createApp(process.env.SYNCSLOT_DB);
  server.listen(port, host, () => {
    console.log(`SyncSlot listening at http://${host}:${server.address().port}`);
  });
}
