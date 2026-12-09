import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { createSignInThrottle } from './sign-in-throttle.js';

export const sessionLifetime = 24 * 60 * 60;

const scryptAsync = promisify(scrypt);
const scryptOptions = { N: 2 ** 15, r: 8, p: 3, maxmem: 48 * 1024 * 1024 };
const emptySalt = Buffer.alloc(16);
const emptyHash = Buffer.alloc(64);
let activeDerivations = 0;

export class CredentialsBusy extends Error {}

export function normalizeEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return email.length <= 254 && /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email) ? email : '';
}

export function createCustomerStore(database) {
  const throttle = createSignInThrottle(database);
  const insert = database.prepare(`
    INSERT INTO customers (id, email, display_name, password_salt, password_hash)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(email) DO NOTHING
  `);
  const byEmail = database.prepare(`
    SELECT id, email, display_name AS name, role, password_salt AS salt, password_hash AS hash
    FROM customers WHERE email = ?
  `);
  const insertSession = database.prepare('INSERT INTO customer_sessions VALUES (?, ?, ?)');
  const removeSession = database.prepare('DELETE FROM customer_sessions WHERE token_hash = ?');
  const removeExpired = database.prepare('DELETE FROM customer_sessions WHERE expires_at <= ?');
  const activeCustomer = database.prepare(`
    SELECT customers.id, customers.email, display_name AS name, customers.role
    FROM customer_sessions
    JOIN customers ON customers.id = customer_sessions.customer_id
    WHERE token_hash = ? AND expires_at > ?
  `);

  const updateRole = database.prepare('UPDATE customers SET role = ? WHERE email = ? RETURNING email, role');

  function issueSession(customer, priorToken) {
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    removeExpired.run(now);
    if (priorToken) removeSession.run(hashToken(priorToken));
    insertSession.run(hashToken(token), customer.id, now + sessionLifetime * 1000);
    return { customer, token };
  }

  return {
    async register({ email, name, password }, priorToken) {
      const id = randomUUID();
      const salt = randomBytes(16);
      const hash = await withCredentialSlot(() => derivePassword(password, salt));
      return transaction(database, () => {
        const { changes } = insert.run(id, email, name, salt.toString('hex'), hash.toString('hex'));
        return changes === 1 ? issueSession({ id, email, name, role: 'customer' }, priorToken) : undefined;
      });
    },
    authenticate({ email, password }, priorToken) {
      return withCredentialSlot(async () => {
        const admission = throttle.take(email);
        if (admission.retryAfter) return admission;

        const account = byEmail.get(email);
        const salt = account ? Buffer.from(account.salt, 'hex') : emptySalt;
        const expected = account ? Buffer.from(account.hash, 'hex') : emptyHash;
        const actual = await derivePassword(password, salt);
        if (!timingSafeEqual(actual, expected) || !account) return undefined;

        const { id, name, role } = account;
        return transaction(database, () => {
          const session = issueSession({ id, email, name, role }, priorToken);
          throttle.clear(admission);
          return session;
        });
      });
    },
    setRole(email, role) {
      return updateRole.get(role, email);
    },
    current(token) {
      return token ? activeCustomer.get(hashToken(token), Date.now()) : undefined;
    },
    signOut(token) {
      if (token) removeSession.run(hashToken(token));
    },
  };
}

function derivePassword(password, salt) {
  return scryptAsync(password, salt, 64, scryptOptions);
}

async function withCredentialSlot(operation) {
  if (activeDerivations >= 2) throw new CredentialsBusy();
  activeDerivations++;
  try {
    return await operation();
  } finally {
    activeDerivations--;
  }
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function transaction(database, operation) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
