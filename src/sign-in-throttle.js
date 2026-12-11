import { createHash } from 'node:crypto';

const maxAttempts = 5;
const windowMilliseconds = 5 * 60_000;
const cleanupBatch = 64;

export function createSignInThrottle(database) {
  const reserve = database.prepare(`
    INSERT INTO sign_in_attempts (identifier_hash, attempts, ends_at)
    VALUES (:key, 1, :nextExpiry)
    ON CONFLICT(identifier_hash) DO UPDATE SET
      attempts = CASE WHEN ends_at <= :now THEN 1 ELSE attempts + 1 END,
      ends_at = CASE WHEN ends_at <= :now THEN excluded.ends_at ELSE ends_at END
    WHERE ends_at <= :now OR attempts < :limit
    RETURNING ends_at AS endsAt
  `);
  const current = database.prepare('SELECT ends_at AS endsAt FROM sign_in_attempts WHERE identifier_hash = ?');
  const clearEmail = database.prepare('DELETE FROM sign_in_attempts WHERE identifier_hash = ?');
  const clearWindow = database.prepare('DELETE FROM sign_in_attempts WHERE identifier_hash = ? AND ends_at = ?');
  const clearExpired = database.prepare(`
    DELETE FROM sign_in_attempts WHERE identifier_hash IN (
      SELECT identifier_hash FROM sign_in_attempts WHERE ends_at <= ? ORDER BY ends_at LIMIT ?
    )
  `);

  return {
    take(email) {
      const now = Date.now();
      const key = identifierKey(email);
      clearExpired.run(now, cleanupBatch);
      const admitted = reserve.get({ key, nextExpiry: now + windowMilliseconds, now, limit: maxAttempts });
      if (admitted) return { key, endsAt: admitted.endsAt };

      const endsAt = current.get(key)?.endsAt ?? now;
      return { retryAfter: Math.max(1, Math.ceil((endsAt - now) / 1000)) };
    },
    clear({ key, endsAt }) {
      clearWindow.run(key, endsAt);
    },
    clearEmail(email) {
      clearEmail.run(identifierKey(email));
    },
  };
}

function identifierKey(email) {
  return createHash('sha256').update(email).digest('hex');
}
