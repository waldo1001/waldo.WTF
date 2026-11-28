# Plan C - Teams content: plain-text body, attachments, system events, reactions

Status: **Approved by user 2026-11-28.** Answers to the open questions (section 13):
- Q1: `exclude_system_events` defaults to `false`.
- Q2: system-event body is the marker `[system event: <type>]`.
- Q3: deleted Teams messages are left for later (out of scope).
- Q4: the reactor's `userId` is exposed.
Reconciled against the binding contract sheet in [jarvis-reconciliation.md](jarvis-reconciliation.md)
(build order: A, B, **then C**; C builds on A's migration 22).
Input: [jarvis-facts-phase0-findings.md](jarvis-facts-phase0-findings.md) plus the extra
live measurements in section 2 (read-only, 2026-11-28, sanitised: counts and shapes only).

## 1. Goal

A consumer (waldo.Jarvis, no model in the loop) reading a Teams chat through
`get_thread` / `search` / `get_recent_activity` gets:

1. a plain-text `body` (and a text `snippet`) for every Teams message with content,
   on new and existing rows, and Teams content findable through full-text search;
2. readable markers for inline images and attachments in that text, plus a structured
   `attachments` list; an image-only message says `[image]`;
3. system events marked (`systemEvent`) and optionally filtered out
   (`exclude_system_events`);
4. reactions per message (`reactions`), with an owner flag per reaction.

## 2. Cause, confirmed in code and lake

| Claim from the brief | Verdict | Evidence |
|---|---|---|
| `toMessage` in sync-teams stores HTML as `bodyHtml` only | **Confirmed** | [src/sync/sync-teams.ts:83-86](../../src/sync/sync-teams.ts#L83) |
| sync-inbox runs `htmlToText`, Teams does not | **Confirmed** | [src/sync/sync-inbox.ts:52-54](../../src/sync/sync-inbox.ts#L52) |
| `projectBody` reads only `body` | **Confirmed** | [src/mcp/tools/body-projection.ts:14](../../src/mcp/tools/body-projection.ts#L14) |
| snippet falls back to raw `bodyHtml` | **Confirmed**, in three copies | [get-thread.ts:150](../../src/mcp/tools/get-thread.ts#L150), [get-recent-activity.ts:270](../../src/mcp/tools/get-recent-activity.ts#L270) (search uses the FTS `snippet()` on column `body`, so Teams hits get an empty/useless snippet) |
| FTS is weakened for Teams | **Confirmed** | `messages_fts` indexes `body, thread_name, sender_name` ([schema.ts:53-81](../../src/store/schema.ts#L53)); body NULL on 1252/1302 Teams rows (30d) |
| teams-channel has the same gap | **Confirmed** | same `bodyHtml`-only mapping in [sync-teams-channels.ts:142-145](../../src/sync/sync-teams-channels.ts#L142); body NULL on 1294/1308 rows |

Why it looks "half fixed": the one-shot [body-backfill](../migrations/body-backfill.md)
(April 2026) filled `body` from `body_html` for every row then present, so Teams rows up to
2026-03 have a body. Every Teams row synced since has `body` NULL again (all-time: 10663 of
33404 Teams rows NULL; per month since 2026-05 ~97% NULL). Also: the upsert rewrites every
column ([sqlite-message-store.ts:190-210](../../src/store/sqlite-message-store.ts#L190)), so
**any re-sync of an old message (a reaction bumps `lastModifiedDateTime`) wipes the healed
body back to NULL**. Re-running `--backfill-bodies` alone is therefore not a fix; the mapper
must produce `body`.

Extra live measurements (all-time, `teams` + `teams-channel`):

- 3864 Teams rows have `body = ''`: the April backfill ran plain `htmlToText`, which turns
  `<systemEventMessage/>`, `<attachment id=..></attachment>` and image-only HTML into the
  empty string. The new converter must recompute these too, not only the NULL rows.
- System events: 4564, all `messageType = unknownFutureValue`, `eventDetail` set, `from`
  null, body `<systemEventMessage/>`. 14 `eventDetail.@odata.type` values seen (callStarted,
  callEnded, callRecording, callTranscript, chatRenamed, membersAdded/Deleted/Joined/Left,
  teamsAppInstalled, meetingPolicyUpdated, messagePinned, teamJoiningEnabled). teams-channel
  stores none: [sync-teams-channels.ts:169](../../src/sync/sync-teams-channels.ts#L169) skips
  `messageType !== "message"`.
- Attachments by contentType: `reference` (file) 305 - always has `name`;
  `application/vnd.microsoft.card.adaptive` 829 and `...card.o365connector` 472 - no name;
  `messageReference` 391 (quote/reply, `content` JSON carries `messagePreview`);
  `forwardedMessageReference` 11; `tabReference` 5 (has name). 843 bodies contain
  `<attachment id="...">` tags, so many attachments (mostly cards) are **not** referenced in
  the HTML.
- Inline images: 1777 bodies with `hostedContents` `<img>`, 68 with other `<img>`.
  2971 bodies contain `<emoji ... alt="...">` tags that `htmlToText` drops today.
- Reactions: 2537 reactions; `reactionType` is the emoji itself (e.g. thumbs-up),
  `displayName` is the reaction's name ("Like", "Heart", ...); `user.user.id` present on
  all, **`user.user.displayName` present on none** - a reactor's name is never in the payload
  and must be resolved from elsewhere (section 5.4). Max 11 reactions on one message.
- Reactions are picked up by the per-chat cursor (findings doc: 2341/2341). Each re-sync
  rewrites `raw_json`, so anything derived from `raw_json` at read time is always current.
- 77 rows have `deletedDateTime` set (75 with `body_html = ''`). Out of scope (section 9).

## 3. Approach in one paragraph

One pure module turns a stored Teams Graph payload into (a) plain text with markers,
(b) an attachments list, (c) a system-event type, (d) a reactions list. The **text** is
computed at sync time and stored in `body` (so FTS sees it), and recomputed for existing
rows by a one-shot data backfill. The **attachments, systemEvent and reactions** are derived
at read time from `raw_json` in the MCP projections: `raw_json` is on every row, is rewritten
on every re-sync (so reactions stay current with no extra work), and this avoids a schema
change and a second backfill. The system-event filter runs in SQL via
`json_extract(raw_json, '$.eventDetail')` so `limit` and `count` stay correct.

## 4. Schema migration

**No schema migration needed** (no new column, no `user_version` bump). One **data-only
one-shot migration** (registry entry, CLI flag) recomputes `body` for existing Teams rows,
same category as `repair-transcript-linkage`.

Confirmed by the orchestrator: C has no schema change. It reads two things A adds in
migration 22: `accounts.owner_object_id` and `messages.sender_id`.

## 5. Response fields and parameters

All new fields are **optional and omitted when absent**. No existing field is renamed,
removed or retyped; top-level shapes `{count, hits}`, `{count, messages}`, `{items}`,
`{count, accounts}` are untouched. "Teams sources" = `source` in `teams`, `teams-channel`.

### 5.1 Changed values (not shape)

| Field | Tools | Before | After |
|---|---|---|---|
| `body` | get_thread, search (`include_body: true`) | absent for 96% of Teams rows | plain text with markers (5.2) for every Teams message with content |
| `snippet` | get_thread, get_recent_activity | first 280 chars of raw HTML for Teams | first 280 chars of the plain text |
| `snippet` | search | FTS snippet over NULL body (empty-ish) | FTS snippet over the text |

`snippetFrom` and `projectBody` get one shared read-time fallback: when `body` is absent and
`bodyHtml` is present, use the converted text (Teams converter for Teams sources, `htmlToText`
otherwise). So snippets are **never raw HTML again**, even for a row not yet backfilled.
Changelog calls this out as an intended behaviour change.

### 5.2 Markers inside `body` (Teams sources only)

| Content | Marker |
|---|---|
| inline image (`<img>`, hosted or external) | `[image]` |
| `<emoji alt="X">` | `X` (the emoji itself) |
| `<attachment id>` -> `reference` (file) | `[file: <name>]` |
| -> `tabReference` | `[tab: <name>]` |
| -> adaptive / o365connector card | `[card]` |
| -> `messageReference` | `[quoted message]` |
| -> `forwardedMessageReference` | `[forwarded message]` |
| -> unknown contentType or id not found | `[attachment]` |
| attachment in the array but not referenced in the HTML | same marker, appended on its own line at the end |
| system event | `[system event: <type>]`, e.g. `[system event: callEnded]` |

An image-only message therefore has `body: "[image]"`. Card text and quote previews are not
expanded (section 9).

### 5.3 `attachments`

```json
"attachments": [
  { "kind": "file", "name": "Offer.pdf", "contentType": "reference" },
  { "kind": "image" },
  { "kind": "card", "contentType": "application/vnd.microsoft.card.adaptive" },
  { "kind": "quote", "contentType": "messageReference" }
]
```

- `kind`: `"file" | "image" | "card" | "quote" | "forward" | "tab" | "other"` (always present).
- `name`: present when Graph gives one (files, tabs); absent = no name available.
- `contentType`: Graph `attachment.contentType`; absent for inline images (they are
  hostedContents, not attachments).
- Order: body order for referenced items and inline images, then unreferenced attachments.
- Returned on: `get_thread` messages, `search` hit `message` (legacy and unified),
  `get_recent_activity` messages (legacy `messages[]` and unified `items[].message`).
- **Absence**: on a Teams message = it has no attachments and no inline images. On any other
  source = **not reported** (unknown), not "none". Stated in each tool description.

### 5.4 `reactions`

```json
"reactions": [
  { "type": "<emoji>", "name": "Like", "userId": "<aad-guid>", "userName": "...", "byOwner": true, "at": "2026-11-20T09:12:00.000Z" }
]
```

- `type`: Graph `reactionType` as-is (emoji; older rows may carry `like`/`heart`). Always present.
- `name`: Graph reaction `displayName` ("Like"); absent when Graph gives none.
- `userId`: reactor's Graph user id; absent when Graph gives none.
- `userName`: **resolved**, because Graph never sends it on a reaction (0 of 2537): the
  `sender_name` of a message in the same thread whose `sender_id` (A's column, migration 22)
  equals `userId`. One store query per call:
  `SELECT DISTINCT sender_id, sender_name FROM messages WHERE thread_id IN (...) AND sender_id IS NOT NULL`
  (uses B's `(thread_id, sent_at)` index from migration 23). No `json_extract` on
  `from.user.id`. Absent = not resolvable (the reactor never wrote in that thread).
- `byOwner`: tri-state, name per the contract sheet. `true` when `userId` equals the
  account's `accounts.owner_object_id` (A, migration 22); `false` when the owner id is
  known and differs; **absent when the owner id for that account is unknown** (or the
  reaction has no `userId`). Computed at read time; the tool description states the
  absence meaning.
- `at`: reaction `createdDateTime`, ISO string. Always present.
- Returned on the same three tools as `attachments`. Absence: Teams = no reactions;
  other sources = not reported.
- Note for consumers: a new reaction does not change `sentAt`, so `get_recent_activity`
  (windowed on `sent_at`) does not surface fresh reactions on old messages; `get_thread`
  does. Documented in the tool description; surfacing "changed since" is out of scope.

### 5.5 `systemEvent`

`"systemEvent": "callEnded"` - the `eventDetail.@odata.type` with the
`#microsoft.graph.` prefix and `EventMessageDetail` suffix stripped; `"unknown"` when
`eventDetail` is present but has no type. Present only on system events.
**Absence** = a regular message (Teams) / not applicable (other sources).
Returned on the same three tools. Detection is on `eventDetail` presence only. Shared rule
with A: A's `senderType: "system"` is set **iff** `eventDetail` is present, so `systemEvent`
is present exactly when `senderType` is `"system"`. A test pins that equivalence (test 43).

### 5.6 New parameter `exclude_system_events`

- Type `boolean`, optional, default `false` (current behaviour: events included).
- On `get_thread`, `search`, `get_recent_activity`.
- Implementation: added to the store options (`GetThreadOptions`,
  `SearchMessagesOptions`, `GetRecentMessagesOptions` as `excludeSystemEvents`) and applied
  in SQL as `NOT (m.source = 'teams' AND json_extract(m.raw_json, '$.eventDetail') IS NOT NULL)`
  before `LIMIT`, so `count` and `limit` reflect the filtered set. `muted_count` is unaffected.
- Default stays `false` because switching the default would change existing results; the
  description recommends `true` for triage consumers.

## 6. Files to touch

New:
- `src/text/teams-content.ts` (+ `.test.ts`) - pure: `teamsBodyText(payload)`,
  `teamsAttachments(payload)`, `teamsSystemEvent(payload)`, `teamsReactions(payload)`;
  accepts the parsed Graph chat or channel message.
- `src/store/backfill-teams-content.ts` (+ `.test.ts`) - chunked recompute of `body` from
  `raw_json` for Teams sources; updates only when the value differs.
- `src/mcp/tools/teams-projection.ts` (+ `.test.ts`) - read-time extras for a `Message`
  (parse `rawJson` once, only for Teams sources) and reactor-name resolution.
- `docs/migrations/teams-content-backfill.md` + row in [INDEX.md](../migrations/INDEX.md).

Changed:
- [src/text/html-to-text.ts](../../src/text/html-to-text.ts) - hook so `<img>`, `<emoji>`
  and `<attachment>` can be rendered by a caller-supplied replacer (default behaviour for
  Outlook unchanged, pinned by existing tests).
- [src/sources/teams.ts](../../src/sources/teams.ts), [src/sources/teams-channel.ts](../../src/sources/teams-channel.ts) -
  add `attachments`, `reactions`, `eventDetail` to the message types (types only).
- [src/sync/sync-teams.ts](../../src/sync/sync-teams.ts), [src/sync/sync-teams-channels.ts](../../src/sync/sync-teams-channels.ts) -
  mapper sets `body` from `teamsBodyText` (keeps `bodyHtml`). C is built on top of A's
  version of `toMessage` (A adds `senderId`/`senderType`); C only adds the `body` line.
- [src/mcp/tools/body-projection.ts](../../src/mcp/tools/body-projection.ts) - shared
  `plainText(m)` with read-time fallback; used by `projectBody` and the snippet helpers.
- [src/mcp/tools/get-thread.ts](../../src/mcp/tools/get-thread.ts), [search.ts](../../src/mcp/tools/search.ts), [get-recent-activity.ts](../../src/mcp/tools/get-recent-activity.ts) -
  new optional fields, new parameter, descriptions (absence semantics), snippet via `plainText`.
- [src/store/message-store.ts](../../src/store/message-store.ts), [sqlite-message-store.ts](../../src/store/sqlite-message-store.ts),
  [message-store-contract.ts](../../src/store/message-store-contract.ts), steered store if it
  wraps these options - `excludeSystemEvents`, `getSenderNamesForThreads(threadIds)` (over A's `sender_id`),
  `getOwnerObjectIds()` or equivalent read of A's `accounts.owner_object_id` if A's store API
  does not already expose it (reuse A's accessor when it exists).
- [src/cli.ts](../../src/cli.ts) - `--backfill-teams-content` flag.
- `.claude/skills/deploy-local` recipe lookup needs no change (reads the registry).
- Docs: [docs/changelog.md](../changelog.md), [docs/user-guide.md](../user-guide.md) (tool fields).

## 7. Existing rows

- `--backfill-teams-content` (registry name `teams-content-backfill`, run via
  `/deploy-local --migrate teams-content-backfill`): for every row with
  `source IN ('teams','teams-channel')` (~34.7k), parse `raw_json`, compute
  `teamsBodyText`, `UPDATE messages SET body = ? WHERE rowid = ? AND body IS NOT ?`.
  Covers the NULL rows **and** the 3864 empty-string rows. Chunked (5000) in transactions,
  progress output like `--backfill-bodies`.
- FTS: A narrows the `messages_au` trigger in migration 22 so it only reindexes when
  `body`, `thread_name` or `sender_name` change. The backfill changes `body`, so each
  updated row is still reindexed and the index is correct without a rebuild (test 24 runs
  against the post-A schema to prove it). Rows whose body does not change are skipped by
  `body IS NOT ?` and need no reindex; the routine ends with `INSERT INTO messages_fts(messages_fts)
  VALUES('optimize')` to compact. Idempotent: a second run updates 0 rows.
- Rows whose `raw_json` is missing or unparseable fall back to `htmlToText(body_html)`;
  counted and reported, never thrown.
- attachments / reactions / systemEvent need no backfill (read-time from `raw_json`).
- Order with the old `--backfill-bodies`: harmless either way (it only touches
  `body IS NULL`), but the registry note says to use the new one for Teams.

## 8. RED test list

Pure converter - `src/text/teams-content.test.ts`
1. `teamsBodyText renders paragraphs of an html body as plain text`
2. `teamsBodyText returns text-content bodies unchanged`
3. `teamsBodyText renders a hosted-content img as [image]` and an image-only body is exactly `[image]`
4. `teamsBodyText renders an external img as [image]`
5. `teamsBodyText renders an emoji tag as its alt text`
6. `teamsBodyText resolves <attachment id> to [file: name] for reference attachments`
7. `teamsBodyText renders card, quote, forward, tab and unknown attachments with their markers`
8. `teamsBodyText appends attachments not referenced in the html on their own line`
9. `teamsBodyText renders an attachment tag with an unknown id as [attachment]`
10. `teamsBodyText renders a system event as [system event: <type>]`
11. `teamsSystemEvent strips the graph prefix and suffix; returns unknown without @odata.type; undefined for a normal message`
12. `teamsAttachments lists items in body order with kind/name/contentType, omitting absent name/contentType`
13. `teamsAttachments returns undefined when there are no attachments and no inline images`
14. `teamsReactions maps type/name/userId/at and omits absent name/userId`
15. `teamsReactions sets byOwner true for the owner, false for others when the owner id is known, and omits it when the owner id is unknown`
16. `teamsReactions returns undefined for an empty or missing reactions array`

Sync - `sync-teams.test.ts`, `sync-teams-channels.test.ts`
17. `toMessage stores both body (text) and bodyHtml for an html chat message`
18. `toMessage stores the system-event marker as body`
19. `a re-sync of a reacted message keeps body populated` (upsert path, regression for the wipe)
20. `channelMessageToMessage stores text body for an html channel message`

Backfill - `backfill-teams-content.test.ts`
21. `fills NULL and empty-string bodies of teams and teams-channel rows from raw_json`
22. `does not touch outlook or whatsapp rows`
23. `second run updates 0 rows (idempotent)`
24. `updated rows are found by FTS search afterwards`
25. `falls back to htmlToText when raw_json is unparseable and reports the count`

Store - contract + sqlite
26. `getThread with excludeSystemEvents omits teams system events and still honours limit`
27. `getRecentMessages with excludeSystemEvents filters before LIMIT`
28. `searchMessages with excludeSystemEvents filters system-event hits`
29. `excludeSystemEvents never filters non-teams rows`
30. `getSenderNamesForThreads maps sender_id to sender_name within the given threads only`

Projection / tools
31. `snippet is plain text, never html, for a teams row without stored body` (get_thread, get_recent_activity)
32. `projectBody falls back to converted text when body is absent`
33. `get_thread returns attachments, reactions (with resolved userName) and systemEvent for teams messages`
34. `reaction userName is omitted when no message in the thread is from that user`
35. `non-teams messages never carry attachments, reactions or systemEvent`
36. `search and get_recent_activity (legacy and unified) carry the same new fields`
37. `exclude_system_events rejects non-boolean values with InvalidParams` (x3 tools)
38. `tool descriptions state absence semantics for attachments, reactions, systemEvent and reaction byOwner`

Pinned existing shapes (hard rule 1) - one per tool, exact key sets and order-independent `toEqual`
39. `get_thread top-level keys stay {count, messages[, bodyBudgetExhausted]} and an outlook message's keys are unchanged`
40. `search legacy result stays {count, hits, muted_count[, ...]} and unified hits keep {kind, message|segment, snippet, rank}`
41. `get_recent_activity legacy {count, messages, muted_count} and unified {items, muted_count} keep their keys; a teams message only gains the new optional keys`
42. `list_accounts result stays {count, accounts}` (C does not touch it; pinned as a guard against accidental change)

Shared rule with A
43. `systemEvent is present exactly when senderType is system` (projection over fixtures with and without eventDetail, incl. a deleted message with from null and no eventDetail)

## 9. Out of scope

- Expanding adaptive-card text, quote previews (`messagePreview`) or forwarded content into
  the body. Quote linkage to the quoted message belongs with **B** (thread navigation).
- Downloading hosted images or file content. Markers only.
- A `deleted` marker/field for the 77 deleted messages (open question 3).
- "Changed since" / reaction-recency surfacing in `get_recent_activity`.
- Reactions on Outlook / WhatsApp / Viva.
- Steering rules on attachment/reaction content.
- Owner identity itself (A), mail state and the partial-delta clobber (D), new-part-of-a-mail (E).

## 10. Dependencies and overlap

- **A (owner / Teams sender identity)** - lands before C. C reads A's
  `accounts.owner_object_id` for reaction `byOwner` and A's `messages.sender_id` for the
  reactor name lookup. Rule shared with A: `senderType: "system"` iff `eventDetail`
  (test 43). A also edits `toMessage` in sync-teams and narrows the `messages_au` trigger;
  C rebases on A and adds only the `body` mapping. A's message-level owner flag is `byOwner`
  (and A also sets the existing `fromMe` on Teams owner rows); C does not touch either.
- **B (thread navigation)**: `messageReference` attachments point at the quoted message; B
  may want to expose that id. There is no index on `messages.thread_id` (only `sent_at`,
  `account+source`); C's per-thread name lookup and `getThread` would both benefit if B adds
  one - B adds `(thread_id, sent_at)` in migration 23, which C's lookup uses.
- **D (mail state)**: confirmed in the reconciliation: D's partial-merge is Outlook-only and
  Teams keeps the full replace on upsert, which C relies on to keep `raw_json` (and so
  reactions) current. D no longer touches the FTS trigger (A owns it).
- **E (new part of a mail)**: E likely adds a body variant for Outlook; the shared
  `plainText(m)` helper from C is the natural place to plug in. Coordinate the helper name.
- All items add optional fields to the same three projections: the pinned-shape tests (39-42)
  should be shared, not duplicated per item.

## 11. Risks

- R1 Converter misses an HTML construct (code blocks, tables, `<at>` mentions). Mitigation:
  built on `htmlToText`; re-runnable backfill from `raw_json` at any time.
- R2 FTS noise: `[system event: callEnded]` and `[image]` tokens become searchable
  (`image`, `system`, `event`). Acceptable; markers use camelCase types so "call" does not
  hit 1800 call events. Alternative: leave system-event body empty (open question 2).
- R3 `json_extract` cost on unindexed paths: bounded by `sent_at` window / `thread_id` /
  FTS match; measured cost to be checked in the live proof (`get_recent_activity` hours=720).
- R4 The read-time `raw_json` parse adds CPU per projected Teams message (avg ~1.1 KB,
  max 500 per call) - negligible, measured in tests only for correctness.
- R5 Consumer impact: waldo.Jarvis sees `snippet` change from HTML to text. Intended,
  called out in the changelog; no field disappears.
- R6 Backfill runs while the daemon syncs: `/deploy-local --migrate` stops the daemon first.

## 12. Live proof (after deploy + `--migrate teams-content-backfill`)

All lake reads with `ssh waldomacmini1 'sqlite3 -readonly /Users/waldo/waldo-wtf/db/lake.db'`.

1. **Before** (recorded before deploy):
   `SELECT COUNT(*), SUM(body IS NULL), SUM(body = '') FROM messages WHERE source='teams' AND sent_at >= <now-30d ms>;`
   (expected today ~1302 / ~1252 / small).
2. Deploy, run the migration, then the same query: expect `body IS NULL` = 0 and
   `body = ''` only for deleted messages.
3. The brief's call: `get_thread` on the same oneOnOne chat with `include_body: true`:
   every message with text has `body`; no `snippet` starts with `<`.
4. Search proof: `search` for a word known to occur only in a Teams message body (picked
   live, not recorded) returns that message with a text snippet.
5. One live example each, located by SQL and then read through the MCP tool:
   - attachment: a row with a `reference` attachment -> `attachments[0].kind = "file"` with
     `name`, body contains `[file: ...]`; an image-only row -> `body = "[image]"`;
   - system event: a row with `eventDetail` -> `systemEvent` set; same thread with
     `exclude_system_events: true` -> event absent, `count` one lower;
   - reaction: a row with reactions -> `reactions[]` with `type`, `name`, `at`, `userName`
     resolved where the reactor wrote in the thread, and `byOwner` true/false (A is live
     before C, so the owner id is known for the synced accounts).
6. Repeat step 2 after 24h of normal sync: NULL count stays 0 (proves the mapper, not only
   the backfill, is fixed).

Evidence goes in the PR / progress note as counts and field names only - no names,
addresses or message content.

## 13. Open questions for the user

1. Is `exclude_system_events` default `false` right (no behaviour change), or should Jarvis's
   most-used tool default to excluding them?
2. System-event `body`: marker text `[system event: callEnded]` (searchable, readable) or
   leave `body` empty and rely on `systemEvent` only?
3. Deleted messages (77): add a `deleted: true` field and `[deleted message]` body now, or
   leave for later?
4. Is exposing the reactor's Graph `userId` acceptable, or should reactions carry only
   `userName` + `byOwner`? (A already exposes `senderId` with the same kind of id.)

## 14. Implementation notes (deviations accepted by the orchestrator 2026-11-28)

Built on main 939447b (schema 23, A and B merged). Deviations from sections 4-8:

1. `exclude_system_events` filters on A's `sender_type IS NOT 'system'` column (live: 4564/4564
   rows agree with `eventDetail`), not on `json_extract(raw_json, '$.eventDetail')`.
   `systemEvent` in the response is still derived from `eventDetail`; test 43 pins the equivalence.
2. get_thread reads through B's `getThreadWindow`. `excludeSystemEvents` is an option of
   `GetThreadWindowOptions` and applies to every slice query and to the `exists` queries behind
   `hasMoreBefore` / `hasMoreAfter` (flags then mean "more non-system rows"). Legacy `getThread`
   is not changed.
3. `around_message_id` pointing at a system event with `exclude_system_events: true`: the
   anchor is still returned (explicitly requested); the rest of the window skips system events.
   Documented in the get_thread description.
4. Owner id via A's existing `store.getAccountOwnerObjectId(username)`, once per account per
   call, compared case-insensitively (like A's `markTeamsOwner`).
5. Reactor names via a new `getSenderNamesForThreads(threadIds)` over A's `sender_id` and
   B's `(thread_id, sent_at)` index.
6. A narrowed `messages_au` to `AFTER UPDATE OF body, thread_name, sender_name`; the backfill
   updates `body`, so FTS stays in sync (test on the schema-23 db). The in-memory store in
   `src/testing/in-memory-message-store.ts` also implements the new option and lookup.
7. Read-time fields live in `src/mcp/tools/teams-content-projection.ts`
   (`projectTeamsContent(m, ctx)` + `TEAMS_CONTENT_FIELDS_DESCRIPTION`), mirroring A's
   `identity-projection.ts`. The two snippet helpers move to one `plainText(m)` in
   `body-projection.ts`. The sync mappers only gain the `body` line.

### Build results (2026-11-28)

- Full suite 2245 tests green (baseline 2137); typecheck unchanged (12 pre-existing errors,
  none in touched files); lint clean.
- Addition found on the live-lake copy: one HTML message consisting only of a `<video>`
  became empty text. Inline video now renders as `[video]` and lists as
  `attachments: [{kind: "other"}]` (no new kind, contract kept).
- Stryker, scoped to C's lines: 93.14% (501 killed, 1 timeout, 36 survived). Equivalent
  survivors justified:
  - `teams-content-projection.ts:67/87` - storing / passing an undefined owner id is
    indistinguishable from not storing it (`byOwner` is omitted either way).
  - `sqlite-message-store.ts:923` - `thread_id IN ()` returns no rows, same as the early return.
  - `teams-content.ts` parse guards (`raw === undefined`, catch body, `body?.`, `else if
    (content !== undefined)`) - every mutated path still yields `undefined`.
  - `backfill-teams-content.ts:82` (`rows.length < chunkSize` break) - the next query
    returns 0 rows and the loop ends anyway; the optimize statement content is not observable.
  - `body-projection.ts` length boundaries (`>` vs `>=`, `slice` when shorter) give identical
    output; pre-existing budget logic, unchanged.
  - `html-to-text.ts:5-10` survivors are pre-existing tag-set constants, not C code.
- Backfill timing on a read-only copy of the live lake (34712 Teams rows): 1.5 s, 18231 rows
  updated, 0 fallbacks; 30-day Teams body NULL 1253 -> 0; FTS integrity-check OK.
