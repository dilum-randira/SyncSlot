import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { createSignInThrottle } from './sign-in-throttle.js';

export const sessionLifetime = 24 * 60 * 60;
const accountLinkLifetime = 30 * 60_000;
const resendWindow = 60_000;
const emailState = 'email_verified_at AS emailVerifiedAt, email_verification_required AS emailVerificationRequired';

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
    INSERT INTO customers (id, email, display_name, password_salt, password_hash, email_verification_required)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(email) DO NOTHING
  `);
  const byEmail = database.prepare(`
    SELECT id, email, display_name AS name, role, password_salt AS salt, password_hash AS hash, ${emailState}
    FROM customers WHERE email = ?
  `);
  const insertSession = database.prepare('INSERT INTO customer_sessions VALUES (?, ?, ?)');
  const removeSession = database.prepare('DELETE FROM customer_sessions WHERE token_hash = ?');
  const removeCustomerSessions = database.prepare('DELETE FROM customer_sessions WHERE customer_id = ?');
  const removeExpired = database.prepare('DELETE FROM customer_sessions WHERE expires_at <= ?');
  const activeCustomer = database.prepare(`
    SELECT customers.id, customers.email, display_name AS name, customers.role, ${emailState}
    FROM customer_sessions
    JOIN customers ON customers.id = customer_sessions.customer_id
    WHERE token_hash = ? AND expires_at > ?
  `);

  const updateRole = database.prepare('UPDATE customers SET role = ? WHERE email = ? RETURNING email, role');

  const issueVerification = database.prepare(`
    INSERT INTO email_verification_tokens (customer_id, token_hash, issued_at, expires_at)
    SELECT :id, :hash, :now, :expiresAt FROM customers WHERE id = :id AND email_verified_at IS NULL
    ON CONFLICT(customer_id) DO UPDATE SET
      token_hash = excluded.token_hash, issued_at = excluded.issued_at, expires_at = excluded.expires_at
    WHERE issued_at <= :earliest
    RETURNING expires_at AS expiresAt
  `);
  const pendingVerification = database.prepare('SELECT issued_at AS issuedAt FROM email_verification_tokens WHERE customer_id = ?');
  const takeVerification = database.prepare(`
    DELETE FROM email_verification_tokens WHERE customer_id = ? AND token_hash = ? AND expires_at > ?
    RETURNING customer_id
  `);
  const verifyEmail = database.prepare('UPDATE customers SET email_verified_at = ? WHERE id = ?');

  const removeExpiredResetRequests = database.prepare(`
    DELETE FROM password_reset_requests WHERE identifier_hash IN (
      SELECT identifier_hash FROM password_reset_requests WHERE ends_at <= ? ORDER BY ends_at LIMIT 64
    )
  `);
  const allowResetRequest = database.prepare(`
    INSERT INTO password_reset_requests (identifier_hash, ends_at) VALUES (?, ?)
    ON CONFLICT(identifier_hash) DO UPDATE SET ends_at = excluded.ends_at WHERE ends_at <= ?
    RETURNING identifier_hash
  `);
  const issueReset = database.prepare(`
    INSERT INTO password_reset_tokens (customer_id, token_hash, expires_at)
    SELECT id, ?, ? FROM customers WHERE email = ? AND email_verified_at IS NOT NULL
    ON CONFLICT(customer_id) DO UPDATE SET token_hash = excluded.token_hash, expires_at = excluded.expires_at
    RETURNING expires_at AS expiresAt
  `);
  const activeReset = database.prepare('SELECT 1 FROM password_reset_tokens WHERE token_hash = ? AND expires_at > ?');
  const takeReset = database.prepare(`
    DELETE FROM password_reset_tokens WHERE token_hash = ? AND expires_at > ?
    RETURNING customer_id AS customerId
  `);
  const updatePassword = database.prepare(`
    UPDATE customers SET password_salt = ?, password_hash = ? WHERE id = ?
    RETURNING email
  `);

  function issueSession(customer, priorToken) {
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    removeExpired.run(now);
    if (priorToken) removeSession.run(hashToken(priorToken));
    insertSession.run(hashToken(token), customer.id, now + sessionLifetime * 1000);
    return { customer, token };
  }

  return {
    async register({ email, name, password }, priorToken, requireEmailVerification = false) {
      const id = randomUUID();
      const salt = randomBytes(16);
      const hash = await withCredentialSlot(() => derivePassword(password, salt));
      return transaction(database, () => {
        const { changes } = insert.run(id, email, name, salt.toString('hex'), hash.toString('hex'), Number(requireEmailVerification));
        return changes === 1 ? issueSession({
          id, email, name, role: 'customer', emailVerifiedAt: null, emailVerificationRequired: requireEmailVerification,
        }, priorToken) : undefined;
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

        return transaction(database, () => {
          // Password recovery can commit while scrypt is running.
          const latest = byEmail.get(email);
          if (latest?.id !== account.id || latest.salt !== account.salt || latest.hash !== account.hash) return undefined;

          const { id, name, role, emailVerifiedAt, emailVerificationRequired } = latest;
          const session = issueSession({
            id, email, name, role, emailVerifiedAt, emailVerificationRequired: Boolean(emailVerificationRequired),
          }, priorToken);
          throttle.clear(admission);
          return session;
        });
      });
    },
    requestEmailVerification(id) {
      const now = Date.now();
      const token = randomBytes(32).toString('hex');
      const issued = issueVerification.get({
        id, hash: hashToken(token), now, expiresAt: now + accountLinkLifetime, earliest: now - resendWindow,
      });
      if (issued) return { token, expiresAt: issued.expiresAt };

      const pending = pendingVerification.get(id);
      if (!pending) return {};
      return { retryAfter: Math.max(1, Math.ceil((pending.issuedAt + resendWindow - now) / 1000)) };
    },
    confirmEmailVerification(id, token) {
      return transaction(database, () => {
        const now = Date.now();
        if (!takeVerification.get(id, hashToken(token), now)) return false;
        verifyEmail.run(now, id);
        return true;
      });
    },
    requestPasswordReset(email) {
      return transaction(database, () => {
        const now = Date.now();
        removeExpiredResetRequests.run(now);
        if (!allowResetRequest.get(hashToken(email), now + resendWindow, now)) return;

        const token = randomBytes(32).toString('hex');
        const issued = issueReset.get(hashToken(token), now + accountLinkLifetime, email);
        if (issued) return { token, expiresAt: issued.expiresAt };
      });
    },
    async resetPassword(token, password) {
      const digest = hashToken(token);
      if (!activeReset.get(digest, Date.now())) return false;

      const salt = randomBytes(16);
      const hash = await withCredentialSlot(() => derivePassword(password, salt));
      return transaction(database, () => {
        const reset = takeReset.get(digest, Date.now());
        if (!reset) return false;

        const { customerId } = reset;
        const { email } = updatePassword.get(salt.toString('hex'), hash.toString('hex'), customerId);
        removeCustomerSessions.run(customerId);
        throttle.clearEmail(email);
        return true;
      });
    },
    setRole(email, role) {
      return updateRole.get(role, email);
    },
    current(token) {
      const customer = token ? activeCustomer.get(hashToken(token), Date.now()) : undefined;
      if (customer) customer.emailVerificationRequired = Boolean(customer.emailVerificationRequired);
      return customer;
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
