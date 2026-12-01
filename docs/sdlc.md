# SyncSlot delivery plan

SyncSlot lets people reserve rooms in a shared workspace. A single reservation owns a fixed slot. Customers need clear availability and a confirmation. Workspace operators need to manage inventory and reservations.

## Release acceptance

| Area | Acceptance criterion | Status |
| --- | --- | --- |
| Availability | A customer can choose a room and see future slots with clear time zone and availability labels. | Implemented for demo inventory |
| Booking | A valid request receives a confirmation that survives a server restart. | Implemented |
| Concurrency | Simultaneous requests for one slot produce exactly one booking and explicit conflict responses. Requests for different slots succeed independently. | Automated integration coverage |
| Retries | Repeated delivery of one request returns the original confirmation without creating another booking. | Planned |
| Management | Customers can view and cancel their reservations. Operators can manage rooms and available slots with authorized access. | Planned |
| Delivery | A fresh checkout runs using documented commands. Release checks cover the customer flow, database integrity, recovery and operational setup. | Planned |

## Milestones

| Dates (Asia/Colombo) | SDLC phase | Outcome |
| --- | --- | --- |
| 2–9 December 2026 | Requirements, design and initial implementation | Establish booking rules and merge a working room reservation flow with a concurrency test. |
| 10–23 December 2026 | Implementation | Add authorization, booking history, cancellation and request idempotency. |
| 24 December 2026–9 January 2027 | Implementation and integration | Add operator scheduling, inventory management and database migrations. Confirm the target deployment topology. |
| 10–23 January 2027 | Verification | Test concurrency, cancellations, retries and recovery against the release database. Verify accessibility and browser behavior. |
| 24 January–2 February 2027 | Release | Verify setup on a fresh checkout, run the acceptance suite and publish a working release with operational notes. |

## Concurrency design

The first increment uses Node.js and SQLite with a persistent file. Slots are fixed-duration inventory rows. A database uniqueness constraint on the booking's slot ID is the authority for ownership. The booking write conditionally inserts against a future slot in one statement. The server reports HTTP 409 when another request owns the slot, including when different server processes use the same database file. A stale availability view can race a reservation, so the UI refreshes after a conflict.

SQLite supports the first single-host deployment. Evaluate PostgreSQL if independent app hosts or remote database management become release requirements. Cancellation and retries need explicit invariants and tests before changing the data model.

## Increment workflow

Start from current main and pick a usable slice. Put focused commits on a feature branch and verify the relevant release criteria before merging the pull request. Record behavior, tests, and remaining gaps in the PR. Keep setup and release instructions aligned with the implementation.
