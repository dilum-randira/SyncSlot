import { resolve } from 'node:path';
import { verifyDatabase } from './database-check.js';
import { backupDatabase, restoreDatabase } from './database-copy.js';

const databasePath = process.env.SYNCSLOT_DB ?? resolve('data/syncslot.sqlite');
const [action, ...paths] = process.argv.slice(2);

try {
  if (action === 'backup' && paths.length === 1) {
    const { version } = await backupDatabase(databasePath, paths[0]);
    console.log(`Backup verified and saved to ${resolve(paths[0])} (schema ${version}).`);
  } else if (action === 'restore' && paths.length === 2) {
    const { version } = await restoreDatabase(paths[0], paths[1]);
    console.log(`Database restored to ${resolve(paths[1])} (schema ${version}). Sign in again after switching to it.`);
  } else if (action === 'verify' && paths.length === 1) {
    const { version } = verifyDatabase(resolve(paths[0]));
    console.log(`SyncSlot schema ${version} passed integrity and foreign key checks.`);
  } else {
    throw new Error('Use npm run db -- backup <file>, verify <file>, or restore <backup> <new-database>.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
