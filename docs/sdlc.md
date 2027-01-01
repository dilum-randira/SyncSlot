# SyncSlot delivery plan

SyncSlot lets people reserve rooms in a shared workspace. A single reservation owns a fixed slot. Customers need clear availability and a confirmation. Workspace operators need to manage inventory and reservations.

## Release acceptance

| Area | Acceptance criterion | Status |
| --- | --- | --- |
| Availability | A customer can choose a room and see future slots with clear time zone and availability labels. | Implemented for demo and operator inventory |
| Availability recovery | A stalled refresh exposes a keyboard retry. After a booking result, other times remain selectable and a known unavailable time remains disabled or disappears until current inventory arrives. | Chromium coverage for timeouts, conflicts and overlapping refreshes |
| Booking | A valid request receives a confirmation that survives a server restart. | Implemented |
| Keyboard booking | A keyboard user can choose a time, correct a name, reach their receipt, retry a lost response, and continue after a slot is taken. | Verified in Chromium at 320 px and 390 px. Manual screen-reader checks pending |
| Concurrency | Simultaneous requests for one slot produce exactly one booking and explicit conflict responses. Requests for different slots succeed independently. | Direct and HTTPS integration coverage |
| Retries | Repeated delivery of one request returns the original confirmation without creating another booking. A same-tab reload preserves an unconfirmed request, and retry requires the original account or guest identity. | API, Chromium and recovered-database HTTPS checks verified |
| Upgrades | Startup preserves reservations written by the original schema while applying migrations. | Automated integration coverage |
| Account sessions | Customers can register, sign in and sign out. Expired sessions cannot view private history or book on an account’s behalf. | Implemented for local testing |
| Sign-in throttling | Repeated unsuccessful sign-ins share an account-level attempt limit across processes and restarts. | Cross-process and browser checks passed |
| Email verification | New accounts in verification mode must complete an expiring, single-use verification link before using the account. | Verified with local delivery, cross-process tests and Chromium |
| Password recovery | A verified customer can use an expiring link once to change their password. Existing sessions end and booking history remains available after sign-in. | Verified with the local outbox and cross-process tests |
| Production email delivery | The release host sends verification and recovery messages through a configured provider and verifies delivery and failure handling. | Resend verified against a local stub. Live inbox pending |
| HTTPS staging | The reverse proxy serves secure sessions, limits account writes per client and preserves booking concurrency across two workers. | Verified locally through NGINX. Release-host rehearsal pending |
| Booking history | Signed-in customers can review their own reservations across sessions, filter current, past or cancelled bookings, and retrieve older pages without duplicates. Guest bookings retain their original status. | API, Chromium and recovered-database acceptance cover private views, stable paging and cancellation history. Manual screen-reader checks pending |
| Cancellation | Customers can cancel upcoming reservations they own. History retains the original receipt and the released slot can have only one replacement booking. | API integration tests and browser flow verified |
| Recovery accessibility | Customers can request a reset, correct the affected password field and reach sign-in using the keyboard. | Chromium flow and automated scanning passed. Manual screen-reader pass pending |
| Keyboard booking management | Customers can sign in, reach history, dismiss or confirm cancellation, and continue after a retry or session expiry. Cancelled bookings keep their references. | Verified in Chromium at 320 px and 390 px, including cancellation results in the accessibility tree |
| Operator room catalog | Locally authorized operators can add and edit rooms. Role changes apply to existing sessions. Room edits keep linked reservations. | API integration tests and browser flow verified |
| Operator booking lookup | An authorized operator can check a guest, active or cancelled booking using its exact reference and read its room, time and status. The response excludes customer details. | Verified across worker processes, in Chromium at 320 px, and after HTTPS database recovery |
| Operator scheduling | Operators can publish, withdraw and reopen upcoming slots. Overlapping published slots and withdrawal of booked inventory are rejected. | API integration tests and browser flow verified |
| Batch scheduling | Operators can publish across dates. Matching slots retain their IDs, and conflicts roll back the whole batch. | API integration tests and browser flow verified |
| Database recovery | A verified final backup preserves booking history and the one-active-booking rule after both workers restart on a recovered database. Public writes pause during cutover. | Verified with the recovery CLI and local HTTPS cutover. Release-host rehearsal pending |
| Booking constraint integrity | Startup, readiness and database verification reject missing or altered active-slot and request-key indexes. A rejected snapshot is never published as a recovery target. | Covered by process, database and packaged HTTPS cutover tests |
| Room schedule integrity | Reject weakened publication triggers, invalid intervals, overlapping published slots in one room and active bookings on withdrawn slots. Recheck inventory after schema changes before accepting bookings or publishing slots. | Two-worker and recovery tests cover rejection and repair. Packaged HTTPS acceptance requires one winner from 12 overlapping publications after cutover. Live host rehearsal pending |
| Deployment checks | Operator-managed deployments start without sample inventory. Liveness, readiness and graceful shutdown are verified in a fresh setup. | Automated process and HTTP coverage |
| Release-host startup and readiness | A read-only check confirms trusted HTTPS, the canonical redirect, and both workers’ readiness on the intended SQLite file and release revision before and after opening public traffic. | systemd unit syntax checked. Unpacked HTTPS acceptance rejects different files and mixed revisions even when both workers are ready. Service startup on the release host awaits authorized host access |
| Release configuration | The pre-opening check verifies both booking routes are gated. The production profile requires secure cookies, operator-managed inventory settings and the correct account mail transport and origin on both workers. | Covered by packaged HTTPS acceptance. Live release-host settings and inbox delivery remain pending |
| Release switch and rollback | While HTTPS is in maintenance, both workers can switch between two packaged revisions on the intended SQLite file. Bookings and receipt replays survive upgrading and rolling back to a schema-compatible release. | Verified on disposable local infrastructure using both archives. Live service rehearsal awaits authorized host access |
| Release installation | Verify the expected Git revision, the manifest, the checksums and the revision inside the archive before staging a release. Concurrent installs publish a single complete directory. | Verified through the two-archive HTTPS release rehearsal. Release-host installation awaits authorized access |
| Archive safety | Release verification requires the runtime entry points under the expected root and rejects traversal paths, links and special files before installation. | Separate checks cover missing runtime files, a file outside the root and a link. Both CLI checks reject a mismatched revision with all required files present |
| Delivery | A fresh checkout builds a checksum-verified archive tied to a Git revision. The unpacked application passes the HTTPS booking race and database cutover. | Verified locally. CI publishes candidates from main after acceptance |

