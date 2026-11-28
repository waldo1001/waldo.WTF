# Plan B - thread navigation (anchored get_thread + find_related)

Status: **Approved by user 2026-11-28.** Answers: Q1 folder coverage is a separate later
item, not B; Q3 (steering) `find_related` stays unfiltered by steering; Q4 timestamps, no
back-fill. Build order (orchestrator): B builds in parallel with A from main 4a7bb65; the
migration sits at version 22 locally and is renumbered to 23 at the rebase on A;
`byOwnerCount` and test 37b are done after that rebase.
Reconciled with [jarvis-reconciliation.md](jarvis-reconciliation.md) (contract sheet is binding):
migration **23**, builds **after A (v22) is merged**, `byOwnerCount` from A's owner column,
`counterpart` deferred.
Input: [jarvis-facts-phase0-findings.md](jarvis-facts-phase0-findings.md).
Sanitised: no names, addresses, subjects or content from the live lake. Live cases are
referred to by date and role only ("the inbound reminder of 2026-11-09").

## 1. Goal

1. `get_thread` can return a window **anchored on a time or a message**, and says whether
   more messages exist on either side. Today it returns only the latest N or the first N
   ([sqlite-message-store.ts:708](../../src/store/sqlite-message-store.ts#L708)), so in a
   Teams 1:1 chat of 2,500 messages a task about a day three weeks ago only sees recent chat.
2. A new read-only tool `find_related` returns the threads that belong to a message beyond
   its own `conversationId`, each with the **reason** it counts as related.

## 2. Live investigation (read-only, 2026-11-28)

### 2.1 Why the 2026-11-09 mail and the 2026-11-21 reply have different threadIds

Not a waldo.WTF bug. Exchange threads them correctly; the lake is missing the link.

- The owner's reply of 2026-11-21 was **not** a reply to the 2026-11-09 mail. It replies
  to a **forward the same sender sent on 2026-11-18** ("Fwd: <same subject>"). A forward
  from the sender's side starts a new Exchange conversation.
- Proof from data we already store: Outlook `conversationIndex` (in raw_json) is a 22-byte
  header (1 reserved byte, 5 bytes of FILETIME, 16-byte GUID) plus 5 bytes per reply level.
  - 2026-11-09 mail: 22 bytes, root FILETIME = 2026-11-09 11:41:08Z (its own send time; a root).
  - 2026-11-21 reply: 27 bytes (one reply level), root FILETIME = **2026-11-18 11:15:18Z**,
    root GUID differs from the 11-09 mail.
- A read-only Graph lookup of that 2026-11-18 forward confirmed it exists in the mailbox,
  that its `conversationId` equals the reply's stored `thread_id`, and that it sits in a
  **user-created mail folder**, not Inbox. The owner's reply copy was moved into the same folder.
- In the lake, the reply's thread holds exactly 1 row (the Sent Items copy). The forward
  has no row at all.

### 2.2 Why the 2026-11-18 forward is not in the lake

Root cause: **waldo.WTF only syncs `mailFolders/inbox` and `mailFolders/sentitems`**
([sync-inbox.ts:10](../../src/sync/sync-inbox.ts#L10),
[sync-sent.ts:10](../../src/sync/sync-sent.ts#L10)). The forward lives in a user folder.
Either an inbox rule delivered it there directly, or the owner moved it out of Inbox, after
which Inbox delta sends `@removed` and `deleteMessages` drops the row. The lake cannot tell
which of the two: `sync_log` has no removed-count column and deletes leave no marker.

Ruled out:
- **Clobbered stub row** (phase-0 finding): no. The 2026-11-18 forward would need a stub
  row with `thread_id` NULL; the owner's work account has stubs dated 11-13 and 11-23..25
  only, and none carries that conversation. (Stub native-id ordinals also fall outside the
  range between the 11-09 and 11-21 rows, consistent with this.)
- **Never delivered / sender search bug**: no, Graph finds it by sender.

Scale: of the owner's 399 Outlook replies ("Re:"/"Antw:") over the last 90 days, **105 are
alone in their thread** in the lake, i.e. their parent is not stored. Missing parents are
the normal case, not an edge case. The second reported case (2026-11-26 13:05Z owner reply) has the same signature: a 27-byte conversationIndex whose root is not in
the lake. The wiki mention notification is an **unrelated
conversation** that only shares topic words; it arrived 1.5 h *after* the reply. Linking
those two is a topic search, not thread navigation (see Out of scope).

Folder coverage itself is **out of scope for B** (see Open questions Q1). B's job is to make
the gap visible and navigable with what is stored.

### 2.3 Teams 1:1 window

Longest Teams 1:1 chats in the lake: 2532, 2240, 1613 rows. `get_thread` today runs
`SCAN messages USING INDEX idx_messages_sent_at` (no index on `thread_id`), i.e. a walk of
130k rows filtered by thread. An anchored window needs a `(thread_id, sent_at)` index.

## 3. Design

### 3.1 get_thread: new optional parameters

All optional. Existing parameters (`thread_id`, `limit`, `include_body`, `from_start`) keep
their meaning and defaults exactly.

| Param | Type | Meaning |
|---|---|---|
| `before` | ISO-8601 string | Exclusive, same semantics as `search`'s `before`. Return the **latest** `limit` messages with `sentAt < before` (exclusive), chronological within the slice. |
| `after` | ISO-8601 string | Inclusive, same semantics as `search`'s `after`. Return the **earliest** `limit` messages with `sentAt >= after` (inclusive), chronological. |
| `around_message_id` | string | Window centred on that message (must belong to `thread_id`): up to `floor((limit-1)/2)` messages before it, the message itself, the rest after it. |
| `around_time` | ISO-8601 string | Same centring on a point in time: up to `floor(limit/2)` messages with `sentAt < t`, the rest with `sentAt >= t`. A bare date `2026-11-03` is read as `2026-11-03T00:00:00Z`. |

Rules (InvalidParams otherwise):
- Allowed combinations: none; `before`; `after`; `after`+`before` (range, earliest-first from
  `after`, capped by `limit`); `around_message_id`; `around_time`. Any other combination,
  or any of these together with `from_start: true`, is rejected.
- Unparseable timestamps rejected. `around_message_id` not found, or found in another
  thread, rejected with a message that says which.
- Ordering and tie-break stay `sent_at ASC, id ASC`; the anchor message is positioned by the
  `(sent_at, id)` tuple so duplicates at the same millisecond are not lost or doubled.
- If one side has fewer messages than its share, the other side is **not** back-filled
  (predictable, simple; the caller follows `hasMore*`).

### 3.2 get_thread: new response fields

Top-level shape `{count, messages, bodyBudgetExhausted?}` unchanged. Additive only:

| Field | Where | JSON | Absence means |
|---|---|---|---|
| `hasMoreBefore` | top level | `true` | Known: no message of this thread is older than the oldest returned one. |
| `hasMoreAfter` | top level | `true` | Known: no message of this thread is newer than the newest returned one. |
| `isAnchor` | on one item in `messages` | `true` | That item is not the `around_message_id` anchor (only ever set when that param is given). |

`hasMoreBefore` / `hasMoreAfter` are computed exactly (two `EXISTS` probes on the new index)
on **every** call, including the default latest-N mode, so a caller can see that a default
call was truncated. Present only when true (repo convention). The tool description states
explicitly that absence is a known "no", not "unknown". Empty thread: `{count: 0, messages: []}`
with neither flag.

Paging recipe documented in the description: next older page = `before: <oldest sentAt>`;
next newer page = `after: <newest sentAt>` (note: `after` is inclusive, so a caller paging
forward skips ids it already has). The tool description states that `before` is exclusive and
`after` inclusive, matching `search`, so Jarvis can reuse one mental model for both tools.

### 3.3 New tool find_related

Read-only. Steering is **not** applied (it is navigation from a known message, like
`get_thread`); see Q2.

Input:

| Param | Type | Default | Meaning |
|---|---|---|---|
| `message_id` | string, required | - | The anchor message `id` (as returned by search / get_thread / get_recent_activity). |
| `window_days` | number | 60 | Only consider messages within +/- this many days of the anchor's `sentAt`. Max 365. |
| `limit` | number | 20 | Max related threads. Max 50. |

Response (new tool, shape follows the `{count, <list>}` convention):

```json
{
  "anchor": {
    "id": "...",
    "source": "outlook",
    "account": "...",
    "threadId": "...",
    "threadMessageCount": 1,
    "conversationStartedAt": "2026-11-18T11:15:18Z",
    "conversationStartMissing": true
  },
  "count": 1,
  "threads": [
    {
      "threadId": "...",
      "threadName": "...",
      "source": "outlook",
      "account": "...",
      "messageCount": 1,
      "oldestSentAt": "...",
      "newestSentAt": "...",
      "nearestMessageId": "...",
      "byOwnerCount": 1,
      "reasons": ["same_subject"],
      "conversationStartedAt": "...",
      "conversationStartMissing": true
    }
  ]
}
```

Field semantics and absence:
- `anchor.threadId`, `threads[].threadName`: omitted when NULL in the lake (e.g. a stub row).
- `threadMessageCount`, `messageCount`: rows of that thread **in the lake** (all time).
- `nearestMessageId`: the message of that thread closest in time to the anchor (feed it to
  `get_thread` with `around_message_id`).
- `byOwnerCount`: number of stored rows of that thread with A's `sent_by_owner = 1`; omitted
  when 0 (absence = none of the stored rows is known to be by the owner; rows where A could
  not determine ownership count as not-by-owner).
- `reasons`: non-empty array of string enums, ordered strongest first:
  - `same_subject` - normalised subject equal (3.4).
  - Reserved, **not emitted by B**: `counterpart` (deferred; "owner mailed X after T" is
    covered by A's `search` filters `by_owner` + `recipient_email` + `after`) and
    `reply_header` (needs In-Reply-To/References, not stored). Listed in the tool
    description as future values so callers do not break when they appear.
- `conversationStartedAt`: decoded from Outlook `conversationIndex` root FILETIME (rounded
  to seconds). Omitted when the row has no parseable conversationIndex (non-Outlook, stub
  rows, malformed). Absence = unknown, not "no start".
- `conversationStartMissing: true`: the lake has no message of that thread with
  `sentAt <= conversationStartedAt + 60 s`, i.e. the message that started the conversation
  is not stored (other folder, moved, deleted). Omitted = the start is stored **or**
  unknown (when `conversationStartedAt` is also absent). Description spells this out.
- Ordering of `threads`: by number of reasons desc, then by `|nearest sentAt - anchor sentAt|` asc.
- The anchor's own thread is never in `threads`.
- Non-Outlook anchors (Teams, WhatsApp, Viva, teams-channel): `{anchor, count: 0, threads: []}`
  in B; the description says related-thread detection is Outlook-only. Unknown `message_id`
  -> InvalidParams.

### 3.4 Normalised subject key

`subjectKey(threadName)` in a new pure module `src/text/subject-key.ts`:
1. NFKC, trim.
2. Repeatedly strip a leading reply/forward prefix, case-insensitive, optional `[n]`
   counter, colon: `re, fw, fwd, aw, wg, antw, antwoord, doorst, tr, sv, vs, rv, r`.
3. Strip leading `[EXTERNAL]` / `[EXT]` tags only (other bracket tags such as tool names
   are meaningful and kept).
4. Collapse internal whitespace, lowercase.
5. Return `undefined` if the result is shorter than 6 characters (generic subjects like
   "vraag", "test" would match everything).

Stored in a new nullable column `messages.subject_key`, written by the store on every
upsert from `threadName` **for `source = 'outlook'` only** (no sync code change; inbox and
sent both go through `upsertMessages`). Query: `account = ? AND subject_key = ? AND
sent_at BETWEEN ? AND ? AND thread_id IS NOT NULL AND thread_id <> anchorThread`, grouped
by `thread_id`. Cross-account matching is not done (an owner reply always lands in the
same mailbox).

Why a stored column instead of matching at read time: the query must not scan 33k Outlook
rows and re-normalise in JS on each call, and FTS tokenisation of `thread_name` does not
give exact-subject semantics.

### 3.5 Dependencies and overlap with other items

- **A (recipients / owner flag), merges first**: B rebases on A. A adds columns
  (`sender_id`, `sender_type`, `sent_by_owner`, `recipients_json`) to the upsert SQL in
  [sqlite-message-store.ts:181](../../src/store/sqlite-message-store.ts#L181) and narrows the
  `messages_au` FTS trigger in v22. B adds `subject_key` to that same INSERT / ON CONFLICT
  list after A's columns, and relies on A's narrowed trigger: updating `subject_key`
  (upsert and backfill) must not re-index FTS (test 37b). B reads `sent_by_owner` for
  `byOwnerCount`. B does not parse recipients; `counterpart` is deferred (3.3).
- **D (mail state, partial-delta merge)**: D's merge-not-replace upsert must also preserve
  `subject_key` (new column). Order-independent if D merges by "keep existing column when
  the incoming value is absent", but D and B both edit the upsert SQL in
  [sqlite-message-store.ts:181](../../src/store/sqlite-message-store.ts#L181) -> merge
  conflict risk; D (v24) rebases on B. At D's rebase, D checks `find_related` against its
  tombstones (reconciliation sheet, D). Until D lands, stub rows have NULL `thread_name`, hence NULL
  `subject_key` and NULL `thread_id`: they are invisible to `find_related` and to
  `get_thread`, and B tolerates them (no crash on missing raw fields, tested).
  If the anchor itself is a stub: `anchor` without `threadId`, `count: 0`.
- **Folder coverage**: the 105-of-399 orphan replies are a sync-scope problem (Q1, possible
  separate item). D's retention decision partly covers moved mail (kept as tombstone /
  `location` instead of deleted), but not mail delivered straight into an unsynced folder.
- **C (Teams content)**: independent. Windowed `get_thread` gets more useful once Teams
  bodies are filled, no code coupling.
- **E (new part of a mail)**: E may want the parent of a reply; `find_related` +
  `conversationStartMissing` tells E when the parent is not in the lake, so E can fall back
  to the quoted text. No code coupling.
- **Migration order**: A = 22, **B = 23**, D = 24 (reconciliation 3).

## 4. Schema migration

**Yes: migration 23** (`CURRENT_SCHEMA_VERSION` 22 -> 23, on top of A's v22). Additive only, idempotent:

```sql
ALTER TABLE messages ADD COLUMN subject_key TEXT;
CREATE INDEX IF NOT EXISTS idx_messages_thread_sent ON messages(thread_id, sent_at);
CREATE INDEX IF NOT EXISTS idx_messages_account_subject_key
  ON messages(account, subject_key, sent_at) WHERE subject_key IS NOT NULL;
```

Plus a JS backfill inside the same `migrateV23(db)` function (pattern of the existing
`migrateV*` functions in [schema.ts](../../src/store/schema.ts)): select `id, thread_name`
for `source = 'outlook' AND thread_name IS NOT NULL` (~33.7k rows), compute `subjectKey`,
update in one transaction. Re-runnable (overwrites with the same value). `thread_id` values
are **not** touched: steering rules match on `thread_id`
([steering-filter.ts:89](../../src/store/steering-filter.ts#L89)), `list_threads` groups on
it and Jarvis stores thread ids on its tasks.

How existing rows get the new data:
- `subject_key`: migration backfill for existing Outlook rows; upsert for new/changed rows.
- `conversationStartedAt` / `conversationStartMissing`: computed at read time from raw_json,
  nothing stored. raw_json parse guarded (`source = 'outlook'` only; WhatsApp raw_json is
  not JSON on all 56k rows, so no `json_extract` over unfiltered rows).
- `hasMore*`, windows: pure query, no data change.

## 5. Files to touch

| File | Change |
|---|---|
| `src/store/schema.ts` | migration 23: column, two indexes, backfill; bump `CURRENT_SCHEMA_VERSION`. |
| `src/store/schema.test.ts` | migration tests. |
| `src/text/subject-key.ts` (+ `.test.ts`) | new pure normaliser. |
| `src/text/conversation-index.ts` (+ `.test.ts`) | new pure decoder: base64 -> `{rootTime, rootGuidHex, depth}` or undefined. |
| `src/store/message-store.ts` | new `getThreadWindow(opts): Promise<ThreadWindow>` and `findRelatedThreads(opts)`; types. `getThread` signature unchanged (used by [get-event.ts:91](../../src/mcp/tools/get-event.ts#L91)). |
| `src/store/sqlite-message-store.ts` | implement both; write `subject_key` in upsert (`toRow` + ON CONFLICT SET). |
| `src/testing/in-memory-message-store.ts` | same two methods for the fake. |
| `src/store/message-store-contract.ts` | contract tests run against both stores. |
| `src/mcp/tools/get-thread.ts` (+ test) | params, validation, new fields, description. |
| `src/mcp/tools/find-related.ts` (+ test) | new tool. |
| `src/mcp/mcp-server.ts` (+ test) | register `find_related`. |
| `docs/changelog.md`, `docs/user-guide.md` | via `/docs-update`. |
| `.claude/skills/local-smoke/SKILL.md` | only if it pins the tool count. |

No change to sync code, steering, `list_threads`, Jarvis.

## 6. RED test list

Pinned existing shape (written first, must pass before and after):
1. `get_thread default call keeps {count, messages} and every pre-existing item field` - golden of keys/values for a fixture thread (id, source, account, threadId, threadName, senderName, senderEmail, sentAt, snippet, chatType, replyToId, mentions, fromMe).
2. `get_thread from_start: true still returns the first N oldest-first` (existing contract tests stay untouched).
3. `get_thread with include_body keeps body/bodyTruncated/bodyBudgetExhausted semantics`.
4. `store.getThread signature and results unchanged` (get_event linked chat).
5. `list_threads response unchanged after migration 23` (`{count, threads}` + item fields).
6. `search / get_recent_activity item shape unchanged after migration 23` (subject_key never leaks into projections).

get_thread windows:
7. `before returns the latest limit messages strictly older than before, chronological`.
8. `after returns the earliest limit messages at or after after, chronological`.
9. `after+before returns the range, earliest-first, capped by limit`.
10. `around_time returns floor(limit/2) before and the rest from t, no back-fill`.
11. `around_time accepts a bare date as UTC midnight`.
12. `around_message_id centres on the anchor and marks it isAnchor: true`.
13. `around_message_id with same-millisecond siblings uses (sent_at,id) and neither drops nor duplicates`.
14. `hasMoreBefore/hasMoreAfter set exactly when more rows exist on that side, omitted otherwise` (both, one, none).
15. `default call on a thread longer than limit sets hasMoreBefore only`.
16. `empty or unknown thread returns {count:0, messages:[]} without flags`.
17. Validation: `from_start with any anchor -> InvalidParams`, `around_* with before/after -> InvalidParams`, `unparseable timestamp -> InvalidParams`, `around_message_id not found -> InvalidParams`, `around_message_id in another thread -> InvalidParams`.
18. `windowed query uses idx_messages_thread_sent` (EXPLAIN QUERY PLAN on the SQLite store).
19. `thread with stub rows (NULL thread_id) is unaffected` (stubs simply not in the thread).

subject key / conversation index:
20. `subjectKey strips stacked RE/FW/AW/Antw/Fwd prefixes incl. [n] counters, case-insensitive`.
21. `subjectKey keeps meaningful bracket tags, strips [EXTERNAL]`.
22. `subjectKey returns undefined for short/generic results and for empty input`.
23. `decodeConversationIndex returns root time, guid, depth for a 22-byte root and a 27-byte reply` (synthetic bytes).
24. `decodeConversationIndex returns undefined for malformed / short / non-base64 input`.

find_related:
25. `returns the other-thread reply with reason same_subject` (synthetic: inbound root mail + owner reply in a different thread, same normalised subject).
26. `marks conversationStartMissing when the thread's root FILETIME predates every stored row by > 60 s`.
27. `omits conversationStartMissing when the root message is stored`.
28. `omits conversationStartedAt for rows without conversationIndex (stub, Teams)`.
29. `excludes the anchor's own thread and threads outside window_days`.
30. `does not match across accounts`.
31. `orders by reason count then time distance; honours limit`.
32. `non-Outlook anchor returns count 0 with an anchor block`.
33. `stub anchor (no thread_id / thread_name) returns anchor without threadId and count 0, no throw`.
34. `unknown message_id -> InvalidParams`; `window_days/limit out of range -> InvalidParams`.
35. `steering rules do not hide related threads` (documents the decision; flips if Q2 says otherwise).
36. `byOwnerCount counts rows with sent_by_owner = 1 and is omitted when 0`.
36b. `reasons never contains counterpart or reply_header`.

migration / upsert:
37. `migration 23 adds subject_key, both indexes, backfills Outlook rows only, is idempotent on re-run`.
37b. `backfill and subject_key-only upserts do not touch messages_fts` (relies on A's narrowed messages_au).
38. `migration 23 leaves thread_id values byte-identical`.
39. `upsert writes subject_key for outlook and leaves it NULL for other sources`.
40. `upsert of a stub (no threadName) writes NULL subject_key` (D will later change merge semantics; this pins today's behaviour so D's test can flip it deliberately).

MCP surface:
41. `tools/list includes find_related with its schema; get_thread schema lists the new optional params`.

## 7. Risks

- **Subject collisions**: recurring automated subjects ("Weekly report", invoice reminders)
  produce many `same_subject` threads. Mitigated by `window_days`, min key length, limit,
  and the time-distance ordering; reason is explicit so the caller can judge.
- **Same subject, different matter**: a reply-all fork with an unchanged subject is shown
  as related although it is a separate discussion. Acceptable: "related" is a hint with a
  reason, not a merge.
- **conversationIndex decoding**: format is documented (MS-OXOMSG) but undocumented edge
  cases exist (some third-party clients write garbage). Decoder returns undefined on
  anything unexpected; tested with malformed input.
- **Migration on a 130k-row live DB**: two index builds + 33.7k updates. Expect seconds;
  run inside `/deploy-local` with WAL. Back-up per runbook first.
- **Rebase on A**: A (v22) changes the upsert SQL, schema.ts and the `messages_au` trigger;
  B is implemented on a branch from A's merged main, not in parallel against old main.
  If A slips, B waits (it needs `sent_by_owner` for `byOwnerCount`).
- **Merge conflict with D** on the upsert statement (3.5); D rebases on B.
- **Default-mode cost**: two extra `EXISTS` probes per `get_thread`; cheap with the new
  index, but the default call gets marginally slower before the index exists (the migration
  ships in the same release, so never in practice).
- **Tool count**: one more tool in `tools/list`; any test or smoke step pinning the count
  must be updated.

## 8. Out of scope

- Syncing more mail folders, or marking moved mail instead of deleting it (Q1). This is why
  the 2026-11-18 forward is missing; B only surfaces the gap.
- Storing `internetMessageHeaders` / In-Reply-To / References (needs per-message GETs;
  delta does not return headers). Reserved reason `reply_header`.
- Topic/keyword relatedness (the wiki mention notification vs the 2026-11-26 owner reply). That is
  `search`, not thread navigation.
- Rewriting or merging `thread_id` values.
- Related threads for Teams / WhatsApp / Viva.
- Fixing stub rows (D).
- Recipient storage (A) and the `counterpart` reason (deferred).

## 9. Live proof (after `/deploy-local`)

Via the MCP endpoint, as Jarvis would call it (results checked by eye, not recorded with
content):
1. `search` for the inbound reminder of 2026-11-09 on the owner's work account -> take its `id`.
2. `find_related {message_id}` -> expect one thread containing the owner's 2026-11-21 reply,
   `reasons: ["same_subject"]`, `conversationStartedAt` = 2026-11-18T11:15:18Z,
   `conversationStartMissing: true`. Two calls total.
3. Reverse: `find_related` on the 2026-11-21 reply -> expect the 2026-11-09 thread with
   `same_subject`; `anchor.conversationStartMissing: true`.
4. Pick the longest Teams 1:1 chat with traffic around 2026-11-03 (`list_threads source=teams`).
   `get_thread {thread_id, around_time: "2026-11-03", limit: 40}` -> messages straddle
   2026-11-03, `hasMoreBefore` and `hasMoreAfter` both true. Then
   `before: <oldest sentAt>` returns the previous page.
5. Default `get_thread` on the same chat -> unchanged messages vs. before deploy, plus
   `hasMoreBefore: true`.
6. Read-only SQL: `PRAGMA user_version` = 23 (or 24 if D already shipped); `EXPLAIN QUERY PLAN` of the window query
   shows `idx_messages_thread_sent`; `SELECT count(*) FROM messages WHERE source='outlook'
   AND thread_name IS NOT NULL AND subject_key IS NULL` is small (only short/generic keys).

## 10. Open questions (for the orchestrator to batch)

- **Q1** (to the user, possible separate item) Folder coverage: 26% of the owner's replies
  have no stored parent because the parent sits outside Inbox (user folders, moved mail).
  Start a separate item to sync all mail folders? D's retention decision partly covers
  moved mail; mail delivered straight into a user folder stays uncovered. Not part of B.
- **Q2** Should `find_related` apply steering (hide muted senders' threads) like `search`,
  or stay unfiltered like `get_thread`? Plan: unfiltered.
- **Q3** Windows: no back-fill when one side is short. Plan: no back-fill; caller follows
  `hasMore*`.

Resolved by reconciliation: migration number (23); `counterpart` deferred, not a B question;
`before` exclusive / `after` inclusive kept, matching `search`.

## 11. Implementation notes and deviations (build, 2026-11-28)

Built on `jarvis/B-thread-navigation`, rebased onto main 7822d38 (item A, v22).

- **Migration 23** (`THREAD_NAVIGATION_MIGRATION`), on top of A's v22. The
  `subject_key` column is appended after A's columns in the upsert SQL. Test 37b
  proves the backfill does not rewrite FTS thanks to A's narrowed `messages_au`
  (with the old trigger the same backfill causes 9x the writes).
- **Missing-start tolerance is 5 minutes, not 60 s** (3.3). The root FILETIME is
  the sender's client time and our `sentAt` is `receivedDateTime`; delivery delay
  and clock skew exceed 60 s. In addition, a row whose own conversationIndex has
  depth 0 (it started the conversation) is never flagged.
- **conversationStartedAt precision** is whole seconds after truncation: the
  header keeps the top 40 bits of the FILETIME, so it can be up to ~1.7 s early.
- **Extra store methods** beyond 3.x: `getMessage(id)` (anchor lookup for both
  tools) and `getThreadStats(threadId)` (anchor `threadMessageCount` and the
  missing-start check). `store.getThread` is unchanged (used by `get_event`).
- **`get_thread` now reads through `getThreadWindow` for every call**, including
  the default. Two pre-existing handler tests that asserted the internal
  `getThread` call were retargeted to `getThreadWindow`; no response-shape test
  changed. New queries use `SELECT *` so A's (and later D's) columns reach
  `fromRow` without editing them; a test pins byOwner, recipients and sender
  identity on windowed calls.
- **`byOwnerCount`** counts `sent_by_owner = 1` (contract sheet); omitted when 0.
- **Migration recipe added**: [thread-navigation](../migrations/thread-navigation.md)
  (not in the original file list; follows A's convention for automatic
  migrations).
- **Not changed**: `search.ts` (A owns it). `get-thread.ts` carries its own ISO
  parser identical to search's; merge them in a later refactor.
- **For D**: D's merge-not-replace upsert must keep `subject_key` (recompute from
  the merged `thread_name`), and `find_related` should be checked against D's
  tombstones at D's rebase (reconciliation sheet).

