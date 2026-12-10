import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function createMailOutbox({ directory, publicUrl }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });

  return async ({ email, token, expiresAt }) => {
    const link = new URL('/account', publicUrl);
    link.hash = new URLSearchParams({ verify: token }).toString();
    const message = {
      to: email,
      subject: 'Verify your SyncSlot email',
      link: link.href,
      expiresAt: new Date(expiresAt).toISOString(),
    };
    await writeFile(join(directory, `${randomUUID()}.json`), JSON.stringify(message, null, 2), {
      flag: 'wx', mode: 0o600,
    });
  };
}
