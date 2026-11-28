# Plan D - Outlook mail state (read / flag / categories / importance / location)

Status: **Approved by user 2026-11-28.**

User answers (binding for the build):
- Retention = **option C** (slim tombstone). Option A/B branches below are kept as decision
  history only and are **not built**.
- `get_thread` default = **include** removed mail, each carrying `location` +
  `locationChangedAt`; `include_removed: false` excludes it.
- `otherFolder` without a folder display name is enough.
- The removed-count log line (section 4.5) is in.
Reconciled with [jarvis-reconciliation.md](jarvis-reconciliation.md) (contract sheet binding):
schema v24, lands after A (v22) and B (v23); FTS trigger narrowing owned by A.
Shared input: [jarvis-facts-phase0-findings.md](jarvis-facts-phase0-findings.md).
Measured on the live lake 2026-11-28 (read-only `sqlite3 -readonly` over SSH) and in the
code on `main`. No names, addresses or content in this file.

## 0. Build-phase review against A, B, C (main 089c2d5, schema 23) - DEVIATIONS

Re-read 2026-11-28 in worktree `waldo.WTF-wt-D` before any code.

**Orchestrator decision 2026-11-28:** D1, D2, D3, D5, D6 accepted. D4 = **include**
tombstones in find_related; fields `removedMessageCount` on `threads[]` and
`threadRemovedMessageCount` on `anchor`, both only when > 0, documented in the tool description.

- **D1 (a) Partial payload vs A/B columns - plan holds, scope widened.** Today a partial
  payload, through A's `toMessage` + the full upsert, also NULLs `recipients_json`,
  `sent_by_owner` (and resets `from_me` to 0) and `subject_key`. Live: all 161 stubs have
  NULL recipients_json / sent_by_owner / subject_key. `patchMessageState` touches only
  is_read, flag_status, importance, categories_json, raw_json (json_patch), imported_at, so
  A's and B's columns survive. Added RED tests: after a patch, recipients_json,
  sent_by_owner, from_me, subject_key, thread_id, sent_at, body are unchanged; the heal's
  full refetch restores recipients_json / sent_by_owner / subject_key on stubs.
- **D2 Migration 24 location backfill - plan was wrong, corrected.** The plan derived
  `location` from `from_me`. Since A, `from_me = 1` also marks owner-sent mail that sits in
  the **Inbox** (live: 8 rows). Corrected rule: per account, the Inbox folder id is the
  `parentFolderId` of its `from_me = 0` rows (live: exactly one value per account, verified);
  `location = 'inbox'` when the row's parentFolderId equals it, else `'sentItems'`. Computed
  via a temp table per account, not a correlated subquery. RED test: owner-sent row in the
  Inbox folder gets `inbox`.
- **D3 (b) include_removed in get_thread windows.** New store option
  `excludeRemoved?: boolean` on `GetThreadWindowOptions`, appended to the same clause string
  as C's `excludeSystemEvents` (`(location IS NULL OR location IN ('inbox','sentItems'))`),
  so it applies to every window kind, `hasMoreBefore/After`, and the empty-slice flags, and
  ANDs with excludeSystemEvents. Tool: `include_removed` default true -> excludeRemoved only
  when `include_removed: false`. Same rule as C for the anchor: an `around_message_id` that
  points at a tombstone is still returned. Polarity: search / get_recent_activity /
  list_threads store options are `includeRemoved?` (default exclude), getThreadWindow is
  `excludeRemoved?` (default include), so a caller passing nothing gets the approved
  default. `getThread` (old, used only by get_event for Teams meeting chats) is untouched:
  Teams rows have `location` NULL. RED tests: each window kind x include_removed false,
  hasMore flags skip tombstones, combined with exclude_system_events.
