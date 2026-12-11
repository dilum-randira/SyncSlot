import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createCustomerStore } from '../src/customers.js';
import { migrate } from '../src/migrations.js';

test('a sign-in in progress cannot issue a session after its password changes', async (t) => {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  migrate(database);
  const customers = createCustomerStore(database);
  const credentials = { email: 'race@example.test', password: 'a password before reset' };
  const { customer } = await customers.register({ ...credentials, name: 'Reset race' });

  const signIn = customers.authenticate(credentials);
  // authenticate has read the old credential row and is waiting for scrypt.
  database.prepare('UPDATE customers SET password_salt = hex(randomblob(16)) WHERE id = ?').run(customer.id);

  assert.equal(await signIn, undefined);
});
