import { parseArgs } from 'node:util';
import { databaseFileIdentity } from './database-identity.js';
import { isReleaseRevision, readReleaseRevision } from './release-revision.js';

function validPort(value) {
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
    throw new Error('Use a whole port number from 1 to 65535.');
  }
  return port;
}

async function probe(name, url, verify, options) {
  const result = { name, url: url.href };
  try {
    const response = await fetch(url, { ...options, redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    result.status = response.status;
    result.passed = await verify(response);
    return result;
  } catch (error) {
    return { ...result, passed: false, error: error.cause?.code ?? error.message };
  }
}

function jsonStatus(code, expected) {
  return async (response) => {
    const body = await response.json().catch(() => null);
    return response.status === code && body?.status === expected;
  };
}

async function maintenanceResponse(response) {
  const body = await response.json().catch(() => null);
  return response.status === 503 && body?.error === 'maintenance'
    && /^[1-9]\d*$/.test(response.headers.get('retry-after') ?? '')
    && /(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('cache-control') ?? '');
}

async function probeWorker(port) {
  let identity;
  let revision = null;
  let configuration;
  const url = new URL(`http://127.0.0.1:${port}/internal/deployment-ready`);
  const check = await probe('loopback worker readiness', url, async (response) => {
    const body = await response.json().catch(() => null);
    if (response.status !== 200 || body?.status !== 'ready' || typeof body.databaseIdentity !== 'string'
      || !/^[0-9a-f]{64}$/.test(body.databaseIdentity)) return false;
    if (body.revision !== undefined && !isReleaseRevision(body.revision)) return false;
    identity = body.databaseIdentity;
    revision = body.revision ?? null;
    configuration = body.configuration;
    return true;
  });
  return { check, identity, revision, configuration };
}

function compareDatabase(identities, path, shared) {
  const name = 'expected SQLite database';
  try {
    const expected = databaseFileIdentity(path);
    return { name, passed: shared && identities[0] === expected };
  } catch (error) {
    return { name, passed: false, error: error.code ?? error.message };
  }
}

function checkProductionConfiguration(workers, origin) {
  const expected = {
    secureCookies: true,
    demoData: false,
    mailTransport: 'resend',
    mailOrigin: origin,
  };
  return workers.map(({ check, configuration }) => {
    const mismatches = Object.keys(expected).filter((key) => configuration?.[key] !== expected[key]);
    return {
      name: 'production worker configuration',
      url: check.url,
      passed: mismatches.length === 0,
      mismatches,
    };
  });
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'http-port': { type: 'string', default: '80' },
      'worker-port': { type: 'string', multiple: true, default: ['3001', '3002'] },
      maintenance: { type: 'boolean', default: false },
      production: { type: 'boolean', default: false },
      database: { type: 'string' },
      revision: { type: 'string' },
    },
  });
  const origin = URL.parse(positionals[0] ?? '');
  if (positionals.length !== 1 || !origin || origin.protocol !== 'https:' || origin.pathname !== '/'
    || origin.username || origin.password || origin.search || origin.hash) {
    throw new Error('Use npm run deploy:check -- <https-origin> [--http-port <port>] [--worker-port <port> --worker-port <port>] [--maintenance] [--production] [--database <path>] [--revision <git-sha>].');
  }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('Enable TLS certificate verification before running the deployment check.');
  }
  if (values.revision !== undefined && !isReleaseRevision(values.revision)) {
    throw new Error('Use a full Git commit SHA with --revision.');
  }
  const requestedRevision = values.revision ?? await readReleaseRevision();

  const readiness = new URL('/readyz', origin);
  const http = new URL(readiness);
  http.protocol = 'http:';
  http.port = validPort(values['http-port']);
  const workerPorts = values['worker-port'].map(validPort);
  if (workerPorts.length !== 2 || new Set(workerPorts).size !== 2) {
    throw new Error('Provide two distinct worker ports to check both SyncSlot workers.');
  }
  const liveness = new URL('/healthz', origin);
  const publicChecks = values.maintenance
    ? [probe('public HTTPS maintenance', readiness, maintenanceResponse),
      probe('public HTTPS liveness gated', liveness, maintenanceResponse)]
    : [probe('public HTTPS liveness', liveness, jsonStatus(200, 'ok')),
      probe('public HTTPS readiness', readiness, jsonStatus(200, 'ready'))];

  const publicRoutes = values.maintenance
    ? ['/api/bookings', '/api/bookings/submit'].map((path) =>
      probe('public HTTPS booking gated', new URL(path, origin), maintenanceResponse, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin.origin },
        body: '{"bookingOwner":null}',
      }))
    : [
      probe('public HTTPS availability', new URL('/api/availability', origin), async (response) => {
        const body = await response.json().catch(() => null);
        return response.status === 200 && typeof body?.timeZone === 'string'
          && Array.isArray(body.rooms) && Array.isArray(body.slots);
      }),
      probe('worker readiness route is private', new URL('/internal/deployment-ready', origin), async (response) => {
        await response.body?.cancel();
        return response.status === 404;
      }),
    ];

  const redirect = probe('canonical HTTP redirect', http, async (response) => {
    await response.body?.cancel();
    return response.status === 308 && response.headers.get('location') === readiness.href;
  });
  const [proxy, workers, routes] = await Promise.all([
    Promise.all([redirect, ...publicChecks]),
    Promise.all(workerPorts.map(probeWorker)),
    Promise.all(publicRoutes),
  ]);
  const identities = workers.map(({ identity }) => identity);
  const shared = Boolean(identities[0]) && identities[0] === identities[1];
  const checks = [...proxy, ...workers.map(({ check }) => check), { name: 'shared SQLite database', passed: shared }];
  if (values.database !== undefined) checks.push(compareDatabase(identities, values.database, shared));
  const expectedRevision = requestedRevision ?? workers.find(({ revision }) => revision !== null)?.revision;
  if (expectedRevision) {
    checks.push({
      name: 'worker release revision',
      expected: expectedRevision,
      observed: Object.fromEntries(workers.map(({ check, revision }) => [check.url, revision])),
      passed: workers.every(({ revision }) => revision === expectedRevision),
    });
  }
  checks.push(...routes);
  if (values.production) checks.push(...checkProductionConfiguration(workers, origin.origin));
  console.log(JSON.stringify({ origin: origin.origin, maintenance: values.maintenance, checks }, null, 2));
  if (checks.some(({ passed }) => !passed)) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