## Milestones

| Dates (Asia/Colombo) | SDLC phase | Outcome |
| --- | --- | --- |
| 2–9 December 2026 | Requirements, design and initial implementation | Establish booking rules, merge a working reservation flow, and verify concurrent booking and retry behavior. |
| 10–23 December 2026 | Implementation | Verify the customer booking and cancellation flows, add operator permissions and room editing, and define slot scheduling rules. |
| 24 December 2026–9 January 2027 | Implementation and integration | Rehearse the deployment and database recovery procedures on the release host. |
| 10–23 January 2027 | Verification | Test concurrency, cancellations, retries and recovery against the release database. Verify accessibility and browser behavior. Verify public registration protections, production mail delivery and account recovery. |
| 24 January–2 February 2027 | Release | Verify setup on a fresh checkout, run the acceptance suite and publish a working release with operational notes. |

## Concurrency design

The first increment uses Node.js and SQLite with a persistent file. Slots are fixed-duration inventory rows. A unique partial index on the slot ID enforces one active booking per slot. The booking write conditionally inserts against a future slot in one statement. The server reports HTTP 409 when another request owns the slot, including when different server processes use the same database file. A stale availability view can race a reservation, so the UI refreshes after a conflict.

SQLite supports the first single-host deployment. Evaluate PostgreSQL if independent app hosts or remote database management become release requirements. The booking insert stores the request key in the same row it uses to claim a slot. The database enforces uniqueness for active slot bookings and preserves request-key uniqueness after cancellation. A matching replay returns the saved receipt even after the slot has elapsed. A changed slot, name, or booking owner with the same key returns HTTP 409.

The booking page gets its guest or account context before the first submission. Each retry sends the original context, slot, name and key to the owner-checked endpoint. The server compares that context with the current session before a write, including when the first request never reached a worker. The browser saves the attempt in session storage before sending and clears it after a definitive result or when the customer chooses **Forget retry**.

