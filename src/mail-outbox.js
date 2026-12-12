import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { renderAccountMessage } from './mail-message.js';

export async function createMailOutbox({ directory, publicUrl }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });

  return async (delivery) => {
    const message = renderAccountMessage(publicUrl, delivery);
    await writeFile(join(directory, `${randomUUID()}.json`), JSON.stringify(message, null, 2), {
      flag: 'wx', mode: 0o600,
    });
  };
}
