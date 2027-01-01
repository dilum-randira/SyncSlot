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

For a TLS-terminating reverse proxy, set `SYNCSLOT_SECURE_COOKIES=1` in the service environment and direct users to the proxy’s HTTPS URL. [NGINX setup and staging acceptance suite](staging.md)

## Run two workers with systemd

On Linux, install Node.js 24 or later and unpack a verified release. Place the extracted `syncslot` directory at a root-owned path and point `/opt/syncslot/current` to it. The unit expects Node at `/usr/bin/node`. Adjust `ExecStart` to the installed absolute path if needed.

For a first install, create the `syncslot` system user and group. From the unpacked release directory, install the unit and the shared environment file.

```sh
sudo useradd --system --user-group --home-dir /var/lib/syncslot --shell /usr/sbin/nologin syncslot
sudo install -d -m 0755 /etc/syncslot
sudo install -m 0644 deploy/systemd/syncslot@.service /etc/systemd/system/syncslot@.service
sudo install -m 0600 deploy/systemd/service.env.example /etc/syncslot/service.env
sudoedit /etc/syncslot/service.env
sudo systemd-analyze verify /etc/systemd/system/syncslot@.service
sudo systemctl daemon-reload
sudo systemctl enable --now syncslot@3001.service syncslot@3002.service
```

Use your real HTTPS origin and configure delivery credentials before public registration. The instances share the environment file and SQLite path, and each instance name sets its loopback port. systemd creates `/var/lib/syncslot` with access for the service account. Keep the active database, its sidecar files and recovery destinations under that directory for this unit. Run database and operator commands as the `syncslot` account with the configured `SYNCSLOT_DB` so the commands and workers can access the same files.

Stop both instances before changing the active database or upgrading a release. Use `journalctl -u syncslot@3001 -u syncslot@3002` to inspect startup and shutdown. [systemd service settings](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html) · [systemd execution settings](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)

## Switch or roll back a release

From a trusted SyncSlot checkout on the Linux host, install the candidate bundle with GNU tar available. Set `bundle` to the directory containing the candidate metadata and archive, and `revision` to the full commit ID from the workflow run.

```sh
sudo npm run deploy:install -- "$bundle" /opt/syncslot "$revision"
```

