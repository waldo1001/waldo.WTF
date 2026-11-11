# Plan: calendar sync window refresh (fix frozen horizon)

## Problem (verified 2026-11-11)

`syncCalendarEvents` ([src/sync/sync-calendar.ts](../../../src/sync/sync-calendar.ts))
opens `/me/calendarView/delta` once with a fixed window
`[enable - 365d, enable + 60d]` and from then on only follows the delta
cursor. A calendarView delta token is bound to the window it was created
with, so the forward horizon never moves. The "nightly horizon refresh"
was deferred in [calendar-overview.md](../calendar-overview.md) and never built.

Live `lake.db` on waldomacmini1 (read-only query):

| account | calendar enabled | latest event `start_at` | events in 2026-11 |
|---|---|---|---|
| account A | 2026-08-18 | 2026-10-17 07:00Z | 0 |
| account B | 2026-08-16 | (1 outlier in Nov) | 1 |

Both delta cursors are current (synced minutes ago), so sync runs fine;
it simply never sees anything past ~enable + 60 days. Every meeting after
~15-17 Oct 2026 is missing, which explains the "Overleg sales" miss.

## Goal

The synced window always reaches at least ~53 days into the future (and
365 days back), without a manual reset, and existing accounts backfill
automatically on the first tick after deploy.

## Approach

Re-baseline the delta cursor periodically:

1. Persist when the current cursor's window was opened
   (`window_start_at` on `sync_state`, schema v20 -> v21, nullable).
2. Each tick: drain the existing cursor as today (keeps removals intact).
3. When the drain reaches a `deltaLink` **and** the baseline is missing
   or older than `CALENDAR_WINDOW_REFRESH_DAYS = 7`, immediately start a
   fresh window `[now - 365d, now + 60d]` in the same tick and store the
   new `window_start_at` with the new cursor.
4. Upserts are idempotent (`upsertEvents`), so re-fetching ~1.3k events
   (~26 Graph pages at 50/page) once a week per account is cheap.
5. Legacy rows (no `window_start_at`) are treated as due, so both live
   accounts backfill on the first tick after deploy. No migration script.

Rejected alternatives:
- Re-baseline every tick: ~26 extra Graph calls per account per 5 min.
- Drop the cursor without draining first: loses removals that happened
  since the last tick.
- Plain `calendarView` (non-delta) poll for the future range only: second
  code path, and removals in that range would need diffing.

## Files to touch

- `src/store/schema.ts` - migration 21: `ALTER TABLE sync_state ADD COLUMN window_start_at INTEGER`.
- `src/store/types.ts` - `SyncStateEntry.windowStartAt?: Date`.
- `src/store/sqlite-message-store.ts`, `src/testing/in-memory-message-store.ts`,
  `src/store/message-store-contract.ts` - round-trip the field. (Changed during
  implementation: `setSyncState` stays a whole-row replace like every other
  field, so omitting `windowStartAt` clears it; the calendar sync passes it on
  every write.)
- `src/sync/sync-calendar.ts` - refresh logic + `CALENDAR_WINDOW_REFRESH_DAYS`.
- `src/sync/sync-calendar.test.ts`, store contract tests.
- `docs/plans/calendar-overview.md` (mark horizon refresh as done), changelog.

## Seams

Clock (injected) drives the age check; `FakeCalendarClient` records the
inputs it was called with (window vs cursor). No new seams.

## RED test list

1. `migrates v20 -> v21 adding nullable sync_state.window_start_at`
2. store contract: `setSyncState round-trips windowStartAt`
3. store contract: `setSyncState without windowStartAt clears a stored one (whole-row replace)`
4. `first sync stores windowStartAt = now with the new cursor`
5. `cursor younger than 7 days: drains cursor only, no window request`
6. `cursor 7+ days old: drains cursor, then opens a fresh [now-365d, now+60d] window in the same tick`
7. `legacy cursor without windowStartAt is refreshed on next tick`
8. `refresh upserts events beyond the old horizon` (the actual bug)
9. `rate limit during refresh keeps the old cursor and its windowStartAt` (retry next tick, no data loss)
10. `410 during refresh clears cursor and windowStartAt` (existing reset path still works)

## Risks

- A refresh tick is slower (~26 extra pages). Within the 5-min tick; 429
  handling already stops cleanly and resumes next tick.
- Re-baseline does not report removals of events that fell out of the
  window at the old end; those are past events and stay as history,
  same as today.
- Deploy runs the v21 migration on the live lake (additive, nullable).

## Out of scope

- Configurable window sizes / refresh interval via env.
- Pruning events older than the 365-day back window.
- Transcript eligibility window (separate job, unaffected).