- **D4 (c) find_related and tombstones - proposal, needs your decision.** Tombstones keep
  `subject_key` and `thread_id`, so B's `findRelatedThreads` will match and count them.
  Proposal (recommended): tombstones count and appear (an archived forward is exactly the
  "where did it go / was it answered" evidence find_related exists for); `messageCount`
  keeps B's documented meaning "all stored rows" (now incl. removed); each `threads[]` item
  gains `removedMessageCount` (number, only when > 0) and the anchor gains
  `threadRemovedMessageCount` (only when > 0); `nearestMessageId` may be a tombstone, which
  works with get_thread because removed mail is included there by default. No new param
  on find_related. Alternative: exclude tombstones from candidates and counts (messageCount
  = live rows, consistent with list_threads' default) at the cost of losing archived
  evidence. Either way the tool description states it.
- **D5 (d) Option C slimming keeps what A, B, C, E need.** Slim = `body_html = NULL`,
  `raw_json = json_remove(raw_json, '$.body', '$.uniqueBody')`. Kept: plain `body` (E's text
  path, snippets, include_body, FTS, steering body_contains), `recipients_json` (A),
  `sent_by_owner`/`from_me` (A), `subject_key` + `thread_id` (B), raw_json's
  `conversationIndex` (B's conversationStartedAt), `internetMessageId`, toRecipients etc.
  `body` is not written, so A's narrowed `messages_au` does not reindex FTS. C: no Teams row
  is ever slimmed (location NULL). RED test pins every kept column on a slimmed row.
- **D6 Store plumbing.** New columns flow through B's `SELECT *` in getThreadWindow /
  getMessage; search / getRecentMessages list columns explicitly and get the new ones
  added. `internet_message_id` is write-only like B's `subject_key` (not projected).
  Upsert SQL gains flag_status, importance, categories_json, location, location_changed_at
  (reset to NULL on a full upsert), internet_message_id.

## 1. Goal

What the owner did to a mail in Outlook (read it, flagged it, categorised it, archived or
deleted it) is strong evidence that it is handled. None of it reaches the MCP output today.
This item makes that state visible on every Outlook message in `search`, `get_thread` and
`get_recent_activity`, keeps it current as it changes, stops the delta from clobbering rows,
and gives a truthful answer to "where is this mail now".

## 2. What the code does today (confirmed)

| Claim from the brief | Confirmed where |
|---|---|
| `messages.is_read` exists but is never set for Outlook | Column in [schema.ts:19](../../src/store/schema.ts#L19). `toMessage` ([sync-inbox.ts:29](../../src/sync/sync-inbox.ts#L29)) and `toSentMessage` ([sync-sent.ts:32](../../src/sync/sync-sent.ts#L32)) never set `isRead`. Live: NULL on all 33675 Outlook rows. |
| Only Inbox and Sent Items are synced | `DEFAULT_INBOX_DELTA_ENDPOINT` / `DEFAULT_SENT_DELTA_ENDPOINT`; live `sync_state` has exactly `inbox` + `sentitems` per account. |
| Removal = row deleted | `@removed` -> `store.deleteMessages` ([sync-inbox.ts:94-103](../../src/sync/sync-inbox.ts#L94)); same in sync-sent. The row is gone, `get_thread` shows a thread with the mail missing (or empty). |
| State only lives in raw_json | `GraphMessage` ([graph.ts:1](../../src/sources/graph.ts#L1)) types none of isRead/flag/categories/importance/parentFolderId; they survive only inside `raw_json` because the delta has no `$select`. |
| Minimal delta payload clobbers rows | Full-overwrite `ON CONFLICT DO UPDATE` ([sqlite-message-store.ts:190](../../src/store/sqlite-message-store.ts#L190)). Live: 161 rows whose raw_json keys are exactly `@odata.type,id,parentFolderId,isRead`, all `isRead=true`, all `from_me=0`, spread 2026-04..2026-11 (8-40 per month). |
| No projection emits state | `projectCore` in get-thread.ts / search.ts and `project` in get-recent-activity.ts emit no read/flag field. |

Additional facts measured for this plan:

- Graph ids are **mutable** (no `Prefer: IdType="ImmutableId"` header in
  [http-graph-client.ts:47](../../src/sources/http-graph-client.ts#L47); stored ids start
  `AAMk`/`AQMk`). A moved mail gets a new id, so `GET /me/messages/{oldId}` after a move
  returns 404. "Where is it now" therefore has to look the mail up by
  `internetMessageId` (present in raw_json on 33514 of 33675 Outlook rows; the 161 stubs lack it).
- FTS trigger `messages_au` fires on **every** UPDATE of `messages`
  ([schema.ts:73](../../src/store/schema.ts#L73)), not only on body/thread_name/sender_name.
  A state-only write today reindexes the row in FTS. Item A narrows this trigger in
  migration 22; D relies on that and keeps a test that guards it.
- Read distribution of inbox rows (last 30d): 1513 `isRead=false`, 45 `true`. Plausible
  because read-and-archived mail has been deleted from the lake, but it also means I could
  not prove from the lake that read toggles of mail that **stays** in the Inbox reliably
  come through. The live proof (section 10) is the check.
- Removals are not logged anywhere (`sync_log.messages_added` only; the scheduler ignores
  `SyncInboxResult.removed`). The archive rate is therefore **not measurable** from the lake.

## 3. Scope

In scope:
1. Partial delta payloads merge into the stored row instead of replacing it (bug fix).
2. Heal the 161 already-clobbered rows.
3. Store and project `isRead`, `flagStatus`, `categories`, `importance` for Outlook rows.
4. Store and project `location` (+ `locationChangedAt`) - its depth depends on the
   retention decision in section 9.
5. Defaults so a consumer that asks nothing new never gets moved/deleted mail without a marker.

Out of scope (section 12).

## 4. Design

### 4.1 Full vs partial payload

A delta item is **full** iff it carries `receivedDateTime` (true for all 33514 full rows,
false for all 161 stubs). Otherwise it is **partial**.

- Full -> existing upsert path, now also writing the state columns.
- Partial payloads are an **Outlook-only** concept. Teams / teams-channel upserts keep
  the full replace (item C relies on it to keep reactions current); the merge lives in a
  separate store method, the shared upsert SQL is not made merge-aware.
- Partial (Outlook) -> new store method `patchMessageState(id, patch, importedAt)`: updates only the
  state columns whose keys are present in the payload (`isRead`, `flag.flagStatus`,
  `categories`, `importance`), merges the payload into raw_json with SQLite
  `json_patch(raw_json, ?)`, bumps `imported_at`. **Never** touches body, sender, subject,
  thread_id, sent_at. If the row does not exist, nothing is inserted (no stub); the item is
  counted as `skippedPartial` in the sync result.
- Shared helper `src/sync/outlook-mail-state.ts` (pure, no I/O): `isFullPayload`,
  `extractState(g)`, `toFolderLocation(parentFolderId, folderMap)`. Used by both inbox and sent sync.

### 4.2 Healing the 161 clobbered rows (and any future one)

Self-healing inside `syncInbox`, no operator step: after the delta loop, select up to
`STUB_HEAL_PER_TICK = 20` rows for the account with
`source='outlook' AND thread_id IS NULL AND sender_email IS NULL` (cheap narrow on the
existing `idx_messages_account_source`), confirm each with
`json_extract(raw_json,'$.receivedDateTime') IS NULL`, and call the new
`GraphClient.getMessage(id)` (`GET /me/messages/{id}`). The row still exists, so the inbox
delta never reported it removed, so the id should still be valid.

- 200 -> full upsert (content, sender, thread_id, sent_at come back; state from payload).
- 404 -> the mail left the Inbox without a delta `@removed` we acted on. Option A: delete
  the stub. Options B/C: mark `location='removed'` with `locationChangedAt=now`, which takes
  it out of the heal query and out of default results.
- Other error -> leave it, retry next tick; does not fail the sync tick.

161 rows / 20 per tick = 9 ticks per worst-case account. Rejected alternative: reset the
inbox delta token for a full resync (re-downloads ~27k mails / ~1.4 GB to fix 161 rows).

### 4.3 Location

`location` values: `"inbox"`, `"sentItems"` (the two synced folders), and - only under
options B/C - `"archive"`, `"deletedItems"`, `"junk"`, `"otherFolder"`, `"deleted"` (no
longer in the mailbox), `"removed"` (left the synced folder, destination unknown).

- Full row from inbox delta -> `inbox`; from sent delta -> `sentItems`. No extra Graph call.
- Removal (options B/C): delta `@removed` id -> look up the stored row's
  `internet_message_id` -> `GET /me/messages?$filter=internetMessageId eq '<id>'&$select=id,parentFolderId,isRead,flag,categories,importance`
  (new `GraphClient.findMessagesByInternetMessageId`; OData quotes doubled, value URL-encoded).
  - 0 hits -> `deleted`.
  - Hit(s) -> map `parentFolderId` through a per-account, in-memory, lazily filled map of
    well-known folders (`GET /me/mailFolders/{archive|deleteditems|junkemail|inbox|sentitems}?$select=id`,
    new `GraphClient.getWellKnownFolderId`; 404 for a missing `archive` folder is cached as absent).
    Unknown folder -> `otherFolder`. If the only hit is back in the synced folder (moved
    out and back in one tick), do nothing: the new-id insert arrives in the same delta.
  - The lookup's isRead/flag/categories/importance update the row: state as of the move.
  - Lookup error / 429 / no internet_message_id -> `removed`. The tick never fails on it.
  - At most `MAX_LOCATION_LOOKUPS_PER_TICK = 100` lookups per tick; the rest -> `removed`.
    (A bulk archive of 500 mails gives 100 resolved + 400 `removed`; `$batch` is out of scope.)
- Moved back into Inbox: Graph delivers it as a new item with a new id. On a full upsert,
  any **tombstone** row (location not inbox/sentItems) with the same
  `(account, internet_message_id)` is deleted, so the mail exists once, as `inbox`.
  Live rows with equal internetMessageId are never touched.
- Sent Items removal gets the same treatment in `syncSent`.

State of a mail outside Inbox/Sent is frozen at the moment it left (those folders are not
synced). Tool descriptions say so.

### 4.4 Defaults (rule 3)

| Tool | Default (no new param) | Opt-in |
|---|---|---|
| `search` | Excludes rows whose location is not `inbox`/`sentItems`. Identical to today, where those rows did not exist. | `include_removed: true` |
| `get_recent_activity` | Same exclusion. `replied` is computed over the same filtered set (today's behaviour). | `include_removed: true` |
| `get_thread` | **Decision for the user (section 9)**. My recommendation: include, every such message carries `location` + `locationChangedAt`. | `include_removed: false` to exclude |
| `list_threads` | `messageCount`, `newestSentAt`, `oldestSentAt` computed over current-folder rows only (today's meaning); threads with only removed rows are omitted (as today). New `removedMessageCount` when > 0. | `include_removed: true` counts them and lists all-removed threads |

Order of filters: removal filter first, then steering. `muted_count` therefore counts only
rows that would otherwise have been returned. Non-Outlook rows have `location` NULL and are
never filtered by it.

### 4.5 Removed-count logging (all options)

`syncInbox` / `syncSent` already return `removed`; the scheduler ignores it. D logs one
line per tick and folder when removed > 0, e.g. `outlook sync removed account=<hash or
username as existing log lines do> folder=inbox removed=12 resolved=10 unresolved=2`
(counts only, no ids, no subjects), via the injected logger. Follows the log hygiene rules
of `/security-scan`. RED test 47 below. No schema change, no tool surface change.

## 5. Schema

**Migration 24** (A = 22 and B = 23 land first). Needed under every option (state columns);
B/C add the location columns. The `messages_au` trigger narrowing is **not** part of it:
A owns that in migration 22.

```sql
ALTER TABLE messages ADD COLUMN flag_status TEXT;          -- 'notFlagged'|'flagged'|'complete'
ALTER TABLE messages ADD COLUMN importance TEXT;           -- 'low'|'normal'|'high'
ALTER TABLE messages ADD COLUMN categories_json TEXT;      -- JSON array of strings
ALTER TABLE messages ADD COLUMN location TEXT;             -- see 4.3; NULL for non-Outlook
ALTER TABLE messages ADD COLUMN location_changed_at INTEGER;  -- B/C only
ALTER TABLE messages ADD COLUMN internet_message_id TEXT;     -- B/C only
CREATE INDEX idx_messages_account_imid
  ON messages(account, internet_message_id) WHERE internet_message_id IS NOT NULL;
-- (no trigger change: migration 22 (A) already narrowed messages_au to
--  AFTER UPDATE OF body, thread_name, sender_name)
-- backfill (Outlook rows only; full payloads only):
UPDATE messages SET
  is_read = json_extract(raw_json,'$.isRead'),
  flag_status = json_extract(raw_json,'$.flag.flagStatus'),
  importance = json_extract(raw_json,'$.importance'),
  categories_json = json_extract(raw_json,'$.categories'),
  internet_message_id = json_extract(raw_json,'$.internetMessageId'),
  location = CASE WHEN from_me = 1 THEN 'sentItems' ELSE 'inbox' END
WHERE source = 'outlook';
```

- `is_read` already exists; `json_extract` of a JSON boolean yields 1/0, matching `boolToInt`.
- The 161 stubs get `is_read=1` (their payload says so) and NULL flag/importance/categories,
  which projects as "flag/importance unknown"; the heal loop fills them.
- All current Outlook rows are, by construction, in Inbox or Sent Items (removed rows were
  deleted), so the location backfill is exact.
- Because migration 22 (A) narrowed the trigger first, this backfill (state columns only)
  does not reindex 33k rows in FTS. If D were ever applied without A's v22, the backfill
  would reindex every Outlook row; the build order prevents that. Backfill cost: one `json_extract` pass over ~0.9 GB of
  raw_json at boot; estimated at tens of seconds on the Mac mini. local-smoke uses a
  throwaway DB, so the real duration is only known on the live deploy; the recipe says to
  expect it.
- Recipe: `docs/migrations/mail-state-schema.md` (runs automatically at boot, like
  `sent-items-schema`): backup, pre/post verify counts, rollback = restore backup.

## 6. New response fields and parameters

All new fields appear **only on Outlook messages**, inside the existing message objects:
`hits[].message` (search, both legacy and unified shapes), `messages[]` (get_thread),
`messages[]` / `items[].message` (get_recent_activity legacy / unified). No top-level shape
changes. Absent fields follow the existing omit convention.

| Field | JSON shape | Meaning when absent |
|---|---|---|
| `isRead` | `true` \| `false` | Read state **unknown** (non-Outlook source, or Outlook row whose payload never carried it). Absent is never "unread". |
| `flagStatus` | `"notFlagged"` \| `"flagged"` \| `"complete"` | Flag state unknown. |
| `importance` | `"low"` \| `"normal"` \| `"high"` | Importance unknown. |
| `categories` | `string[]`, non-empty | Emitted only when non-empty. If `isRead` is present, absent `categories` means "no categories"; if `isRead` is absent, unknown. (Same source payload, so `isRead` presence is the "state known" signal.) |
| `location` | `"inbox"` \| `"sentItems"` \| `"archive"` \| `"deletedItems"` \| `"junk"` \| `"otherFolder"` \| `"deleted"` \| `"removed"` | Not an Outlook message. Under option A only `inbox`/`sentItems` occur. |
| `locationChangedAt` | ISO 8601 string | Present only when `location` is not `inbox`/`sentItems`: when the lake saw the mail leave. |

`list_threads` (`threads[]` items): new `removedMessageCount: number`, present only when > 0
(B/C). Absent = no removed messages in that thread (or option A).

New optional parameters (B/C only):

| Param | Type | Tools | Default |
|---|---|---|---|
| `include_removed` | boolean | `search`, `get_recent_activity`, `list_threads` | `false` |
| `include_removed` | boolean | `get_thread` | per user decision; recommended `true` |

Tool descriptions get one paragraph each stating: what the fields are, that absence of
`isRead`/`flagStatus`/`importance` means unknown, that state of moved/deleted mail is as of
`locationChangedAt`, and the default for `include_removed`.

## 7. Files to touch

- [src/sources/graph.ts](../../src/sources/graph.ts) - widen `GraphMessage` (`isRead?`, `flag?`, `categories?`, `importance?`, `parentFolderId?`, `internetMessageId?`, `receivedDateTime` optional); add `getMessage`, `findMessagesByInternetMessageId`, `getWellKnownFolderId`.
- [src/sources/http-graph-client.ts](../../src/sources/http-graph-client.ts) + test - the three GETs, same error mapping, 404 -> `undefined`/empty.
- [src/testing/fake-graph-client.ts](../../src/testing/fake-graph-client.ts) + test.
- **new** `src/sync/outlook-mail-state.ts` + test - pure helpers.
- [src/sync/sync-inbox.ts](../../src/sync/sync-inbox.ts), [src/sync/sync-sent.ts](../../src/sync/sync-sent.ts) + tests - full/partial split, removal handling, stub heal (inbox).
- [src/store/types.ts](../../src/store/types.ts) - `Message` gains `flagStatus?`, `importance?`, `categories?`, `location?`, `locationChangedAt?`, `internetMessageId?`; `MailLocation`, `FlagStatus` types.
- [src/store/schema.ts](../../src/store/schema.ts) + test - migration 24.
- [src/store/message-store.ts](../../src/store/message-store.ts), [src/store/message-store-contract.ts](../../src/store/message-store-contract.ts) - `patchMessageState`, `markMessagesRemoved`, `listOutlookStubs`, `deleteTombstonesByInternetMessageId`; `includeRemoved` on getThread / searchMessages / getRecentItems / getRecentMessages / listThreadSummaries.
- [src/store/sqlite-message-store.ts](../../src/store/sqlite-message-store.ts) + test, [src/testing/in-memory-message-store.ts](../../src/testing/in-memory-message-store.ts) + test.
- [src/mcp/tools/search.ts](../../src/mcp/tools/search.ts), [get-thread.ts](../../src/mcp/tools/get-thread.ts), [get-recent-activity.ts](../../src/mcp/tools/get-recent-activity.ts), [list-threads.ts](../../src/mcp/tools/list-threads.ts) + tests; [src/mcp/mcp-server.ts](../../src/mcp/mcp-server.ts) only if param plumbing requires it.
- Docs: `docs/changelog.md`, `docs/user-guide.md`, new `docs/migrations/mail-state-schema.md` + `docs/migrations/INDEX.md` row.

Under option A the removal/lookup/tombstone/`include_removed` parts drop out.

## 8. RED test list

Pinned existing shapes (rule 1) - written first, must pass before and after:
1. `search: legacy hit pins id/source/account/threadId/threadName/senderName/senderEmail/sentAt/chatType/replyToId/mentions and top-level {count, hits, muted_count}` (Outlook + Teams fixture).
2. `search: unified hit pins kind/message/snippet/rank and top-level {count, hits, muted_count}`.
3. `get_thread: pins {count, messages} and every existing message field incl. fromMe, snippet, body, bodyTruncated, bodyBudgetExhausted`.
4. `get_recent_activity: legacy pins {count, messages, muted_count} and existing message fields incl. replied`.
5. `get_recent_activity: unified pins {count, items} with kind/at/message|event`.
6. `list_threads: pins {count, threads} with source/threadId/threadName/messageCount/newestSentAt/oldestSentAt`.
7. `list_accounts: pins {count, accounts}` (untouched, guard only).
8. `non-Outlook messages carry none of isRead/flagStatus/importance/categories/location/locationChangedAt` (Teams, WhatsApp).

Bug fix - partial payload:
9. `syncInbox: partial {id, parentFolderId, isRead} for an existing row keeps body, senderName, senderEmail, threadId, threadName, sentAt and sets isRead`.
10. `syncInbox: partial payload for an unknown id inserts nothing and counts skippedPartial`.
11. `syncInbox: partial with flag only updates flagStatus and leaves isRead as it was`.
12. `sqlite patchMessageState: raw_json keeps the full payload and gains the patched keys`.
13. `sqlite patchMessageState: a state-only update does not reindex FTS` (FTS row unchanged after patch, search on body still hits; guards A's v22 trigger narrowing).
14. `syncSent: partial payload merges the same way`.
14a. `sqlite upsertMessages: a Teams row is fully replaced on upsert` (reactions/body/raw_json from the second upsert win, nothing merged from the first; pins item C's dependency).
14b. `syncTeams path never calls patchMessageState` (partial merge is Outlook-only).

State fields:
15. `syncInbox: full payload stores isRead/flagStatus/importance/categories and location 'inbox'`.
16. `syncSent: full payload stores location 'sentItems'`.
17. `syncInbox: later full payload with isRead true and flag complete updates the row` (state kept current).
18. `projection: isRead false is emitted as false, NULL is omitted` (unknown vs unread), in all three tools.
19. `projection: empty categories omitted, non-empty emitted as array`.
20. `outlook-mail-state: isFullPayload true iff receivedDateTime present`.

Migration:
21. `migration 24: backfills is_read/flag_status/importance/categories_json/internet_message_id from raw_json for Outlook rows only`.
22. `migration 24: location = sentItems for from_me rows, inbox otherwise, NULL for non-Outlook`.
23. `migration 24: stub row gets is_read 1 and NULL flag/importance`.
24. `migration 24: state backfill leaves messages_fts untouched` (row count and content of FTS identical before/after; runs on top of v22).
25. `migration 24: idempotent on rewind-and-reapply` (existing schema test pattern).

Heal:
26. `syncInbox heal: stub row is refetched by id and gets body, sender, threadId, sentAt back`.
27. `syncInbox heal: at most STUB_HEAL_PER_TICK refetches per tick`.
28. `syncInbox heal: 404 marks location removed (B/C) / deletes the stub (A) and it is not retried`.
29. `syncInbox heal: transient error leaves the stub and does not fail the tick`.

Removal / location (B/C):
30. `syncInbox removal: hit in archive folder -> location archive, locationChangedAt = clock, body kept (B) / body_html and raw body stripped, body text kept (C)`.
31. `syncInbox removal: zero hits -> location deleted`.
32. `syncInbox removal: hit in deleteditems -> deletedItems; junkemail -> junk; unknown folder -> otherFolder`.
33. `syncInbox removal: lookup error or missing internetMessageId -> removed; tick succeeds`.
34. `syncInbox removal: lookups capped at MAX_LOCATION_LOOKUPS_PER_TICK, remainder removed`.
35. `syncInbox removal: lookup result updates isRead/flagStatus to the state at move time`.
36. `syncInbox removal: folder ids resolved once per account per process (cache), missing archive folder cached`.
37. `syncInbox moved back: full insert with same internetMessageId deletes the tombstone, live duplicates untouched`.
38. `syncSent removal: same location handling`.
39. `http-graph-client: internetMessageId filter quotes are doubled and the value URL-encoded`.
40. `http-graph-client: getMessage 404 -> undefined; 401/429/410 mapped as getDelta`.

Defaults (B/C):
41. `search: removed rows excluded by default, included with include_removed true, each carrying location`.
42. `get_recent_activity: removed rows excluded by default; replied unchanged vs today for the same live rows`.
43. `get_thread: default per decision (recommended: included with location + locationChangedAt); include_removed false excludes`.
44. `list_threads: counts/dates over live rows only by default; removedMessageCount when > 0; include_removed true lists all-removed threads`.
45. `steering + removal: muted_count counts only non-removed rows by default`.
46. `include_removed must be boolean -> InvalidParamsError` (each tool).

Logging (all options):
47. `syncInbox / syncSent: logs one removed-count line per tick when removed > 0, counts only, no message ids or subjects; nothing logged when 0`.

## 9. DECISION FOR THE USER: retention of removed/moved mail

Today a mail that leaves Inbox or Sent Items is deleted from the lake. Jarvis then sees a
thread with that mail missing or empty, instead of "the owner archived this".

Measured (2026-11-28): Outlook = 33675 rows, ~1.76 GB of content in a 2.13 GB `lake.db`
(Outlook is ~97% of message bytes). Average Outlook row: body text 1.9 KB, body_html
22.9 KB, raw_json 26.1 KB (raw_json repeats the HTML body) = ~51.8 KB. Inbox mail that
stays: ~47/day. **How many mails per day the owner archives/deletes is not measurable from
the lake** (removals are not logged), so storage is given per assumed rate. D adds a
removed-count log line per sync tick under every option (section 4.5), so the real rate is
known after deploy and the storage estimate can be revisited.

### Option A - Status quo: delete on removal, add state fields only

- Lake keeps: only mail currently in Inbox and Sent Items (as today). Read/flag/categories/importance on those.
- Steering: unchanged.
- search / get_recent_activity / get_thread: unchanged content; new state fields; `location` only ever `inbox`/`sentItems`. No `include_removed`.
- list_threads: unchanged.
- Storage: unchanged (+ a few bytes per row for state columns).
- Gives up: brief item 2. An archived mail still disappears; "handled by archiving" stays invisible. Smallest change (no Graph lookups, no tombstones).

### Option B - Tombstone with full content

- Lake keeps: the whole row (body, body_html, raw_json) plus `location`, `locationChangedAt`, and the state at the moment it left.
- Steering: unchanged; rules apply on top of the removal filter.
- search / get_recent_activity: removed mail hidden by default, `include_removed: true` shows it with markers. get_thread: removed mail included with markers (recommended default). Full-text search over archived mail works when opted in.
- list_threads: live-only counts by default + `removedMessageCount`.
- Storage: ~51.8 KB per removed mail. 20/day ~ 0.38 GB/year, 50/day ~ 0.95 GB/year, 100/day ~ 1.9 GB/year. Grows without bound; no purge in this item.

### Option C - Tombstone with slim content (recommended)

- Lake keeps: row metadata, sender, subject, thread_id, sent_at, **plain-text body**, state, location; drops `body_html` and removes `body`/`uniqueBody` from raw_json (`json_remove`). Recipients, internetMessageId, conversationId etc. stay in raw_json.
- Steering: unchanged (body_contains still matches: plain body is kept).
- search / get_recent_activity / get_thread defaults: as option B. Snippets and `include_body` keep working, because both read the plain `body` (body_html is only a fallback when body is missing, which never happens for Outlook).
- list_threads: as option B.
- Storage: ~5 KB per removed mail (1.9 KB text + ~3.1 KB slim raw_json). 20/day ~ 37 MB/year, 50/day ~ 91 MB/year, 100/day ~ 183 MB/year.
- Gives up: the HTML rendering of archived mail (not exposed by any MCP tool today).

**Recommendation: C.** It answers "where is this mail now" and keeps everything any tool
projects today, at roughly a tenth of B's growth. A is the fallback if the user prefers no
change to what the lake keeps.

Sub-decision inside B/C: **`get_thread` default.** Recommended: include removed mail with
`location` + `locationChangedAt` on each message (the marker satisfies rule 3, and an
empty thread is exactly the symptom being fixed). Alternative: exclude by default like
search, opt in with `include_removed: true` - safest for a parser that ignores new fields,
but Jarvis keeps seeing empty threads until it opts in.

## 10. Live proof (after deploy)

1. Deploy via `/deploy-local` (migration 24 runs at boot). Read-only checks on the lake:
   `SELECT COUNT(*) FROM messages WHERE source='outlook' AND is_read IS NULL` drops to the
   stub count, then to ~0 after the heal ticks; stub count
   (`json_extract(raw_json,'$.receivedDateTime') IS NULL`) goes 161 -> 0 (or -> only rows marked `removed`).
2. Ask the user to pick three mails in the Inbox of one account and, in Outlook:
   mark mail 1 read, flag mail 2, archive mail 3. They tell me only "done" and which account.
3. Wait one sync tick (check `get_sync_status` lastSyncAt > time of the action).
4. Through the MCP endpoint: find each mail with `search` (`sender_email` filter or
   `get_recent_activity`), then `get_thread` on its `threadId`:
   - mail 1: `isRead: true`, `location: "inbox"`;
   - mail 2: `flagStatus: "flagged"`, `location: "inbox"`;
   - mail 3: (B/C) present in get_thread with `location: "archive"` and `locationChangedAt`
     after the action; absent from default `search`/`get_recent_activity`, present with
     `include_removed: true`. (A) absent, as today.
5. Pin the pre-existing fields: the same responses still carry `{count, messages}` /
   `{count, hits, muted_count}` / `{count, items}` with all old fields.
6. If mail 1 does not show `isRead: true` after a tick, that is the evidence that Graph's
   inbox delta does not deliver all read toggles (see section 2), and a periodic state
   refresh becomes a follow-up item.
Nothing from these mails (subjects, names, addresses) goes into the report, changelog or commits.

## 11. Dependencies and overlap

- **A (recipients / owner flag)**: the owner flag across items is A's `byOwner`; D's fields
  are unchanged and D adds no owner field. A reads toRecipients/ccRecipients from raw_json. After D,
  no new stubs appear and the 161 heal; until D ships, A must tolerate rows without them.
  Option C keeps recipients in tombstone raw_json, so A works on removed mail too. A adds its columns in v22, D in v24.
- **B (thread navigation)**: B adds `find_related` and get_thread windows
  (`before`/`after`/`around_*`, `hasMoreBefore/After`). Under retention B/C, at rebase on B
  I check how tombstones show up there: whether `find_related` thread counts and
  `conversationStartedAt` include removed rows, whether its threads need `location` /
  `removedMessageCount`, and whether `include_removed` must apply to get_thread windows
  and `hasMore*`. Deviations from this plan are reported to the orchestrator then, not
  decided silently. Stubs have `thread_id` NULL; the heal restores it. Tombstones
  keep `thread_id`, so get_thread finds them. B and D both may want `internet_message_id`;
  D adds the column and index - B should reuse it, not add its own.
- **C (Teams content)**: no code overlap. New fields are Outlook-only; Teams messages keep
  not emitting them (test 8). If C introduces a Teams read/unread notion later, it reuses
  the field names with its own absence rule.
- **E (new part of a mail)**: needs `uniqueBody` or quote stripping on full rows; must not
  treat partial payloads as new content. D's full/partial split (`isFullPayload`) is the
  shared helper E should use. Option C removes `uniqueBody` from tombstone raw_json; E
  should compute from the plain body or persist its own column before strip.
- Shared files with other plans: `src/store/types.ts`, `schema.ts`,
  `sqlite-message-store.ts`, the three tool projections. Merge order is the orchestrator's;
  the pinned-shape tests (1-8) are the guard whichever lands first.

## 12. Out of scope

- Syncing other folders (Archive, Deleted Items, custom folders) or tracking state changes
  after a mail left Inbox/Sent.
- Switching to immutable ids (`Prefer: IdType="ImmutableId"`): would make "where is it"
  a plain GET by id, but changes every stored native id - needs a whole-lake id
  translation; separate item if wanted.
- Folder display names for `otherFolder`.
- `$batch` for bulk-move lookups; purge/retention windows for tombstones.
- Any write to Graph (marking read, moving) - read-only forever.
- Exposing removal counts in `get_sync_status` (D only logs them, section 4.5).
- Read state for Teams / WhatsApp / Viva.

## 13. Risks

- **Read toggles may not all arrive through the delta** (section 2 numbers). Mitigation:
  live proof step 6; follow-up periodic refresh if it fails.
- **Boot-time migration duration** on 33k rows / ~0.9 GB raw_json; service is down while
  it runs. Mitigation: A's v22 trigger narrowing means no FTS reindex; recipe tells the operator to expect it;
  backup before deploy.
- **Mutable ids**: a move-out-and-back yields two rows unless the tombstone dedupe (test 37)
  works; rows without internetMessageId get `removed` instead of a folder.
- **Graph throttling** on bulk archive: capped at 100 lookups per tick; remainder `removed`.
- **Duplicate internetMessageId** (same mail delivered twice, self-sent mail in Inbox and
  Sent): lookup picks the hit outside the synced folder; dedupe only deletes tombstones.
- **Storage growth** under B/C (section 9).
- **Partial-payload detection** relies on `receivedDateTime`; if Graph ever sends a partial
  payload that includes it, it would be treated as full. Test 20 pins the rule; the full
  upsert still requires `from`/`body` to set those columns, so the damage would be limited
  to the existing behaviour.

## 14. Open questions for the user

1. Retention: option A, B or C (section 9)? Recommended C.
2. `get_thread` default for removed mail: include with marker (recommended) or exclude unless `include_removed: true`?
3. Is `otherFolder` enough, or should the folder display name of a custom folder be exposed (one cached Graph call per folder)?
