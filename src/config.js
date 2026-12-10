import { resolve } from 'node:path';

export const defaultDatabasePath = resolve('data/syncslot.sqlite');

export function configuredDatabasePath(env = process.env) {
  const path = env.SYNCSLOT_DB ?? defaultDatabasePath;
  if (!path.trim()) throw new Error('SYNCSLOT_DB must be a non-empty database path.');
  return path === ':memory:' ? path : resolve(path);
}

export function readServerConfig(env = process.env) {
  const host = (env.HOST ?? '127.0.0.1').trim();
  const configuredPort = env.PORT ?? '3000';
  const port = Number(configuredPort);
  if (!host) throw new Error('HOST must be a non-empty hostname or IP address.');
  if (!/^\d+$/.test(configuredPort) || port > 65535) {
    throw new Error('PORT must be a whole number from 0 to 65535.');
  }

  const mailOutbox = readMailOutbox(env);
  return {
    host,
    port,
    databasePath: configuredDatabasePath(env),
    secureCookies: readSwitch(env, 'SYNCSLOT_SECURE_COOKIES', false),
    demoData: readSwitch(env, 'SYNCSLOT_DEMO_DATA', true),
    ...(mailOutbox && { mailOutbox }),
  };
}

function readSwitch(env, name, fallback) {
  const value = env[name];
  if (value === undefined) return fallback;
  if (value === '0' || value === '1') return value === '1';
  throw new Error(`${name} must be 0 or 1.`);
}

function readMailOutbox(env) {
  const directory = env.SYNCSLOT_MAIL_OUTBOX;
  if (directory === undefined) return;
  if (!directory.trim()) throw new Error('SYNCSLOT_MAIL_OUTBOX must be a directory path.');
  const url = URL.parse(env.SYNCSLOT_PUBLIC_URL ?? '');
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.pathname !== '/'
    || url.username || url.password || url.search || url.hash) {
    throw new Error('SYNCSLOT_PUBLIC_URL must be the HTTP or HTTPS origin of SyncSlot.');
  }
  return { directory: resolve(directory), publicUrl: url.origin };
}
