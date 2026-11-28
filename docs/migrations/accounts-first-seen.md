# accounts-first-seen (schema v24 -> v25, Jarvis F)

Runs automatically at boot through `applyMigrations`; no CLI flag.

## What it does

- `ALTER TABLE accounts ADD COLUMN last_synced_at INTEGER` (NULL until the first tick after deploy).
- `accounts.added_at` := `min(messages.imported_at)` for that account, only where that is earlier
  than the stored value. Before v25 every sync tick overwrote `added_at` with the tick time, so the
  real login dates are gone; the first import is the closest recorded fact.
- From v25 on, the account upsert keeps `min(added_at)` and writes `last_synced_at` each tick.

## Before

Back up the lake with the service stopped (`sqlite3 lake.db ".backup lake.db.pre-v25-<date>"`,
then `pragma quick_check` on the copy).

```sh
sqlite3 "file:/Users/waldo/waldo-wtf/db/lake.db?mode=ro" "PRAGMA user_version; SELECT count(*) FROM accounts;"
```

Expected: `24`, the number of accounts.

## After

```sh
sqlite3 "file:/Users/waldo/waldo-wtf/db/lake.db?mode=ro" \
  "PRAGMA user_version;
   SELECT a.added_at = (SELECT min(imported_at) FROM messages m WHERE m.account = a.username), last_synced_at IS NOT NULL FROM accounts a;"
```

Expected: `25`; `1|0` per account right after boot (`1|1` after the first tick).
Two `list_accounts` calls one tick apart: identical `addedAt`, `lastSyncedAt` moves.

## Rollback

Restore the backup (stop the daemon, swap `lake.db`, remove `-wal`/`-shm`, restart) and deploy the
previous commit. Older code ignores `last_synced_at`, but would start overwriting `added_at` again.
