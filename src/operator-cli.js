import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeEmail } from './customers.js';
import { openStore } from './store.js';

const databasePath = process.env.SYNCSLOT_DB ?? resolve('data/syncslot.sqlite');
const [action, address, ...extra] = process.argv.slice(2);
const role = { grant: 'operator', revoke: 'customer' };
const email = normalizeEmail(address);

if (!Object.hasOwn(role, action) || !email || extra.length) {
  console.error('Usage: npm run operator -- grant|revoke <account-email>');
  process.exitCode = 1;
} else if (!existsSync(databasePath)) {
  console.error('SyncSlot database was not found. Start the app and create the account first.');
  process.exitCode = 1;
} else {
  const store = await openStore(databasePath);
  try {
    const customer = store.customers.setRole(email, role[action]);
    if (customer) {
      console.log(`${customer.email} now has the ${customer.role} role.`);
    } else {
      console.error('Create an account for this email before changing its role.');
      process.exitCode = 1;
    }
  } finally {
    store.close();
  }
}