The account identity comes from a server-validated session, and the same booking insert saves the associated owner. Existing reservations have no account owner. Session cookies use HttpOnly and SameSite=Strict, with Secure enabled for HTTPS hosting. The database stores salted scrypt password hashes and a hash of each session token. See the [OWASP password storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) and [session management guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).

Cancellation updates an owned, upcoming booking in one database statement. The same write removes the booking from the active-slot index. The booking record and request key remain in history. Repeat cancellations return the first cancellation timestamp, and a replay after cancellation returns the cancelled receipt. Clients that send request keys must use a new key to rebook the slot.

The customer history page loads 20 records at a time. It orders by creation timestamp and booking reference, and uses the last returned reference as a cursor tied to the signed-in account. Older pages continue from that reference when new bookings arrive. The active view groups upcoming and in-progress reservations. Cancelling an upcoming booking moves it to the cancelled view with its original reference.

## Browser acceptance

Availability requests have an eight-second deadline. A newer request supersedes the previous read, so earlier responses cannot replace newer inventory. The page applies definitive booking outcomes before refreshing in the background, preserves usable controls and provides **Reload availability** when the refresh fails.

The booking page moves focus to the reservation form when a customer chooses a time. Persistent status regions announce availability changes and booking results. The Chromium suite checks keyboard focus through refresh, validation, conflict and retry against the application. It also checks that a retry sends the same request key and returns the confirmed reference. Booking management checks cover sign-in, dialog dismissal, confirmation, pending focus, session expiry and recovery of a lost cancellation response. Chromium’s accessibility tree includes the room, updated status, time and original reference at the focus target. Recovery now preserves focus during submission and links field errors to the inputs. Automated scans cover nine customer page states. The next milestone is the manual screen-reader pass for booking, cancellation and recovery. [Accessibility acceptance](accessibility.md) [WCAG status messages guidance](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html) · [WAI modal dialog guidance](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/)

## Operator inventory

New accounts receive the customer role. An administrator with local database access grants or revokes the operator role with the CLI. Operator APIs resolve the session and current role for each request, and room mutations check the role in the database write. Room names at the same location are unique under SQLite’s ASCII case comparison. The room ID stays stable when its details change. New rooms start without slots.

The operator lookup uses the original booking reference, including after cancellation and rebooking. It returns current room information and the reservation’s status without changing the booking. Before a database cutover, record the reference for the rehearsal booking. After reopening, use a fresh operator session to look it up and compare the room, time and status.

Operators publish fixed one-hour slots. A SQLite trigger rejects intervals that overlap another published slot in the same room. Adjacent intervals are allowed. An operator can withdraw an upcoming slot while it has no active booking. The booking statement only claims published slots. A booking and a withdrawal therefore compete for the same inventory under SQLite’s write lock. Reopening checks the schedule again, and historical references retain the original slot ID.

Batch publication uses one immediate SQLite write transaction for up to 31 inclusive Sri Lanka calendar days. It keeps matching published slots, including booked ones. Withdrawn starts and overlapping intervals block the batch. Any new rows created before a conflict are rolled back to keep the schedule consistent.

## Deployment and recovery

The [database recovery guide](database-recovery.md) covers the single-host SQLite setup. Online backups publish a standalone file after schema, integrity, and foreign key checks. Recovery creates a new database file with the original records and clears sessions, temporary sign-in and reset windows, and pending verification and recovery links. The staging suite closes public HTTPS traffic, takes a final backup after both workers stop, and restarts both workers on the recovered path. It checks a booking made after the earlier backup, receipt replay, rejection of the old session and pending reset link, and the one-active-booking rule after reopening.

The backup verifier checks that active-slot uniqueness applies to uncancelled bookings and that request-key uniqueness applies to all keyed bookings, including cancelled ones. Startup and readiness check the same definitions. The HTTPS rehearsal verifies and attempts to restore a disposable snapshot whose SQLite integrity check passes despite an altered constraint. Both commands reject it before the rehearsal continues with a verified snapshot.

