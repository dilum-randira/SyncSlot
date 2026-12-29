# SyncSlot

SyncSlot is a full-stack room booking system. Its core rule is that only one reservation can own a slot, even when booking requests arrive together.

## Run SyncSlot

Use Node.js 24 or later. From the repository root, run the server and open http://127.0.0.1:3000.

```sh
npm start
```

Select an available time, enter a name and confirm. The app shows the reservation reference. If the connection drops before confirmation, use **Retry booking** in the same tab, including after reloading it. The first startup adds three demo rooms and the next seven calendar days of inventory in Sri Lanka Standard Time. Restarting refreshes the demo schedule and preserves existing reservations in `data/syncslot.sqlite`. The server applies database upgrades automatically at startup.

Set `PORT`, `HOST` or `SYNCSLOT_DB` to override the default port, bind address or SQLite path. The default bind address is loopback. The current build is intended for local testing. For HTTPS through a reverse proxy, set `SYNCSLOT_SECURE_COOKIES=1` so browsers send session cookies over HTTPS. Use the [deployment guide](docs/deployment.md) for operator-only inventory, health probes and shutdown. Public account operation is tracked in the [SDLC plan](docs/sdlc.md).

## Manage your bookings

Open **My bookings** to create an account, sign in, or review the room, time, and reference for each reservation made while signed in. Guest reservations continue to hold their slots and do not transfer into customer accounts. Sign-out invalidates the current session. Sessions expire after 24 hours. After five unsuccessful sign-in checks for the same email, wait until the five-minute window expires. The sign-in page shows the remaining wait. With account mail enabled, a customer can verify their email and use **Forgot password?** to recover access. [Deployment and local testing guide](docs/deployment.md#configure-account-email)

Use **Show bookings** to find current and upcoming, past, or cancelled reservations. **Load more bookings** adds older matches to the list when available.

Choose **Cancel booking** next to an upcoming reservation, then confirm. The cancelled reservation keeps its reference in history and releases its time for someone else to book. Customer cancellation is available for reservations made while signed in, up to the start time.

When upgrading a shared database from an earlier build, stop all SyncSlot processes using that file before starting the new build.

## Manage rooms as an operator

Create an account in **My bookings**, then grant it operator access from the machine hosting SyncSlot. Set `SYNCSLOT_DB` to the same database path used by the server if it uses a custom path.

```sh
npm run operator -- grant operator@example.com
```

Reload **My bookings** and open **Manage rooms** to add a room or edit its name, location, and capacity. Edits keep existing reservations associated with the room. New rooms start with an empty schedule.

Use **Find a booking** in **Manage rooms** and paste the customer’s full reference. The result shows the room, location, time in Sri Lanka Standard Time, and booking status. Guest and cancelled references work the same way. The lookup shows booking details and leaves the reservation untouched.

Open **Schedule** for a room to publish one-hour slots in Sri Lanka Standard Time. Choose **Withdraw** to remove an unbooked slot from customer availability. Choose **Reopen** to publish it again if the time is still free. Booked slots stay published. A withdrawn slot keeps its original start time, so reopening is the way to publish that exact start again.

Use **Publish across dates** to repeat the same start time across an inclusive range of up to 31 calendar days in Sri Lanka Standard Time. Select **Monday to Friday only** to skip weekends. Matching published slots are kept with their existing bookings. If a date conflicts with existing inventory, the entire batch is rolled back and the page shows the date to check.

Use `npm run operator -- revoke operator@example.com` to remove access. The server checks the account’s current role, so changes take effect on existing sessions.

## Back up and recover the database

Use `npm run db -- backup <new-file>` for an online snapshot and `npm run db -- restore <backup> <new-database>` to recover to a separate path. The [database recovery guide](docs/database-recovery.md) covers verification and switching a deployment to a recovered copy.

## Build a release archive

Run the archive build and verify its application and database behavior before deploying. [Release build and acceptance](docs/release.md)

## Rehearse the HTTPS deployment

Run `npm run test:staging` on Linux with NGINX and OpenSSL installed. It runs the booking and account flows against two SyncSlot workers through the supplied reverse proxy. [HTTPS staging guide](docs/staging.md)

## Check booking and cancellation in Chromium

Run the browser suite on Node.js 24 or later.

    npm ci
    npx playwright install --only-shell chromium
    npm run test:browser

On Linux, add `--with-deps` to the browser install command if system libraries are missing. The suite starts a temporary SyncSlot server and checks keyboard booking and cancellation at narrow widths. It covers focus after conflicts and session expiry, retrying lost responses, and reading the cancelled reservation’s original reference. It also checks keyboard password recovery and selected accessibility rules. [Accessibility acceptance](docs/accessibility.md) · [Playwright browser setup](https://playwright.dev/docs/browsers)

## Check the concurrency behavior

```sh
npm test
```

The suite starts two Node processes against one temporary database. It sends 30 HTTP requests for the same slot and verifies one HTTP 201, 29 HTTP 409 responses, and one stored booking after restart. It also verifies that 24 copies of one booking request produce one creation and 23 copies of the original confirmation. Additional checks cover the original schema upgrade, distinct slots, expired inventory, session rotation and expiry, booking history isolation, concurrent cancellation and rebooking, operator access and room edits, and competing schedule changes and bookings.

| Request | Behavior |
| --- | --- |
| `GET /api/availability` | Lists demo rooms and future bookable or booked slots. |
| `POST /api/bookings` with `slotId` and `name` | Creates a guest reservation or links it to the signed-in account. An optional `Idempotency-Key` makes successful submissions safely repeatable. |
| `GET /api/bookings/context` | Returns the current account ID in `owner`, or null for a guest. |
| `POST /api/bookings/submit` with `slotId`, `name`, and `bookingOwner` | Uses the same booking logic and checks that the original account ID or guest value still matches the current session. Send the same `Idempotency-Key` when retrying. |
| `GET /api/bookings` | Lists the signed-in account’s bookings and their statuses. |
| `GET /api/bookings?view=all` | Returns up to 20 of the signed-in account’s bookings per page. Views are `all`, `active` for upcoming and in progress, `past` for completed, and `cancelled`. Pass the response’s `nextBefore` value as `before` with the same view to fetch the next page. A null cursor means the page is the last. |
| `PUT /api/bookings/{id}/cancellation` | Cancels an upcoming reservation owned by the signed-in account. Repeats return the original cancellation timestamp. |
| `POST /api/account` with `name`, `email`, and `password` | Creates an account and starts a session. |
| `GET /api/account` | Reports the current account or a signed-out state. |
| `POST /api/account/email-verification` with `{}` | Requests a verification link for the signed-in account. |
| `PUT /api/account/email-verification` with `token` | Confirms a valid link for the signed-in account that requested it. |
| `POST /api/account/password-reset` with `email` | Accepts a reset request and sends a link to eligible verified addresses through the configured mail transport. |
| `PUT /api/account/password-reset` with `token` and `password` | Consumes a valid reset link, changes the password and revokes existing sessions. |
| `POST /api/session` with `email` and `password` | Signs in and sets a session cookie. HTTP 429 includes `Retry-After` when the sign-in limit is reached. |
| `DELETE /api/session` | Signs out and revokes the session. |
| `GET /api/operator/rooms` | Lists rooms for a signed-in operator. |
| `POST /api/operator/bookings/lookup` with `reference` | Returns one matching booking’s room, location, times and status for a signed-in operator. The response omits customer details. An unknown reference returns HTTP 404. |
| `POST /api/operator/rooms` with `name`, `location`, and `capacity` | Adds a room. |
| `PUT /api/operator/rooms/{id}` with the same fields | Updates the room and retains its ID. |
| `GET /api/operator/rooms/{id}/slots` | Lists the room’s upcoming published, booked, and withdrawn slots. |
| `POST /api/operator/rooms/{id}/slots` with `startsAt` | Publishes a one-hour slot. Send a whole-minute UTC timestamp such as `2027-01-15T04:30:00.000Z`. |
| `PUT /api/operator/rooms/{id}/slots` with `slotId` and `published` | Withdraws or reopens a slot. Overlaps and withdrawal of a booked slot return HTTP 409. |
| `POST /api/operator/rooms/{id}/slots/batch` with `startDate`, `endDate`, `startTime`, and optional `weekdaysOnly` | Publishes one-hour slots across local dates (`YYYY-MM-DD`) at a local `HH:mm` start. Returns the slots and created/existing counts. A conflict returns HTTP 409 with the first conflicting UTC start. |

### Retry an API request

Send a fresh random `Idempotency-Key` with each new booking. Keys accept 32–128 letters, digits, hyphens or underscores. After a timeout, resend the same key, slot ID and name. The first successful request returns HTTP 201. A repeat returns HTTP 200 with the original confirmation and `Idempotency-Replayed: true`. Reusing a successful key with a different slot, trimmed name, or account returns HTTP 409. A guest submission and a signed-in submission have distinct owners for this check. Replaying a cancelled reservation returns its original confirmation with `cancelledAt` and leaves the slot’s current booking intact. An unkeyed request for an already booked slot also returns HTTP 409.

After confirmation or a slot conflict, the booking page reflects the result immediately. Other times can still be selected while availability refreshes. If a refresh fails or times out, **Reload availability** retries it and the server still checks each new reservation.

The browser saves the unconfirmed attempt in the current tab when storage is available. Retry using the original account, or sign out first if the original request was made as a guest. **Forget retry** clears the saved request. Any booking already made still holds its slot.
