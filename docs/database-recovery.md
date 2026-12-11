# Back up and recover SyncSlot

Run these commands on the SyncSlot host from the repository root with Node.js 24 or later. The commands use the same SQLite database path as the server. The default is `data/syncslot.sqlite`. Set `SYNCSLOT_DB` before taking a backup if the server uses a custom path.

## Back up a running server

```sh
npm run db -- backup data/backups/syncslot-2026-12-08.sqlite
npm run db -- verify data/backups/syncslot-2026-12-08.sqlite
```

Choose a fresh filename for each copy. The backup command uses SQLite’s online backup API to include committed writes from a running database, including those still in the write-ahead log. It validates the snapshot before publishing the file. Keep the backup in an access-controlled directory because it contains reservations, accounts, and password hashes. Creating the destination requires a filesystem that supports hard links. [SQLite online backup documentation](https://sqlite.org/backup.html)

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

## Switch a deployment to a recovered copy

1. Record the backup’s date and confirm which reservations were made after that backup.
2. Verify the recovered copy and complete the drill above.
3. Stop the drill server and all application processes using the original database.
4. Set `SYNCSLOT_DB` to the recovered path on each application process and restart them. Keep the original database files for reconciliation.
5. Sign in again, check booking history, and verify that the same slot cannot be confirmed twice.

To verify the exact recovery behavior in a fresh checkout, run `npm test`. The online recovery test exercises two live processes, signed-in bookings, cancellation, replay, and competing requests after restore.
