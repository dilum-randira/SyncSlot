import { chmod, link, lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { verifyDatabase } from './database-check.js';

export async function backupDatabase(source, destination) {
  return copyDatabase(source, destination);
}

export async function restoreDatabase(source, destination) {
  return copyDatabase(source, destination, (path, { version }) => {
    if (version < 3) return;
    const copy = new DatabaseSync(path);
    try {
      copy.exec('BEGIN');
      copy.exec('DELETE FROM customer_sessions');
      if (version >= 7) copy.exec('DELETE FROM sign_in_attempts');
      if (version >= 8) copy.exec('DELETE FROM email_verification_tokens');
      if (version >= 9) copy.exec('DELETE FROM password_reset_tokens; DELETE FROM password_reset_requests');
      copy.exec('COMMIT');
    } finally {
      copy.close();
    }
  });
}

async function copyDatabase(source, destination, prepareCopy) {
  const target = resolve(destination);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await requireUnusedPath(target);
  const staging = await mkdtemp(join(dirname(target), '.syncslot-copy-'));
  const staged = join(staging, 'database.sqlite');

  try {
    const origin = new DatabaseSync(resolve(source), { readOnly: true });
    try {
      origin.exec('PRAGMA busy_timeout = 5000');
      await backup(origin, staged);
    } finally {
      origin.close();
    }

    const copy = new DatabaseSync(staged);
    try {
      const { journal_mode: journalMode } = copy.prepare('PRAGMA journal_mode = DELETE').get();
      if (journalMode !== 'delete') throw new Error('Could not prepare a standalone database file.');
    } finally {
      copy.close();
    }

    const verified = verifyDatabase(staged);
    if (prepareCopy) prepareCopy(staged, verified);
    await chmod(staged, 0o600);

    const file = await open(staged, 'r+');
    try {
      await file.sync();
    } finally {
      await file.close();
    }

    await requireUnusedPath(target);
    await link(staged, target);
    return verified;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function requireUnusedPath(path) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      await lstat(path + suffix);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    throw new Error(`Destination already has a file at ${path + suffix}. Choose a new path.`);
  }
}
