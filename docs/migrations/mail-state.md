# mail-state

**Status**: active
**Added**: 2026-11-28
**One-line**: Schema v23 -> v24. Adds Outlook mail-state columns
(`flag_status`, `importance`, `categories_json`, `location`,
`location_changed_at`, `internet_message_id` + index), fills `is_read` and the
new columns from `raw_json`. Runs automatically at boot (about 10 s on the live
lake).

## Why

Jarvis facts item D ([plan](../plans/jarvis-D-mail-state.md)). What the owner
did to a mail in Outlook (read, flagged, categorised, archived, deleted) now
reaches `search`, `get_thread` and `get_recent_activity`, and mail that leaves
Inbox / Sent Items is kept as a slim tombstone instead of being deleted
(retention option C).

- `is_read` (exists since v1, NULL on every Outlook row before v24),
  `flag_status`, `importance`, `categories_json`: copied from the stored Graph
  payload. NULL = unknown.
- `location`: `inbox` or `sentItems` for every Outlook row with a payload (all
  of them sit in a synced folder before v24). The Inbox folder of an account is
  the `parentFolderId` of its `from_me = 0` rows, so owner-sent mail sitting in
  the Inbox (since item A `from_me = 1`) stays `inbox`. Later the sync writes
  `archive` / `deletedItems` / `junk` / `otherFolder` / `deleted` / `removed`
  for mail that leaves.
- `internet_message_id`: lookup key to find a moved mail (Graph ids change on
  a move). Never returned by a tool.
- The backfill touches no FTS column; item A's narrowed `messages_au` (v22)
  means the FTS index is not rewritten.

After deploy the sync also heals the 161 rows a minimal delta payload had
emptied before this fix: up to 20 per sync tick are refetched by id (the log
says `outlook stub heal: healed=N gone=N failed=N`).

## Prerequisites

- Code at or after the item D commits on `jarvis/D-mail-state`
  (`src/store/schema.ts` `migrateMailState`), on top of items A (v22) and B (v23).
- Pre-migration `PRAGMA user_version` is `23`. Re-running is safe: columns are
  added only when missing, the index uses `IF NOT EXISTS`, and only rows with
  `location IS NULL` are backfilled (tombstones are never touched).
- **Take a backup first**: `sudo launchctl kickstart system/com.waldo.wtf.backup`,
  then wait for the `backup.log` entry.
- No new Graph scope, no re-login (`Mail.Read` covers `/me/messages` and
  `/me/mailFolders`).

## Pre-verify (on the Mac mini)

```sh
sqlite3 "file:/Users/waldo/waldo-wtf/db/lake.db?mode=ro" \
  "PRAGMA user_version;
   SELECT COUNT(*) FROM messages WHERE source='outlook';
   SELECT COUNT(*) FROM messages WHERE source='outlook' AND is_read IS NOT NULL;
   SELECT COUNT(*) FROM pragma_table_info('messages') WHERE name='location';"
```

Expected: `23`, the Outlook row count (33675 on 2026-11-28), `0`, `0`.

## Dry run (done 2026-11-28)

On a `sqlite3 -readonly ... ".backup"` copy of the live lake on the Mac mini,
with the branch's `applyMigrations`: **10.3 s**, `user_version` 23 -> 24,
`messages_fts_data` row count unchanged (9795), every Outlook row got a
location (27864 `inbox` of which 8 owner-sent, 5811 `sentItems`), 0 non-Outlook
rows touched, 161 stubs found for the heal. The copy was deleted afterwards.

## Command

None. `applyMigrations` runs v24 on the first boot of the new code
(`/deploy-local` restarts the daemon). Expect the boot to take about 10 s longer
once.

## Post-verify

```sh
sqlite3 "file:/Users/waldo/waldo-wtf/db/lake.db?mode=ro" \
  "PRAGMA user_version;
   SELECT location, COUNT(*) FROM messages WHERE source='outlook' GROUP BY 1;
   SELECT COUNT(*) FROM messages WHERE source<>'outlook' AND location IS NOT NULL;
   SELECT COUNT(*) FROM messages WHERE source='outlook' AND flag_status IS NULL;
   SELECT name FROM sqlite_master WHERE name='idx_messages_account_imid';"
```

Expected: `24`; `inbox` and `sentItems` only, summing to the pre-verify
count; `0`; the stub count (161 on 2026-11-28, falls to 0 over the next ticks
as the heal runs); the index name.

## Rollback

Restore the backup taken above. The columns are additive, so code from before
v24 also runs against a v24 database, but it deletes removed mail again
instead of keeping tombstones, and `user_version` would stay 24.
