# recipients-owner-identity

**Status**: active
**Added**: 2026-11-28
**One-line**: Schema v21 -> v22. Adds `messages.sender_id`, `sender_type`,
`sent_by_owner`, `recipients_json` and `accounts.owner_object_id`, backfills
them from `raw_json`, and narrows the `messages_au` FTS trigger. Runs
automatically at boot.

## Why

Jarvis facts item A ([plan](../plans/jarvis-A-recipients-owner-identity.md)).
The MCP tools gain Outlook recipients (`toRecipients` / `ccRecipients` /
`bccRecipients`), a tri-state owner flag (`byOwner`) and Teams sender identity
(`senderId` / `senderType`). The data already sits in `raw_json`; v22 copies
it into columns so projection and the new `search` filters (`by_owner`,
`recipient_email`) stay cheap.

- `recipients_json`: Outlook rows whose payload has a `toRecipients` array.
  Minimal state-change rows (no recipients in `raw_json`) stay NULL = unknown.
- `sent_by_owner`: Outlook = 1 for Sent Items (`from_me = 1`) or when the
  sender address equals the account username, 0 for another sender, NULL
  without sender. Teams application and system rows = 0. Teams user rows stay
  NULL until the first Teams sync after deploy (the owner object id is not in
  the database before that).
- `sender_type` / `sender_id`: Teams rows. `system` iff `raw_json` has an
  `eventDetail` object; `user` = `from.user.id`; `application` =
  `from.application.id` (+ `sender_name` from its displayName when empty).
  `from` null without eventDetail (deleted messages) stays NULL.
- `from_me` is set to 1 wherever `sent_by_owner = 1` (8 Outlook Inbox rows
  measured on 2026-11-28 whose sender is the account username).
- `messages_au` now fires only `AFTER UPDATE OF body, thread_name,
  sender_name`, so the backfill and the per-sync owner repair do not rewrite
  the FTS index for unchanged text.
- `accounts.owner_object_id`: written by each Teams / Teams-channel sync from
  MSAL `homeAccountId`. Never returned by `list_accounts`.

## Prerequisites

- Code at or after the item A commits on `jarvis/A-recipients-owner`
  (`src/store/schema.ts` `migrateV22`).
- Pre-migration `PRAGMA user_version` is `21`. Re-running is safe: columns are
  added only when missing and every backfill step only touches NULL values.
- **Take a backup first**: `sudo launchctl kickstart system/com.waldo.wtf.backup`,
  then wait for the `backup.log` entry.
- No new Graph scope, no re-login.

## Pre-verify (on the Mac mini)

```sh
sqlite3 "file:/Users/waldo/waldo-wtf/db/lake.db?mode=ro" \
  "PRAGMA user_version;
   SELECT COUNT(*) FROM messages WHERE source='outlook'
     AND (CASE WHEN json_valid(raw_json) THEN json_type(raw_json,'\$.toRecipients') END)='array';
   SELECT COUNT(*) FROM messages WHERE source IN ('teams','teams-channel');
   SELECT COUNT(*) FROM pragma_table_info('messages') WHERE name='sent_by_owner';"
```

Expected: `21`, the Outlook rows that will get recipients (33514 on
2026-11-28), the Teams row count, and `0`.

## Command

None. `applyMigrations` runs v22 on the first boot of the new code
(`/deploy-local` restarts the daemon). Measured read-only on 2026-11-28: the
JSON work of the backfill is about 1.7 s on the live lake; expect a boot a few
seconds slower once.

## Post-verify

```sh
sqlite3 "file:/Users/waldo/waldo-wtf/db/lake.db?mode=ro" \
  "PRAGMA user_version;
   SELECT COUNT(*) FROM messages WHERE source='outlook' AND recipients_json IS NOT NULL;
   SELECT sent_by_owner, COUNT(*) FROM messages WHERE source='outlook' GROUP BY 1;
   SELECT sender_type, COUNT(*), SUM(sender_id IS NULL), SUM(sent_by_owner IS NULL)
     FROM messages WHERE source IN ('teams','teams-channel') GROUP BY 1;
   SELECT sql FROM sqlite_master WHERE name='messages_au';
   SELECT username, owner_object_id IS NOT NULL FROM accounts;"
```

Expected right after boot: `22`; the recipient count equals the pre-verify
number; Outlook `sent_by_owner` NULL only on the rows without sender;
Teams `system` rows with `sender_id` NULL, `application` rows with a
`sender_id`, `user` rows with `sent_by_owner` NULL. After one Teams sync cycle:
`user` rows have `sent_by_owner` non-NULL and `owner_object_id IS NOT NULL` for
every account that syncs Teams. The trigger SQL contains
`AFTER UPDATE OF body, thread_name, sender_name`.

## Rollback

Restore the backup taken above. The new columns are additive, so code from
before v22 also runs against a v22 database (it ignores the columns), but
`user_version` would stay 22.
