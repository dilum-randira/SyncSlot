import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const loopback = '127.0.0.1';
export const stagingRoot = resolve(process.env.SYNCSLOT_ACCEPTANCE_ROOT ?? fileURLToPath(new URL('../', import.meta.url)));

export async function startStaging(t, { workerRoot = stagingRoot } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'syncslot-staging-'));
  const processes = [];
  t.after(async () => {
    for (const { child } of processes) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }
    await Promise.allSettled(processes.map(({ exited }) => exited));
    await rm(directory, { recursive: true, force: true });
  });

  const nginx = process.env.NGINX_BIN ?? 'nginx';
  const [httpPort, httpsPort] = await twoAvailablePorts();
  const publicUrl = `https://${loopback}:${httpsPort}`;
  const databasePath = join(directory, 'syncslot.sqlite');
  const outbox = join(directory, 'outbox');
  const maintenanceFile = join(directory, 'maintenance.on');
  const certificate = join(directory, 'fullchain.pem');

  await run('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', join(directory, 'privkey.pem'), '-out', certificate,
  ]);
  const ca = await readFile(certificate);

  function start(command, args, options) {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'close');
    const process = { child, exited, diagnostics: '' };
    child.stderr.on('data', (chunk) => { process.diagnostics += chunk; });
    processes.push(process);
    return process;
  }

  async function startBackend(path, port = 0, root = workerRoot, overrides = {}) {
    const app = start(process.execPath, ['src/server.js'], {
      cwd: root,
      env: {
        ...process.env, HOST: loopback, PORT: String(port), SYNCSLOT_DB: path, SYNCSLOT_DEMO_DATA: '0',
        SYNCSLOT_SECURE_COOKIES: '1', SYNCSLOT_PUBLIC_URL: publicUrl, SYNCSLOT_MAIL_OUTBOX: outbox,
        SYNCSLOT_RESEND_API_KEY: undefined, SYNCSLOT_MAIL_FROM: undefined,
        ...overrides,
      },
    });
    const output = createInterface({ input: app.child.stdout });
    const [line] = await Promise.race([
      once(output, 'line'),
      app.exited.then(([code]) => { throw new Error(`SyncSlot exited (${code}): ${app.diagnostics}`); }),
    ]);
    const address = line.match(/^SyncSlot listening at http:\/\/(127\.0\.0\.1:\d+)$/)?.[1];
    if (!address) throw new Error(`Unexpected startup output: ${line}`);
    app.address = address;
    return app;
  }

  let backends = await Promise.all([startBackend(databasePath), startBackend(databasePath)]);
  const addresses = backends.map(({ address }) => address);
  const ports = addresses.map((address) => Number(address.split(':')[1]));

  async function setMaintenance(enabled) {
    if (enabled) await writeFile(maintenanceFile, '');
    else await unlink(maintenanceFile);
  }

  async function stopBackends() {
    for (const { child } of backends) child.kill('SIGTERM');
    await Promise.all(backends.map(async ({ exited, diagnostics }) => {
      const [code, signal] = await exited;
      if (code !== 0) throw new Error('SyncSlot did not stop cleanly: ' + (signal ?? code) + ' ' + diagnostics);
    }));
    backends = [];
  }

  async function startRecoveredBackends(path, secondPath = path, {
    secondRoot = workerRoot, firstEnvironment, secondEnvironment,
  } = {}) {
    if (backends.length) throw new Error('Stop both workers before starting the recovered database.');
    backends = await Promise.all([
      startBackend(path, ports[0], workerRoot, firstEnvironment),
      startBackend(secondPath, ports[1], secondRoot, secondEnvironment),
    ]);
  }

  function backendReadiness() {
    return Promise.all(ports.map((port) => send(httpRequest, port, '/readyz')));
  }

  async function deploymentCheck({
    maintenance = false, production = false, trustCertificate = true, database, revision,
  } = {}) {
    const args = [
      join(stagingRoot, 'src/deployment-check-cli.js'), publicUrl, '--http-port', String(httpPort),
      ...ports.flatMap((port) => ['--worker-port', String(port)]),
    ];
    if (maintenance) args.push('--maintenance');
    if (production) args.push('--production');
    if (database !== undefined) args.push('--database', database);
    if (revision !== undefined) args.push('--revision', revision);
    const env = {
      ...process.env,
      NODE_EXTRA_CA_CERTS: trustCertificate ? certificate : undefined,
      NODE_TLS_REJECT_UNAUTHORIZED: undefined,
    };
    const { stdout } = await run(process.execPath, args, { cwd: stagingRoot, env });
    return JSON.parse(stdout);
  }
  const accessLog = join(directory, 'access.log');
  const config = await writeProxyConfig(directory, httpPort, httpsPort, addresses, accessLog);
  const args = ['-p', directory + '/', '-c', config];
  try {
    await run(nginx, [...args, '-t']);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Install NGINX or set NGINX_BIN before running staging checks.');
    throw error;
  }

  const proxy = start(nginx, [...args, '-g', 'daemon off;'], {});
  const request = (path, options) => send(httpsRequest, httpsPort, path, { ca, ...options });
  const redirect = (path) => send(httpRequest, httpPort, path);
  for (let attempt = 0; attempt < 60; attempt++) {
    if (proxy.child.exitCode !== null) throw new Error(`NGINX exited: ${proxy.diagnostics}`);
    try {
      if ((await request('/readyz')).status === 200) {
        return {
          publicUrl, request, redirect, databasePath, outbox, addresses, accessLog,
          setMaintenance, stopBackends, startRecoveredBackends, backendReadiness, deploymentCheck,
        };
      }
    } catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED') throw error;
    }
    await delay(50);
  }
  throw new Error(`NGINX did not report readiness: ${proxy.diagnostics}`);
}

