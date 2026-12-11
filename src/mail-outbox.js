import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const accountMessages = new Map([
  ['verify', { path: '/account', subject: 'Verify your SyncSlot email' }],
  ['reset', { path: '/reset', subject: 'Reset your SyncSlot password' }],
]);

export async function createMailOutbox({ directory, publicUrl }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });

  return async ({ purpose, email, token, expiresAt }) => {
    const { path, subject } = accountMessages.get(purpose);
    const link = new URL(path, publicUrl);
    link.hash = new URLSearchParams({ [purpose]: token }).toString();
    const message = {
      to: email,
      subject,
      link: link.href,
      expiresAt: new Date(expiresAt).toISOString(),
    };
    await writeFile(join(directory, `${randomUUID()}.json`), JSON.stringify(message, null, 2), {
      flag: 'wx', mode: 0o600,
    });
  };
}
