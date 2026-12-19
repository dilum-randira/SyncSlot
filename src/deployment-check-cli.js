import { parseArgs } from 'node:util';

function validPort(value) {
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
    throw new Error('Use a whole port number from 1 to 65535.');
  }
  return port;
}

async function probe(name, url, verify) {
  const result = { name, url: url.href };
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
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
    && /^[1-9]\d*$/.test(response.headers.get('retry-after') ?? '');
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'http-port': { type: 'string', default: '80' },
      'worker-port': { type: 'string', multiple: true, default: ['3001', '3002'] },
      maintenance: { type: 'boolean', default: false },
    },
  });
  const origin = URL.parse(positionals[0] ?? '');
  if (positionals.length !== 1 || !origin || origin.protocol !== 'https:' || origin.pathname !== '/'
    || origin.username || origin.password || origin.search || origin.hash) {
    throw new Error('Use npm run deploy:check -- <https-origin> [--http-port <port>] [--worker-port <port> --worker-port <port>] [--maintenance].');
  }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('Enable TLS certificate verification before running the deployment check.');
  }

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

  const checks = await Promise.all([
    probe('canonical HTTP redirect', http, async (response) => {
      await response.body?.cancel();
      return response.status === 308 && response.headers.get('location') === readiness.href;
    }),
    ...publicChecks,
    ...workerPorts.map((port) =>
      probe('loopback worker readiness', new URL(`http://127.0.0.1:${port}/readyz`), jsonStatus(200, 'ready'))),
  ]);
  console.log(JSON.stringify({ origin: origin.origin, maintenance: values.maintenance, checks }, null, 2));
  if (checks.some(({ passed }) => !passed)) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