async function twoAvailablePorts() {
  const servers = [createServer(), createServer()];
  try {
    await Promise.all(servers.map(async (server) => {
      server.listen(0, loopback);
      await once(server, 'listening');
    }));
    return servers.map((server) => server.address().port);
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

async function writeProxyConfig(directory, httpPort, httpsPort, addresses, accessLog) {
  const example = join(stagingRoot, 'deploy/nginx');
  await Promise.all(['account-limits.conf', 'site-routes.conf'].map((name) =>
    copyFile(join(example, name), join(directory, name))));
  const site = (await readFile(join(example, 'syncslot.conf.example'), 'utf8'))
    .replace(/\/etc\/nginx\/syncslot\/([^;)\s]+)/g, (_path, name) => JSON.stringify(join(directory, name)))
    .replace('127.0.0.1:3001', addresses[0])
    .replace('127.0.0.1:3002', addresses[1])
    .replace('listen 80;', `listen ${loopback}:${httpPort};`)
    .replace('listen 443 ssl;', `listen ${loopback}:${httpsPort} ssl;`)
    .replaceAll('server_name rooms.example.com;', `server_name ${loopback};`)
    .replace('https://rooms.example.com$request_uri', `https://${loopback}:${httpsPort}$request_uri`);
  const siteConfig = join(directory, 'site.conf');
  const config = join(directory, 'nginx.conf');
  await writeFile(siteConfig, site);
  await writeFile(config, `
    worker_processes 1;
    pid ${JSON.stringify(join(directory, 'nginx.pid'))};
    error_log stderr warn;
    events { worker_connections 256; }
    http {
      client_body_temp_path client_body;
      proxy_temp_path proxy;
      fastcgi_temp_path fastcgi;
      uwsgi_temp_path uwsgi;
      scgi_temp_path scgi;
      log_format syncslot '$request_method $uri $status $upstream_addr';
      access_log ${JSON.stringify(accessLog)} syncslot;
      include ${JSON.stringify(siteConfig)};
    }
  `);
  return config;
}

function send(transport, port, path, { method = 'GET', body, headers = {}, ca, localAddress = loopback } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const requestHeaders = payload === undefined ? headers : {
    'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers,
  };
  return new Promise((resolve, reject) => {
    const transportError = (cause) => reject(new Error(`${method} ${path.split('?')[0]} on port ${port}: ${cause.message}`, {
      cause,
    }));
    const request = transport({
      hostname: loopback, port, path, method, headers: requestHeaders, ca, localAddress,
      agent: false, signal: AbortSignal.timeout(5_000),
    }, (response) => {
      let content = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { content += chunk; });
      response.on('error', transportError);
      response.on('end', () => {
        try {
          const format = response.headers['content-type'] ?? '';
          const body = format.startsWith('application/json') ? JSON.parse(content) : content;
          resolve({ status: response.statusCode, headers: response.headers, body });
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', transportError);
    request.end(payload);
  });
}
