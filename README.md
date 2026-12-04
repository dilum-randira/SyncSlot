# SyncSlot

SyncSlot is a full-stack room booking system. Its core rule is that only one reservation can own a slot, even when booking requests arrive together.

## Run SyncSlot

Use Node.js 24 or later. From the repository root, run the server and open http://127.0.0.1:3000.

```sh
npm start
```

Select an available time, enter a name and confirm. The app shows the reservation reference. If the connection drops before confirmation, use **Retry booking** in the same tab to recover the result. The first startup adds three demo rooms and the next seven calendar days of inventory in Sri Lanka Standard Time. Restarting refreshes the demo schedule and preserves existing reservations in `data/syncslot.sqlite`. The server applies database upgrades automatically at startup.

Set `PORT`, `HOST` or `SYNCSLOT_DB` to override the default port, bind address or SQLite path. The default bind address is loopback. The current build is intended for local testing. For HTTPS through a reverse proxy, set `SYNCSLOT_SECURE_COOKIES=1` so browsers send session cookies over HTTPS. Public account operation and slot scheduling are tracked in the [SDLC plan](docs/sdlc.md).

## Manage your bookings

Open **My bookings** to create an account, sign in, or review the room, time, and reference for each reservation made while signed in. Guest reservations continue to hold their slots and do not transfer into customer accounts. Sign-out invalidates the current session. Sessions expire after 24 hours. This build uses email as a sign-in identifier. Email verification and password reset are planned.

Choose **Cancel booking** next to an upcoming reservation, then confirm. The cancelled reservation keeps its reference in history and releases its time for someone else to book. Customer cancellation is available for reservations made while signed in, up to the start time.

When upgrading a shared database from an earlier build, stop all SyncSlot processes using that file before starting the new build.

## Manage rooms as an operator

Create an account in **My bookings**, then grant it operator access from the machine hosting SyncSlot. Set `SYNCSLOT_DB` to the same database path used by the server if it uses a custom path.

```sh
npm run operator -- grant operator@example.com
```

Reload **My bookings** and open **Manage rooms** to add a room or edit its name, location, and capacity. Edits keep existing reservations associated with the room. New rooms start with an empty schedule until slot management is available.

Use `npm run operator -- revoke operator@example.com` to remove access. The server checks the account’s current role, so changes take effect on existing sessions.

## Check the concurrency behavior

```sh
npm test
```

The suite starts two Node processes against one temporary database. It sends 30 HTTP requests for the same slot and verifies one HTTP 201, 29 HTTP 409 responses, and one stored booking after restart. It also verifies that 24 copies of one booking request produce one creation and 23 copies of the original confirmation. Additional checks cover the original schema upgrade, distinct slots, expired inventory, session rotation and expiry, booking history isolation, concurrent cancellation and rebooking, and operator access and room edits.

| Request | Behavior |
| --- | --- |
| `GET /api/availability` | Lists demo rooms and future bookable or booked slots. |
| `POST /api/bookings` with `slotId` and `name` | Creates a guest reservation or links it to the signed-in account. An optional `Idempotency-Key` makes successful submissions safely repeatable. |
| `GET /api/bookings` | Lists the signed-in account’s bookings and their statuses. |
| `PUT /api/bookings/{id}/cancellation` | Cancels an upcoming reservation owned by the signed-in account. Repeats return the original cancellation timestamp. |
| `POST /api/account` with `name`, `email`, and `password` | Creates an account and starts a session. |
| `GET /api/account` | Reports the current account or a signed-out state. |
| `POST /api/session` with `email` and `password` | Signs in and sets a session cookie. |
| `DELETE /api/session` | Signs out and revokes the session. |
| `GET /api/operator/rooms` | Lists rooms for a signed-in operator. |
| `POST /api/operator/rooms` with `name`, `location`, and `capacity` | Adds a room. |
| `PUT /api/operator/rooms/{id}` with the same fields | Updates the room and retains its ID. |

### Retry an API request

Send a fresh random `Idempotency-Key` with each new booking. Keys accept 32–128 letters, digits, hyphens or underscores. After a timeout, resend the same key, slot ID and name. The first successful request returns HTTP 201. A repeat returns HTTP 200 with the original confirmation and `Idempotency-Replayed: true`. Reusing a successful key with a different slot, trimmed name, or account returns HTTP 409. A guest submission and a signed-in submission have distinct owners for this check. Replaying a cancelled reservation returns its original confirmation with `cancelledAt` and leaves the slot’s current booking intact. An unkeyed request for an already booked slot also returns HTTP 409.

The booking UI keeps an unconfirmed submission in the current page. Keep that page open while retrying.
