# teams-content-backfill

**Status**: active
**Added**: 2026-11-28
**One-line**: Data-only, no schema change (stays v23). Recomputes
`messages.body` for every `teams` / `teams-channel` row from its stored Graph
payload (`raw_json`): plain text with markers for images, files, cards,
quotes and system events. FTS follows through the `messages_au` trigger.

## Why

Jarvis facts item C ([plan](../plans/jarvis-C-teams-content.md)). Teams sync
stored HTML bodies only in `body_html`, so `body` was NULL on about 96% of
recent Teams rows: `get_thread include_body` returned no text, snippets showed
raw HTML and full-text search could only match chat names and senders. The
April [body-backfill](body-backfill.md) had filled older rows once, but every
re-sync (a reaction bumps the message) wiped them again, and it flattened
system events and attachment-only messages to `''`.

The sync mappers now write `body` on every sync. This one-shot fixes the rows
already in the lake: body NULL and body `''`, recomputed with the same
converter ([teams-content.ts](../../src/text/teams-content.ts)). A row is only
written when its text changes; `body_html`, `raw_json` and all other columns
are untouched. A's narrowed trigger (`AFTER UPDATE OF body, ...`) reindexes
exactly the updated rows, so no FTS rebuild is needed; the run ends with an
FTS `optimize`.

## Prerequisites

- Code at or after the item C commits on `jarvis/C-teams-content` (CLI flag
  `--backfill-teams-content`), on top of items A and B.
- `PRAGMA user_version` is `23` (any later version is fine; the routine does
  not depend on it).
- **Take a backup first**: `sudo launchctl kickstart system/com.waldo.wtf.backup`,
  then wait for the `backup.log` entry (or copy `lake.db` as in `/deploy-local`).
- No Graph call, no new scope, no re-login.

## Pre-verify (on the Mac mini)

```sh
sqlite3 "file:/Users/waldo/waldo-wtf/db/lake.db?mode=ro" \
  "PRAGMA user_version;
   SELECT source, COUNT(*), SUM(body IS NULL), SUM(body = '')
     FROM messages WHERE source IN ('teams','teams-channel') GROUP BY source;
   SELECT COUNT(*), SUM(body IS NULL) FROM messages
     WHERE source = 'teams' AND sent_at >= (strftime('%s','now') - 30*86400) * 1000;"
```

Expected on 2026-11-28: `23`; `teams|33404|10663|3864`,
`teams-channel|1308|1294|0`; last 30 days `~1303|~1253`.

Optional dry run (writes nothing, prints what would change):

```sh
cd /Users/waldo/waldo-wtf && /opt/homebrew/opt/node@22/bin/node \
  /Users/waldo/Sourcecode/waldo.wtf/node_modules/.bin/tsx \
  /Users/waldo/Sourcecode/waldo.wtf/src/cli.ts --backfill-teams-content --dry-run
```

## Command

Via `/deploy-local --migrate teams-content-backfill` (stops the daemon,
runs the one-shot, restarts). The one-shot itself:

```sh
cd /Users/waldo/waldo-wtf && /opt/homebrew/opt/node@22/bin/node \
  /Users/waldo/Sourcecode/waldo.wtf/node_modules/.bin/tsx \
  /Users/waldo/Sourcecode/waldo.wtf/src/cli.ts --backfill-teams-content
```

Expected output:

```
  scanned <N> Teams rows (<s>s)
backfill-teams-content complete: <N> Teams row(s) scanned, <U> body(ies) updated, <F> unparseable payload(s) fell back to body_html
```

Timing, measured on a read-only copy of the live lake (2.0 GB, 34712 Teams
rows) on the laptop, 2026-11-28: dry run 0.4 s; real run **1.5 s**, 18231
rows updated, 0 fallbacks; second run 0.3 s, 0 updated. Allow a few seconds on
the Mac mini; the daemon is down for well under a minute.

## Post-verify

Same queries as pre-verify. Expected:

- `teams`: `body IS NULL` = 0; `body = ''` only for deleted messages (75 on
  the copy).
- `teams-channel`: `body IS NULL` only for deleted rows without any body (2 on
  the copy).
- last 30 days: `body IS NULL` = 0.
- No HTML left from html payloads:

```sh
sqlite3 "file:/Users/waldo/waldo-wtf/db/lake.db?mode=ro" \
  "SELECT COUNT(*) FROM messages WHERE source IN ('teams','teams-channel')
     AND json_extract(raw_json,'$.body.contentType') = 'html'
     AND (body LIKE '%<p>%' OR body LIKE '%<img%' OR body LIKE '%systemEventMessage%');"
```

Expected `0` (text-content messages whose author typed HTML keep it verbatim).

## Rollback

Restore the backup taken before the run (stop the daemon, swap `lake.db`,
remove `-wal`/`-shm`, restart). Sync cursors are untouched by the backfill.
Rolling back the code without restoring is also safe: older code reads `body`
as plain text, which is what the backfill wrote (derived from the same
payload).

## Idempotence

Safe to re-run at any time: the text is derived deterministically from
`raw_json` and rows are only written when it differs. A second run reports
`0 updated`.

## Smoke (after restart)

Call `get_thread` on a Teams one-on-one chat with `include_body: true`: every
message with text has `body`, no `snippet` starts with `<`, an image-only
message reads `[image]`. `search` for a word that only occurs inside a Teams
message body now finds it.
