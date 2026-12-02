# SyncSlot

SyncSlot is a full-stack room booking system. Its core rule is that only one reservation can own a slot, even when booking requests arrive together.

## Run the first increment

Use Node.js 24 or later. From the repository root, run the server and open http://127.0.0.1:3000.

```sh
npm start
```

Select an available time, enter a name and confirm. The app shows the reservation reference. If the connection drops before confirmation, use **Retry booking** in the same tab to recover the result. The first startup adds three demo rooms and the next seven calendar days of inventory in Sri Lanka Standard Time. Restarting refreshes the demo schedule and preserves existing reservations in `data/syncslot.sqlite`. The server applies database upgrades automatically at startup.

Set `PORT`, `HOST` or `SYNCSLOT_DB` to override the default port, bind address or SQLite path. The default bind address is loopback. The current build supports local booking. Customer accounts, cancellations and operator controls are tracked in the [SDLC plan](docs/sdlc.md).

## Check the concurrency behavior

```sh
npm test
```

The suite starts two Node processes against one temporary database. It sends 30 HTTP requests for the same slot and verifies one HTTP 201, 29 HTTP 409 responses, and one stored booking after restart. It also verifies that 24 copies of one booking request produce one creation and 23 copies of the original confirmation. Additional checks cover the original schema upgrade, distinct slots, invalid requests and expired inventory.

| Request | Behavior |
| --- | --- |
| `GET /api/availability` | Lists demo rooms and future bookable or booked slots. |
| `POST /api/bookings` with `slotId` and `name` | Creates a reservation using a JSON body. An optional `Idempotency-Key` makes successful submissions safely repeatable. |

### Retry an API request

Send a fresh random `Idempotency-Key` with each new booking. Keys accept 32–128 letters, digits, hyphens or underscores. After a timeout, resend the same key, slot ID and name. The first successful request returns HTTP 201. A repeat returns HTTP 200 with the original confirmation and `Idempotency-Replayed: true`. Reusing a successful key with a different slot or trimmed name returns HTTP 409. An unkeyed request for an already booked slot also returns HTTP 409.

The booking UI keeps an unconfirmed submission in the current page. Keep that page open while retrying.