The installer verifies the bundle, extracts it into a temporary directory, and publishes `/opt/syncslot/releases/<revision>` only after extraction succeeds. The active `current` link changes when you select a release. Keep the previous verified directory for rollback and ensure the SyncSlot service account can read both releases. [Verify a release archive](release.md#verify-and-start-the-archive)

1. Enable the NGINX maintenance marker. Confirm the HTTPS entry point returns HTTP 503, then stop both systemd instances and take a verified backup of the live SQLite database. [Database backup and maintenance](database-recovery.md)
2. From the source checkout or a verified runtime directory that includes the selector, run `sudo npm run deploy:select -- /opt/syncslot "$revision"` with the full intended commit ID. The selector checks the installed revision and switches the `current` symlink atomically. Record the previous release from the command’s JSON output.
3. Start both instances with the same database path. Run `npm run deploy:check -- "$origin" --maintenance --database "$database" --revision "$revision"` from the verified release directory. For a public registration rollout, add `--production`. Remove the marker after the check passes and repeat it without `--maintenance`.
4. Sign in, verify the original rehearsal receipt, and confirm a booking on disposable inventory. For a code rollback, repeat the maintenance and worker checks with the previous compatible revision and the same database. Confirm that the booking made on the candidate is still present.

The tested rollback uses two releases with a compatible SQLite schema. If an earlier release cannot open the current schema, keep maintenance active and use the recovery procedure. Reconcile new writes before switching to an older snapshot. [Database recovery](database-recovery.md#switch-both-workers-to-a-recovered-copy)

## Verify the running service

From a second terminal, check the liveness and readiness routes:

```sh
curl -fsS http://127.0.0.1:3001/healthz
curl -fsS http://127.0.0.1:3001/readyz
```

Liveness returns HTTP 200 when the process responds. Readiness checks the SQLite version and reads the room, slot and booking tables. Startup and any subsequent schema change trigger verification of booking indexes, publication triggers and stored inventory. Readiness returns HTTP 503 on failure. Availability, operator schedule reads and writes, and new booking submissions also return HTTP 503 with `inventory_unavailable` when those inventory checks fail. The booking page retains the pending request for retry.

Keep maintenance active during repairs. Ordinary data edits outside SyncSlot may leave SQLite's schema version unchanged. Stop the workers and follow the [database verification procedure](database-recovery.md#verify-the-room-schedule) before bringing a repaired database back into service.

After configuring NGINX, run the read-only deployment check from the release directory on the host.

```sh
npm run deploy:check -- https://rooms.example.com
```

The command prints JSON for the canonical HTTP redirect, the public HTTPS health, readiness and availability routes, and both loopback workers. It also verifies that the internal readiness route returns 404 through the public proxy. It fails if the workers are ready but use different SQLite files. Add `--database /var/lib/syncslot/syncslot.sqlite` with the expected path to check that both are using that specific file. Run as the service account if the database directory is restricted. Any failure sets a nonzero exit status.

From an unpacked release, the command expects both workers to report the archive’s full Git revision. Pass `--revision <full-commit-id>` to verify a specific candidate from the release bundle’s `release.json`, including when running the check from a source checkout. A worker with a different or missing revision fails this check. Run it with `--maintenance` before reopening traffic and without that flag after reopening. In maintenance mode, the probe requires cache-disabled HTTP 503 responses with `Retry-After` on the public health routes and both booking endpoints. Its booking probes omit the slot and customer name and cannot create reservations.

Add `--production` before opening a deployment to public registration. Both workers must report secure cookies, demo seeding disabled, the Resend transport and a mail-link origin that matches the checked HTTPS origin. Failures list the settings to correct per worker. The check does not send email. Complete the live inbox rehearsal separately. Older releases without the configuration report can use the base deployment check during a schema-compatible rollback.

Use `--http-port` and two `--worker-port` options if your deployment uses other ports. Node.js verifies the HTTPS certificate. For a private staging CA, point `NODE_EXTRA_CA_CERTS` to its PEM file when starting the command. The shipped NGINX configuration blocks the direct loopback route that reports database identity and release revision. The public health routes report status only. [Node.js CA configuration](https://nodejs.org/download/release/v24.11.0/docs/api/cli.html#node_extra_ca_certsfile)

Open `http://127.0.0.1:3001/account`, register an account, then run the operator grant command from the same repository in the second terminal. Set `SYNCSLOT_DB` in that terminal to the same path used by the service.

```sh
npm run operator -- grant operator@example.com
```

Replace `operator@example.com` with the registered address. Add a room, publish a slot and confirm a booking. Restart using the same database and check the booking in **My bookings**.

## Sign-in limits

SyncSlot allows five credential checks per normalized email address in a five-minute window. The SQLite file shares the limit across all app processes and keeps it through restart. A successful sign-in clears its window. An exhausted window returns HTTP 429 with `Retry-After` in seconds. The same responses apply to known and unknown addresses.

For an internet-facing rollout, also verify client-based request limits at the reverse proxy. The application limit applies to one submitted address at a time. [OWASP authentication guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html#login-throttling)

## Configure account email

SyncSlot can send verification and password reset links through Resend. Verify a sending domain you control and keep click tracking disabled for that domain so account links go directly to SyncSlot. Use a sending-only API key scoped to the sending domain. [Resend domain guide](https://resend.com/docs/dashboard/domains/introduction) · [Resend API keys](https://resend.com/docs/dashboard/api-keys/introduction)

Inject `SYNCSLOT_RESEND_API_KEY` through the service manager’s secret configuration. Use the same sender, origin and cookie settings for every process serving the deployment.

```sh
export SYNCSLOT_MAIL_FROM=accounts@mail.example.com
export SYNCSLOT_PUBLIC_URL=https://rooms.example.com
export SYNCSLOT_SECURE_COOKIES=1
export SYNCSLOT_DEMO_DATA=0
node src/server.js
```

Set the sender to a single mailbox on the verified domain and the public URL to SyncSlot’s HTTPS origin. Leave `SYNCSLOT_MAIL_OUTBOX` unset in this mode. The process rejects incomplete mail configuration before opening its database.

SyncSlot makes at most two attempts per message. Each attempt has a two-second timeout, and transient failures reuse the original idempotency key. It respects short provider retry windows within the shutdown deadline. Anonymous reset requests return before remote delivery completes. A hard restart may interrupt a pending message. Users can request another link after the one-minute cooldown. [Resend idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys) · [Resend rate limits](https://resend.com/docs/api-reference/rate-limit)

### Rehearse mail delivery on staging

1. Sign up with an authorized test mailbox and request a verification link. In the delivered message, check the HTTPS hostname and open the link to verify the account.
2. Sign out, request a reset, and check that the latest message changes the password once. Sign in again and check that existing bookings are still present.
3. Check service logs and provider delivery status if a message is missing. In staging, simulate a provider failure with a deliberately invalid test key, check that verification reports a retryable error and that recovery still returns its generic response, then restore the staging key.
4. Check that reverse proxy limits apply to a client sending repeated registration, sign-in and reset requests. An exhausted per-process mail capacity returns a generic HTTP 503 for both known and unknown reset addresses.

The local suite checks the provider adapter with an HTTP stub and the proxy limits through NGINX. Live inbox delivery and rate limits on the release host still need verification.

## Test email verification locally

Enable the development outbox and give links a fixed origin. The application writes messages to local JSON files. Leave the Resend key and sender unset in this mode.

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

Start `node src/server.js` directly under the service manager so the Node process receives shutdown signals. On a POSIX host, send SIGTERM to stop accepting new connections and give active requests and pending mail up to 10 seconds to finish. For an interactive process, use Ctrl+C. After shutdown, use the [database recovery guide](database-recovery.md) for backups, restores and database cutover. [Node.js HTTP server reference](https://nodejs.org/download/release/v24.11.0/docs/api/http.html#serverclosecallback)
