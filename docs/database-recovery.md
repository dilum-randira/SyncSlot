# Back up and recover SyncSlot

Run these commands on the SyncSlot host from the repository root with Node.js 24 or later. The commands use the same SQLite database path as the server. The default is `data/syncslot.sqlite`. Set `SYNCSLOT_DB` before taking a backup if the server uses a custom path.

## Back up a running server

```sh
npm run db -- backup data/backups/syncslot-2026-12-08.sqlite
npm run db -- verify data/backups/syncslot-2026-12-08.sqlite
```

Choose a fresh filename for each copy. The backup command uses SQLite’s online backup API to include committed writes from a running database, including those still in the write-ahead log. It validates the snapshot before publishing the file. Verification checks SQLite integrity, foreign keys, and both booking index definitions. A same-named index with a changed uniqueness rule or predicate fails verification. Original databases created before cancellation must still enforce one booking per slot. Keep the backup in an access-controlled directory because it contains reservations, accounts, and password hashes. Creating the destination requires a filesystem that supports hard links. [SQLite online backup documentation](https://sqlite.org/backup.html)

### Verify the room schedule

Startup, backup, verification and restore check the publication triggers introduced in schema 6. A trigger with the expected name but a changed definition fails. SyncSlot also checks the stored rows because restoring a trigger does not repair conflicts that already exist.

- Start and end times must be valid UTC timestamps in the format `2027-01-15T04:30:00.000Z`, with the end after the start.
- Published intervals in one room cannot overlap. Adjacent intervals and simultaneous use of different rooms are valid. Earlier schemas treat every slot as published.
- Withdrawn slots may retain cancelled receipts. An active reservation on a withdrawn slot blocks recovery.

On failure, keep maintenance active and retain the original files. Run `npm run db -- verify <snapshot>` on a separate candidate to identify the failed check. Choose a verified source and reconcile any later bookings and cancellations before reopening. Reinstating a trigger alone cannot resolve overlapping reservations. The commands leave conflicting rows untouched and publish no rejected copy.

## Restore and verify a copy

```sh
npm run db -- restore data/backups/syncslot-2026-12-08.sqlite data/recovered/syncslot.sqlite
npm run db -- verify data/recovered/syncslot.sqlite
```

The recovery target must be a new path. The command rejects existing database files and SQLite sidecar files at that path. It clears sessions, temporary sign-in and password reset limits, and pending verification and reset links in the recovered copy. Verified addresses remain recorded. The source backup and running database remain available.

For a local recovery drill, start the recovered copy on another port. In a POSIX shell, run:

```sh
SYNCSLOT_DB=data/recovered/syncslot.sqlite PORT=3001 npm start
```

In PowerShell, run:

```powershell
$env:SYNCSLOT_DB = 'data/recovered/syncslot.sqlite'
$env:PORT = '3001'
npm start
```

Sign in at `http://127.0.0.1:3001/account` and confirm that the expected history and booking references are present. Use a separate browser profile or private window for the drill to keep its session cookie separate from the original instance.

## Switch both workers to a recovered copy

Start with a verified backup and complete a rehearsal using disposable files. Run `npm run test:staging` on Linux to exercise the cutover through the shipped HTTPS proxy. [Staging setup](staging.md)

1. Create the empty marker file `/etc/nginx/syncslot/maintenance.on` on the proxy host and confirm that the public HTTPS endpoint returns HTTP 503 with `Retry-After`. The supplied site checks the marker on each request.
2. Stop both SyncSlot workers gracefully and wait for them to exit. Pause other processes that can write to the live database. For a planned cutover, take a final backup after all writers stop so it includes bookings made since the earlier online backup.
3. Restore the chosen backup into a fresh destination and verify it. If any inventory check fails, follow the [schedule verification procedure](#verify-the-room-schedule). When recovering from an older backup, account for reservations and cancellations recorded after it before reopening service. Keep the original database and the final backup for reconciliation.
4. Set both workers’ `SYNCSLOT_DB` to the same absolute recovered path. For the supplied systemd instances, edit their shared `/etc/syncslot/service.env`. Start both workers with maintenance still active. From the verified release directory on the host, run `npm run deploy:check -- https://rooms.example.com --maintenance --database /var/lib/syncslot/recovered.sqlite` with the actual origin and recovered path. This verifies the intended database and release revision while public health requests still return HTTP 503 and `Retry-After`. When running the check from a source checkout, add `--revision` with the full intended commit ID.
5. Remove the marker and run the same check without `--maintenance`. Sign in again, compare expected booking references and history, and verify a receipt replay. In **Manage rooms**, use **Find a booking** to compare the room, time and status for the recorded rehearsal reference. Run the booking race only against disposable inventory.

If the worker readiness, database or revision check fails, keep maintenance active. Before reopening, you can stop both recovered workers and restart both on the intact original path when that database is suitable for service. Once the recovered database has accepted new writes, reconcile those writes before switching back to an older copy.

The rehearsal proves that a booking made after the online snapshot appears in the final backup. On the recovered database, the restore invalidates the old session and pending reset link, the same booking reference replays, and competing requests produce one confirmed booking. Writes made after reopening are isolated to the recovered database.
