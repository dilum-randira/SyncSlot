# Deploy SyncSlot on one host

Use Node.js 24 or later and a writable local disk. Keep every SyncSlot process that serves one inventory on the same host and point each one to the same SQLite file. Run the application from the repository root.

## Configure the service

| Setting | Default | Deployment use |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind to loopback when a reverse proxy runs on the same host. |
| `PORT` | `3000` | Choose a port for each process. Use `0` to let the OS choose a port during local testing. |
| `SYNCSLOT_DB` | `data/syncslot.sqlite` | Point the app and the database and operator commands to the same file. Prefer an absolute path for a service. |
| `SYNCSLOT_DEMO_DATA` | `1` | Set to `0` for operator-managed inventory. Existing rooms, slots and bookings are retained when demo seeding is disabled. |
| `SYNCSLOT_SECURE_COOKIES` | `0` | Set to `1` when users connect through HTTPS. Keep `0` for direct local HTTP testing. |

For a local deployment check from a POSIX shell, run the process with a new database filename:

```sh
export SYNCSLOT_DB=data/operator.sqlite
export SYNCSLOT_DEMO_DATA=0
export HOST=127.0.0.1
export PORT=3001
node src/server.js
```

For PowerShell:

```powershell
$env:SYNCSLOT_DB = 'data/operator.sqlite'
$env:SYNCSLOT_DEMO_DATA = '0'
$env:HOST = '127.0.0.1'
$env:PORT = '3001'
node src/server.js
```

For a TLS-terminating reverse proxy, set `SYNCSLOT_SECURE_COOKIES=1` in the service environment and direct users to the proxy’s HTTPS URL.

## Verify the running service

From a second terminal, check the liveness and readiness routes:

```sh
curl -fsS http://127.0.0.1:3001/healthz
curl -fsS http://127.0.0.1:3001/readyz
```

Liveness returns HTTP 200 when the process responds. Readiness checks the SQLite schema version and reads the room, slot and booking tables. It returns HTTP 503 if those checks fail. The automated suite separately tests reservation writes.

Open `http://127.0.0.1:3001/account`, register an account, then run the operator grant command from the same repository in the second terminal. Set `SYNCSLOT_DB` in that terminal to the same path used by the service.

```sh
npm run operator -- grant operator@example.com
```

Replace `operator@example.com` with the registered address. Add a room, publish a slot and confirm a booking. Restart using the same database and check the booking in **My bookings**.

## Sign-in limits

SyncSlot allows five credential checks per normalized email address in a five-minute window. The SQLite file shares the limit across all app processes and keeps it through restart. A successful sign-in clears its window. An exhausted window returns HTTP 429 with `Retry-After` in seconds. The same responses apply to known and unknown addresses.

For an internet-facing rollout, also verify client-based request limits at the reverse proxy. The application limit applies to one submitted address at a time. [OWASP authentication guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html#login-throttling)

## Test email verification locally

Enable the development outbox and give links a fixed origin. The application writes messages to local JSON files. Production mail delivery remains a release task.

```sh
export SYNCSLOT_MAIL_OUTBOX=data/mail-outbox
export SYNCSLOT_PUBLIC_URL=http://127.0.0.1:3000
npm start
```

Use the URL and port where SyncSlot is running. In PowerShell set the same values with `$env:SYNCSLOT_MAIL_OUTBOX` and `$env:SYNCSLOT_PUBLIC_URL`.

1. Create an account under **My bookings** and select **Request verification link**.
2. Open the `link` from the newest message for that address in the outbox. Keep the folder private because unused links contain credentials.
3. Sign in with the same account if prompted, then select **Verify email**.
4. Check that booking history and booking on the account are now available.

Links expire after 30 minutes. Requesting a replacement after the one-minute resend window invalidates the previous link. An account created while verification is enabled must complete it before it can book while signed in. Earlier accounts and guest bookings keep their current access. [OWASP email verification guidance](https://cheatsheetseries.owasp.org/cheatsheets/Email_Validation_and_Verification_Cheat_Sheet.html#email-ownership-verification)

## Test password recovery locally

1. Enable the development outbox and verify an account using the steps above.
2. Sign out, choose **Forgot password?** under **My bookings**, and enter that account’s email.
3. Open the link in the **Reset your SyncSlot password** message, choose and confirm a new password, then sign in.
4. Check that the previous password and sessions fail and that the booking history is still present.

Only an account with a verified address receives a reset link. Earlier accounts can verify their address while signed in. Requests show the same confirmation for verified, unverified, unknown and recently requested addresses. Allow one minute before requesting again. The latest link lasts 30 minutes and can be used once. Recovery ends all sessions for that account and clears its temporary sign-in limit. [OWASP password recovery guidance](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)

Use the file outbox for local testing. Keep the directory outside publicly served paths and restrict access to it. Delete expired test messages when they are no longer needed. Before internet-facing registration, verify production email delivery, request limits at the proxy, and consistent responses under delivery failures and load.

## Stop or upgrade

Start `node src/server.js` directly under the service manager so the Node process receives shutdown signals. On a POSIX host, send SIGTERM to stop accepting new connections and give active requests up to 10 seconds to finish. For an interactive process, use Ctrl+C. After shutdown, use the [database recovery guide](database-recovery.md) for backups, restores and database cutover. [Node.js HTTP server reference](https://nodejs.org/download/release/v24.11.0/docs/api/http.html#serverclosecallback)