Different slot IDs can still describe the same room at overlapping times. Startup and recovery verify the two publication triggers and scan the stored intervals independently. Workers remember the SQLite schema version checked inside the migration transaction. After a schema change they repeat the inventory checks before serving availability, reporting readiness, accepting a booking or accessing the operator schedule. Booking claims and schedule writes take the SQLite writer lock before that check. Normal requests avoid rescanning historical inventory. The recovery rehearsal also races 12 publications with distinct, overlapping start times across the two recovered workers.

The [deployment guide](deployment.md) documents the single-host startup configuration. Disable demo seeding for an operator-managed deployment. Health checks distinguish the HTTP process from database readiness. The process test drains an in-flight reservation on shutdown and checks that the booking survives restart. The HTTPS staging suite also covers account limits, secure cookies, operator publishing, concurrent reservation, cancellation and password recovery through the deployment proxy. [HTTPS staging guide](staging.md)

The sample systemd unit runs one worker per port and shares an environment file and a dedicated state directory. Run the host check while maintenance is active after starting both recovered workers, then run it again after reopening. Each direct loopback worker reports a fingerprint of the canonical file name, device and inode captured at startup. The CLI checks agreement and can check against the intended path. NGINX blocks that loopback-only route. The rehearsal also verifies expected booking references and concurrency on disposable inventory. [Deployment guide](deployment.md#run-two-workers-with-systemd) · [SQLite file naming and journal behavior](https://sqlite.org/howtocorrupt.html#multiple_links_to_the_same_file)

Each packaged worker reads its release revision once at startup. The deployment check compares both reported revisions to the verified archive’s revision or an explicitly supplied commit ID. The HTTPS rehearsal includes one worker reporting a different release revision while both use the intended database and public requests stay in maintenance. [Release build and acceptance](release.md)

The host check also probes both booking endpoints during maintenance with inputs that cannot create a booking. After reopening it confirms public availability and the private readiness route's HTTP 404. The production option names configuration discrepancies per worker without returning the provider key or sender. The packaged rehearsal covers one healthy worker with different settings, then both workers with matching production settings. [Deployment checks](deployment.md#verify-the-running-service)

The code switch rehearsal selects two real unpacked releases through the same `current` symlink used by the deployment. It verifies the expected revision and database while maintenance is active, then confirms an original booking on the candidate. The rollback keeps the same compatible database and verifies the reference for a booking created on the candidate. [Release switch and rollback](deployment.md#switch-or-roll-back-a-release)

## Account recovery

Reset requests share a one-minute cooldown per normalized address across app processes. The database stores hashes of the address and the token in the temporary recovery tables. The 30-minute link is replaced when a new one is issued. Only a verified address can receive a link, and the API returns the same accepted response for eligible, unknown, unverified and recently requested addresses.

A single SQLite transaction consumes the link, updates the password and revokes that account’s sessions. Sign-in rechecks the stored credential under the write lock before issuing a session so an earlier password check cannot issue a session after the reset. The next milestone is to rehearse deployment and database cutover on the authorized release host and verify both account emails in a live test inbox. [OWASP password recovery guidance](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)

## Account mail delivery

Local testing uses the file outbox. Production delivery uses Resend and requires a verified sender, an explicit HTTPS origin and secure cookies. Provider retries reuse the same key, and the public reset response does not wait for the provider. The CLI drains pending deliveries during a graceful stop. The acceptance test starts the CLI with production configuration and verifies both account emails against a local HTTP stub. [Deployment and staging checks](deployment.md#configure-account-email)

## Release packaging

The runtime archive includes the app, proxy configuration and runbooks. The release suite tests the unpacked files and records the exact commit and SHA-256 digest. CI publishes candidates when the application, browser and archive checks pass. Release-host rehearsal, live mail and manual screen-reader checks remain open. [Release build and acceptance](release.md)

The installer stages each verified archive under its revision and publishes it after extraction. The HTTPS rehearsal installs both the baseline and candidate using this command before exercising release selection and rollback. The release upload job verifies the expected revision before publishing the candidate bundle. [Deployment guide](deployment.md#switch-or-roll-back-a-release)

## Increment workflow

Start from current main and pick a usable slice. Put focused commits on a feature branch and verify the relevant release criteria before merging the pull request. Record behavior, tests, and remaining gaps in the PR. Keep setup and release instructions aligned with the implementation.
