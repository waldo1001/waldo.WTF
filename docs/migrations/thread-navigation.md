# thread-navigation

**Status**: active
**Added**: 2026-11-28
**One-line**: Schema v22 -> v23. Adds `messages.subject_key` (normalised
Outlook subject), backfills it, and creates the indexes
`idx_messages_thread_sent (thread_id, sent_at)` and
`idx_messages_account_subject_key (account, subject_key, sent_at)`. Runs
automatically at boot.

## Why

Jarvis facts item B ([plan](../plans/jarvis-B-thread-navigation.md)).
`get_thread` gains anchored windows (`around_time`, `around_message_id`,
`before`, `after`) and `hasMoreBefore` / `hasMoreAfter`; the new tool
`find_related` finds Outlook threads with the same subject.

- `subject_key`: `thread_name` with RE/FW/AW/Antw/... prefixes and
  `[EXTERNAL]` tags stripped, whitespace collapsed, lowercased
  ([subject-key.ts](../../src/text/subject-key.ts)). Outlook rows only; NULL
  for other sources, for rows without `thread_name` (content-less state-change
  stubs) and for keys shorter than 6 characters. Written on every upsert from
  then on.
- `idx_messages_thread_sent`: before v23 a thread read walked
  `idx_messages_sent_at` over every row of the lake.
- `thread_id` values are not touched (steering rules, `list_threads` and
  Jarvis tasks key on them).
- The backfill only updates `subject_key`; item A's narrowed `messages_au`
  trigger (v22) means it does not rewrite the FTS index.

## Prerequisites

- Code at or after the item B commits on `jarvis/B-thread-navigation`
  (`src/store/schema.ts` `migrateThreadNavigation`), on top of item A (v22).
- Pre-migration `PRAGMA user_version` is `22`. Re-running is safe: the column
  is added only when missing, indexes use `IF NOT EXISTS`, and the backfill
  recomputes the same values.
- **Take a backup first**: `sudo launchctl kickstart system/com.waldo.wtf.backup`,
  then wait for the `backup.log` entry.
- No new Graph scope, no re-login.

## Pre-verify (on the Mac mini)

```sh
sqlite3 "file:/Users/waldo/waldo-wtf/db/lake.db?mode=ro" \
  "PRAGMA user_version;
   SELECT COUNT(*) FROM messages WHERE source='outlook' AND thread_name IS NOT NULL;
   SELECT COUNT(*) FROM pragma_table_info('messages') WHERE name='subject_key';"
```

Expected: `22`, the Outlook rows the backfill visits (33514 on 2026-11-28),
and `0`.

## Command

None. `applyMigrations` runs v23 on the first boot of the new code
(`/deploy-local` restarts the daemon): two index builds over the `messages`
table plus one UPDATE per Outlook row with a subject, in one transaction.
Expect a boot a few seconds slower once.

## Post-verify

```sh
sqlite3 "file:/Users/waldo/waldo-wtf/db/lake.db?mode=ro" \
  "PRAGMA user_version;
   SELECT COUNT(*) FROM messages WHERE source='outlook' AND subject_key IS NOT NULL;
   SELECT COUNT(*) FROM messages WHERE source<>'outlook' AND subject_key IS NOT NULL;
   SELECT name FROM sqlite_master WHERE type='index'
     AND name IN ('idx_messages_thread_sent','idx_messages_account_subject_key');
   EXPLAIN QUERY PLAN SELECT id FROM messages WHERE thread_id='x'
     ORDER BY sent_at DESC, id DESC LIMIT 5;"
```

Expected: `23`; a key count slightly below the pre-verify number (short or
generic subjects stay NULL); `0` for other sources; both index names; the
query plan mentions `idx_messages_thread_sent`.

## Rollback

Restore the backup taken above. The column and indexes are additive, so code
from before v23 also runs against a v23 database (it ignores them), but
`user_version` would stay 23.
