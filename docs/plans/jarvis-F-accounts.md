# Plan F - accounts: stable addedAt, vanished-account finding, one sync per account

Status: **Approved by user 2026-11-28**, with one change before the build: **no dedupe**. The
guest tenant profile of the second account reaches Teams chats in that tenant (Teams and Viva
request tokens per tenant profile), so syncing only the home profile would stop them. Both
profiles keep syncing; the tick log reports accounts and profiles separately. Per-source dedupe
(Outlook/calendar once per user) is a possible later item. Built by the orchestrator session.

Vanished-account rule as built: an account is `account-missing-from-auth` when its
`last_synced_at` lags the newest account's by more than 1 hour, or it has none while another
account has one (that can show briefly during the very first tick after the upgrade).

## Findings (live, read-only, 2026-11-28; usernames masked)

1. **The "missing" account is listed.** `accounts` holds 4 rows: the work account, a second
   account, and two accounts in the secondary tenant, including the sponsoring account
   (outlook and teams synced 12:40Z today). `list_accounts` returns those 4.
2. **Where "5" comes from.** MSAL `getAllAccounts()` returns **5** entries for the 4 accounts in
   the token cache: the second account has two tenant profiles (its home tenant and a guest
   profile in a second tenant, same `homeAccountId`). The scheduler iterates all 5, so that
   account is synced **twice per tick**: once per tenant profile, writing the same message rows
   and the same `sync_state` keys (username, source). The tick log "5 account(s)" counts entries,
   not users. `diagnose_sync_health` sees per-(account, source) health only, so it reports
   healthy.
3. **addedAt.** `SyncScheduler.runOnce` calls `upsertAccount({addedAt: clock.now()})` every tick
   ([sync-scheduler.ts:97](../../src/sync/sync-scheduler.ts#L97)) and the upsert sets
   `added_at = excluded.added_at`
   ([sqlite-message-store.ts:283](../../src/store/sqlite-message-store.ts#L283)). The original
   dates are gone.

## Goal

- `addedAt` = first seen, stable across ticks.
- New `lastSyncedAt` on `list_accounts` items (ISO, the last tick that saw the account in the
  auth cache). Absent = never synced since this change.
- An account known in `accounts` but no longer in the auth cache becomes a
  `diagnose_sync_health` finding (severity warn, remediation: re-add the account, which needs a
  device-code login by the user; the finding never triggers one).
- ~~One sync per username per tick~~ dropped (see status). The tick log counts distinct
  usernames as accounts and MSAL entries as profiles.

## What existing rows get

`added_at` is restored to the **first time the lake stored data for that account**:
`min(imported_at)` over its messages (2026-04-14 for three accounts, 2026-04-20 for the
sponsoring account). That is a recorded fact (first import), not the real "added" moment,
and the changelog and tool description say so. Accounts without messages keep their current value.

## Schema

Migration 25: `ALTER TABLE accounts ADD COLUMN last_synced_at INTEGER`; backfill `added_at`
from `min(messages.imported_at)` per account where smaller than the current value.
Upsert changes to `added_at = min(accounts.added_at, excluded.added_at)` and a separate
`last_synced_at` write.

## Contract

| Field | Where | Shape | Absent means |
|---|---|---|---|
| `addedAt` | list_accounts item (existing) | ISO | - (meaning changes from "last tick" to "first seen", value only) |
| `lastSyncedAt` | list_accounts item | ISO | not synced since this change |
| finding `account_missing_from_auth` | diagnose_sync_health findings | existing Finding shape | - |

Top-level `{count, accounts}` unchanged and pinned.

## Files

`src/store/schema.ts`, `src/store/sqlite-message-store.ts`, `src/store/message-store.ts` +
contract + in-memory store, `src/store/types.ts`, `src/sync/sync-scheduler.ts`,
`src/mcp/tools/list-accounts.ts`, `src/mcp/tools/diagnose-sync-health.ts` (+ tests),
docs (changelog, user guide, migration recipe + INDEX).

## RED tests

1. list_accounts pins `{count, accounts}` and item keys `username, displayName?, addedAt`.
2. Two ticks with different clocks leave `addedAt` unchanged; `lastSyncedAt` moves.
3. Migration 25 sets `added_at` to the earliest message `imported_at` per account; idempotent.
4. Tick summary counts distinct usernames as accounts and MSAL entries as profiles.
5. diagnose_sync_health emits `account_missing_from_auth` for an `accounts` row absent from
   `auth.listAccounts()`; none when all present.

## Live proof

Two `list_accounts` calls one tick apart: identical `addedAt`, `lastSyncedAt` moved; the tick
log shows 4 accounts; diagnose_sync_health shows no missing-account finding.

## Out of scope

Any login, adding or removing accounts; removing the guest tenant profile from the cache.
