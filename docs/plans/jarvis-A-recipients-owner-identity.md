# Plan A - recipients and owner identity (Jarvis facts)

Status: **Approved by user 2026-11-28.** Answers to the open questions:
- Q2: accept the Outlook alias false negatives (no proxyAddresses lookup).
- Q3: `by_owner` / `recipient_email` filters on `search` only.
- Q5: Teams `senderId` without email resolution.
- Q6: cap of 50 entries per recipient list in all three tools.
Input: [jarvis-facts-phase0-findings.md](jarvis-facts-phase0-findings.md) (shared facts),
plus the read-only live lake checks listed under "Evidence gathered for this plan".

## Goal

Make three facts machine-readable in `search`, `get_thread` and `get_recent_activity`, so
waldo.Jarvis can parse them without a model in the loop:

1. **Who an Outlook mail went to** (To / Cc, plus Bcc on sent items).
2. **Whether the account owner sent a message**, on every source where that can be
   decided, with a value that tells "no" apart from "unknown". For Teams this comes from the
   Graph user id, never from display names.
3. **Who sent a Teams message**: a stable sender id when Graph has one, and bots, apps
   and system events recognisable as such.
4. (Optional in the brief, included here) a structured way to ask "messages the owner sent
   to `<email>` after `<time>`".

## Scope boundary

- In: Outlook (`outlook`), Teams chats (`teams`), Teams channels (`teams-channel`) message
  rows; the three tools above; one schema migration; sync mappers for those sources.
- Out: WhatsApp, Viva Engage, calendar, transcripts (see "Out of scope").
- Strictly additive on the wire. Existing top-level shapes (`{count, hits}`,
  `{count, messages}`, `{items}`, `{count, accounts}`) and all existing fields keep their names,
  types and emission rules. The only existing fields that get **more** rows populated are
  `senderName` (Teams app senders) and `fromMe: true` in `get_thread` (Teams owner rows). See
  Risks R1/R2.

## Evidence gathered for this plan (live lake, read-only, 2026-11-28, counts only)

- Outlook: 33514 rows have `toRecipients` in raw_json; the 161 rows without it are exactly the
  clobbered minimal-delta rows from phase 0. 139 rows have an empty `toRecipients` (Bcc-only /
  undisclosed). 0 recipient entries lack `emailAddress.address`. Average To+Cc per mail 1.9,
  maximum **284**. `bccRecipients` non-empty on 9 rows, all `from_me = 1`.
- Outlook owner detection by email is weak: Sent Items rows show up to 7 distinct sender
  addresses per account (aliases, send-as, shared mailboxes); 3683 of 5811 Sent Items rows
  have a sender address that is not the account username. Only 8 non-Sent-Items rows have
  sender address == account username. So the Sent Items folder stays the main signal.
- Teams + teams-channel, all-time: `from.user.id` present on 28870 rows (userIdentityType
  aadUser 28771, skypeUser 81, anonymousGuest 17, personalMicrosoftAccountUser 1);
  `from.application` on 1276 rows (applicationIdentityType bot 172, office365Connector 1104,
  all with displayName); `from` null on 4566 rows (system events, messageType
  `unknownFutureValue`). 7 user rows have no displayName. No row has userPrincipalName.
- Teams + teams-channel, last 30 days (the "before" baseline for the live proof): 1304 rows,
  **0** with `sender_email`, 0 with `from_me = 1`. Breakdown: 1118 user rows (all have
  `from.user.id`, 0 lack `sender_name`), 7 application rows (all lack `sender_name`),
  179 system events (all lack `sender_name`).
- `accounts.display_name` is NULL on all 4 rows, so even display-name matching has nothing to
  compare against inside the lake. Owner id must come from MSAL.
- MSAL `Account.homeAccountId` (already passed to every sync in
  [src/auth/types.ts](../../src/auth/types.ts)) has the form `<objectId>.<tenantId>`: the owner
  object id is available at sync time without a new Graph call or scope.

## Design decisions (surfaced for approval)

D1. **New columns, not read-time raw_json parsing.** The recipients and sender facts get their
own columns. That keeps projection cheap (raw_json is the full Graph payload), lets the
`recipient_email` / `by_owner` search filters run in SQL, and survives a future
`$select` on the delta request.

D2. **The owner flag gets a new tri-state field, `byOwner`; `fromMe` is not changed.**
The existing `fromMe` is emitted only as `true` (absent = not from me OR unknown), and the
`from_me` column is `NOT NULL DEFAULT 0`, so it cannot carry "unknown". Changing `fromMe` to
emit `false` would change an existing field's emission rule (hard rule 1). So: new nullable
column `sent_by_owner`, new field `byOwner: boolean` (absent = unknown). `from_me` is kept
in sync (`from_me = 1` iff `sent_by_owner = 1`), so `fromMe` / `replied` / steering keep one
meaning. The name `byOwner` (param `by_owner`) is fixed by the
[reconciliation contract sheet](jarvis-reconciliation.md) and shared with C (reactions) and B
(`byOwnerCount`). The column keeps the name `sent_by_owner`.

D3. **Teams owner id = `homeAccountId.split(".")[0]`**, validated as a GUID. If the
account's homeAccountId does not have that form, Teams rows get no `byOwner` (unknown).
The flag is never guessed from names.

D4. **The owner object id is persisted in `accounts.owner_object_id`** (new column in
migration 22). Item C needs it at read time to compute `byOwner` on reactions. It is filled at
sync time: every Teams and Teams-channel sync derives it from MSAL `homeAccountId` (D3) and
writes it with `store.setAccountOwnerObjectId(username, oid)` when it is missing or different.
It is **not** exposed in `list_accounts`, and a pinned-shape test guards that. The migration
cannot fill it, because MSAL data is not in the database; it stays NULL until the first Teams
sync after deploy.

D4b. **Teams backfill of existing rows happens at sync time, not in the migration**, for the
same reason. The migration fills `sender_id` / `sender_type` from raw_json. Right after
storing the owner id, each Teams / Teams-channel sync runs one idempotent
`UPDATE ... WHERE account = ? AND source = ? AND sender_type = 'user' AND
sent_by_owner IS NULL`, using the persisted owner id, so after the first post-deploy sync it
touches 0 rows.

D5. **Narrow the FTS update trigger** (`messages_au`) to
`AFTER UPDATE OF body, thread_name, sender_name`. Today any UPDATE re-indexes the row in
`messages_fts`; the backfill touches about 70k rows and the per-sync owner UPDATE about 29k
rows once. With the narrow trigger, only rows whose indexed columns change (the about 1.3k
Teams app rows that get a `senderName`) are re-indexed. This is correct for every caller
because FTS indexes only those three columns. **A owns this change** (contract sheet). D has
dropped it from its migration, and C rebases on it.

D6. **Recipients are capped in the projection, not in storage**: at most 50 entries per list
in tool output, with `recipientsTruncated: true` when any list was cut. Storage keeps all of
them. The live maximum is 284, and 100 search hits times 284 would blow the context.

## New response fields

All of these are added to the per-message object of:
- `search`: `hits[].message` (legacy shape) and `hits[].message` for `kind: "message"` hits
  (unified shape);
- `get_thread`: `messages[]`;
- `get_recent_activity`: `messages[]` (legacy shape) and `items[].message` for
  `kind: "message"` (unified shape).

Every field is omitted when absent, following the existing convention. Each tool description
gets one paragraph that states the absence semantics below.

| Field | JSON shape | Sources | Absent means |
|---|---|---|---|
| `toRecipients` | `[{ "name"?: string, "email": string }]` | outlook | Recipients **unknown**: not an Outlook row, or the stored row has no full Graph payload (for example the clobbered minimal-delta rows). Present as `[]` means known and empty (Bcc-only / undisclosed). |
| `ccRecipients` | same | outlook | Same rule as `toRecipients`: present (possibly `[]`) whenever `toRecipients` is present. |
| `bccRecipients` | same | outlook | No Bcc known. Graph exposes Bcc only on the sender's own copy, so in practice only Sent Items rows carry it. Emitted only when non-empty. |
| `recipientsTruncated` | `true` | outlook | No list was cut. When present, at least one list was capped at 50 entries. |
| `byOwner` | `boolean` | outlook, teams, teams-channel | **Unknown**: WhatsApp / Viva rows; an Outlook row with no sender in its payload; a Teams user row whose account has not had a Teams sync since deploy, or whose owner id could not be derived. `false` is a real "not sent by the account owner". |
| `senderId` | `string` | teams, teams-channel | No stable Graph id: system events, or a non-Teams source. For `senderType: "user"` it is the Entra object id (`from.user.id`); for `"application"` it is the app id (`from.application.id`). |
| `senderType` | `"user" \| "application" \| "system"` | teams, teams-channel | Not a Teams row, **or** a Teams row with `from` null and no `eventDetail` (deleted messages). `"user"` = a person (`from.user`), `"application"` = bot or connector (`from.application`), `"system"` = the row has `eventDetail` (call started/ended, members added, ...). Shared rule with C: `senderType: "system"` iff C's `systemEvent` is present. |

Rules for `byOwner`:
- outlook, Sent Items rows (`from_me = 1`): `true`.
- outlook, Inbox rows with a sender: `true` if the sender address equals the account username
  (case-insensitive), else `false`. Known limit: mail the owner sent from an alias and that
  lands in the Inbox counts as `false` (8 rows match today; see R4).
- outlook, row without a sender in its payload: absent.
- teams / teams-channel, `senderType: "user"`: `true` if `senderId` == owner object id,
  `false` if different, absent if the owner id is unknown.
- teams / teams-channel, `"application"` or `"system"`: `false`.
- teams / teams-channel, `senderType` absent (`from` null without `eventDetail`): absent.
- whatsapp, viva-engage: absent (out of scope).

Changes to existing fields (same name, type and rule, more rows populated):
- `senderName` is now also set for Teams application senders, from
  `from.application.displayName`.
- `fromMe: true` (get_thread only) now also appears on Teams owner rows, because `from_me` is
  kept equal to `sent_by_owner = 1`. As a result `replied` in `get_recent_activity` can now be
  `true` for Teams threads (R2).
- `senderEmail` for Teams stays as it is: the dead `userPrincipalName` mapping is kept, so a
  payload that ever carries a UPN still fills it. No email is invented.

## New parameters (search only)

| Param | Type | Behaviour |
|---|---|---|
| `by_owner` | `boolean` | `true`: only rows with `byOwner = true`. `false`: only rows with `byOwner = false`. Rows with unknown owner never match either value. |
| `recipient_email` | `string` (minLength 1) | Case-insensitive exact match against any address in To, Cc or Bcc. Outlook only, so Teams rows never match. |

- The "at least one of" rule becomes `query | sender_email | sender_name | by_owner |
  recipient_email`, with an updated error text. All existing calls stay valid.
- Both are message-only filters, like `sender_email` (transcript hits ignore them).
- Item 4 is then: `search { by_owner: true, recipient_email: "<addr>", after: "<iso>" }`.
- Not added to `get_recent_activity` or `get_thread` (Q3).

## Schema migration

**Migration 22** (assigned in [jarvis-reconciliation.md](jarvis-reconciliation.md) section 3): `CURRENT_SCHEMA_VERSION` = 22. It is written as a
`migrateV22(db)` function that checks for each column first, so it can run again safely, like
`migrateV21`.

1. `ALTER TABLE messages ADD COLUMN sender_id TEXT`
2. `ALTER TABLE messages ADD COLUMN sender_type TEXT` (values `user` / `application` /
   `system`, NULL = unknown)
3. `ALTER TABLE messages ADD COLUMN sent_by_owner INTEGER` (NULL unknown, 0, 1)
4. `ALTER TABLE messages ADD COLUMN recipients_json TEXT`
   (`{"to":[{name?,email}],"cc":[...],"bcc":[...]}`, NULL = unknown)
4b. `ALTER TABLE accounts ADD COLUMN owner_object_id TEXT` (NULL until the first Teams sync,
   D4; never projected by `list_accounts`)
5. Replace `messages_au` with the narrow `AFTER UPDATE OF body, thread_name, sender_name`
   version (D5), **before** the backfill.
6. Backfill (pure SQL with `json_extract` / `json_each` / `json_group_array`, all inside the
   existing migration transaction):
   - outlook rows where `json_type(raw_json,'$.toRecipients') = 'array'`: build
     `recipients_json`, dropping empty names.
   - outlook: `sent_by_owner = 1` where `from_me = 1`; else `CASE lower(sender_email) =
     lower(account)` where `sender_email IS NOT NULL`; else NULL.
   - teams / teams-channel: `sender_type = 'user'` + `sender_id = from.user.id` where
     `from.user.id` is set; `'application'` + `from.application.id` where
     `from.application` is an object; `'system'` where `json_type(raw_json,'$.eventDetail')
     = 'object'`; otherwise (`from` null without eventDetail) `sender_type` and
     `sent_by_owner` stay NULL. `sent_by_owner = 0` for application and system rows; `sender_name = from.application.displayName` where it was NULL on application
     rows (this re-indexes FTS for about 1.3k rows, as intended).
   - Teams user rows keep `sent_by_owner` NULL until the first sync (D4b).
7. No index is added. Measure `recipient_email` / `by_owner` filter time on a copy of the
   lake during COVER. If it is above about 50 ms, add an index or a recipients side table in a
   follow-up.
8. Migration recipe `docs/migrations/recipients-owner-identity.md` plus a row in
   [INDEX.md](../migrations/INDEX.md): back up the lake first, pre/post-verify SQL (the counts
   in "Live proof" below), rollback = restore the backup (the columns are additive, and old
   code ignores them).

No resync is needed. The 161 clobbered Outlook rows stay without recipients and owner flag
(unknown) until D repairs or resyncs them.

## Files to touch

Store / schema
- [src/store/types.ts](../../src/store/types.ts): `Recipient`, `MessageRecipients`, `SenderType`;
  `Message.recipients?`, `senderId?`, `senderType?`, `byOwner?`.
- [src/store/schema.ts](../../src/store/schema.ts) + `schema.test.ts`: migration 22.
- [src/store/message-store.ts](../../src/store/message-store.ts): `SearchMessagesOptions.byOwner?`,
  `.recipientEmail?`; new `markTeamsOwner({account, source, ownerSenderId}): Promise<number>`;
  new `setAccountOwnerObjectId(username, oid)` and `getAccountOwnerObjectId(username)` (the
  getter is for C's read-time reaction `byOwner`). `AccountRecord` does not get the field, so
  `listAccounts` and `list_accounts` stay unchanged.
- [src/store/sqlite-message-store.ts](../../src/store/sqlite-message-store.ts): upsert columns,
  all row SELECT lists (around L716, L726, L824, L992, L1005), `fromRow` / `toRow`, search
  filters, `markTeamsOwner`, owner-id setter/getter on `accounts`.
- [src/store/message-store-contract.ts](../../src/store/message-store-contract.ts),
  [src/testing/in-memory-message-store.ts](../../src/testing/in-memory-message-store.ts): mirror.

Sources / sync
- [src/sources/graph.ts](../../src/sources/graph.ts): `GraphMessage.toRecipients?`,
  `ccRecipients?`, `bccRecipients?`.
- [src/sources/teams.ts](../../src/sources/teams.ts), [src/sources/teams-channel.ts](../../src/sources/teams-channel.ts):
  `from.application?`, `user.userIdentityType?`.
- New `src/sync/owner-identity.ts` (+ test): `ownerObjectIdFrom(account)`,
  `teamsSenderFrom(from)` -> `{senderId?, senderType, senderName?}`,
  `outlookRecipientsFrom(g)`, `outlookSentByOwner(...)`.
- [src/sync/sync-inbox.ts](../../src/sync/sync-inbox.ts), [src/sync/sync-sent.ts](../../src/sync/sync-sent.ts):
  recipients and `byOwner` in the mappers.
- [src/sync/sync-teams.ts](../../src/sync/sync-teams.ts), [src/sync/sync-teams-channels.ts](../../src/sync/sync-teams-channels.ts):
  sender identity and `byOwner` / `fromMe` in the mappers; store the owner id, then call `markTeamsOwner` once per run.

MCP
- New `src/mcp/tools/identity-projection.ts` (+ test): one projector for the 7 new fields,
  shared by the three tools (cap and truncation flag live here).
- [src/mcp/tools/search.ts](../../src/mcp/tools/search.ts), [get-thread.ts](../../src/mcp/tools/get-thread.ts),
  [get-recent-activity.ts](../../src/mcp/tools/get-recent-activity.ts) + their tests:
  projection, descriptions, search params.

Docs
- `docs/changelog.md`, `docs/user-guide.md` (tool fields), `docs/migrations/recipients-owner-identity.md`,
  `docs/migrations/INDEX.md`, `PROGRESS.md`.

## Seams

- Clock: unchanged (already injected). Graph and Teams are faked through the existing fakes, which
  gain recipients / `from.application` in their fixtures. MSAL `Account` is plain data
  (`homeAccountId` in fixtures uses fake GUIDs). SQLite is `:memory:`; the migration tests build
  a v21 db, seed raw_json rows and apply 22.
- Fixtures use invented example identities only (`alice@example.test`, GUID
  `00000000-0000-0000-0000-00000000000a`). No live names, addresses or ids.

## RED test list

Pinned existing shapes (hard rule 1). These are written first and must pass on unchanged code as
well, as a characterisation baseline:
1. `search pins legacy hit keys`: a row without any new data projects to exactly the pre-change
   key set and values (`toStrictEqual`), legacy and unified shape.
2. `get_thread pins message keys incl. fromMe:true-only rule`: an Outlook Sent row still emits
   `fromMe: true`; a non-owner row emits no `fromMe` key (never `false`).
3. `get_recent_activity pins legacy {count,messages,muted_count} and unified {items} shapes`
   and `replied` semantics for Outlook threads.
4. `new fields are purely additive`: with all new data present, the object minus the 7 new keys
   `toStrictEqual`s the pinned shape (one test per tool).

Store / migration
5. `migration 22 adds sender_id, sender_type, sent_by_owner, recipients_json and is re-runnable`.
6. `migration 22 backfills recipients_json from raw_json toRecipients/cc/bcc; empty to stays []`.
7. `migration 22 leaves recipients_json NULL for minimal-delta raw_json`.
8. `migration 22 sets sent_by_owner for outlook from from_me and sender==account; NULL when no sender`.
9. `migration 22 classifies teams rows user/application/system and fills app senderName`.
10. `migration 22 narrows messages_au: updating sent_by_owner does not touch messages_fts;
    updating body still re-indexes`.
11. Contract: `round-trips recipients, senderId, senderType, byOwner (absent stays absent)`.
12. Contract: `searchMessages byOwner=true/false excludes unknown rows`.
13. Contract: `searchMessages recipientEmail matches to/cc/bcc case-insensitively, not substrings`.
14a. Migration: `migration 22 adds accounts.owner_object_id (NULL) and is re-runnable`.
14b. Contract: `setAccountOwnerObjectId / getAccountOwnerObjectId round-trip; listAccounts
    result has no owner field` + `list_accounts pins {count, accounts} and per-account keys`
    (src/mcp/tools/list-accounts.test.ts).
14c. `migration 22 sets sender_type system only when eventDetail is present; from null without
    eventDetail leaves sender_type and sent_by_owner NULL`.
14. Contract: `markTeamsOwner sets sent_by_owner + from_me for matching sender_id, 0 for others,
    only where NULL, returns count; second run returns 0`.

Sync
15. `ownerObjectIdFrom returns the oid part of a valid homeAccountId; undefined otherwise`.
16. `sync-teams maps from.user.id -> senderId, senderType user, byOwner true for owner,
    false for others, fromMe mirrors`.
17. `sync-teams maps from.application -> senderType application, senderName from displayName,
    byOwner false`.
18. `sync-teams maps a row with eventDetail -> senderType system, no senderId, byOwner false`.
18b. `sync-teams maps from:null without eventDetail (deleted) -> no senderType, no byOwner`.
19. `sync-teams leaves byOwner absent when owner id cannot be derived` (never name-matched).
20. `sync-teams stores the derived owner id on the account, then calls markTeamsOwner once
    per run with it`.
21. Same as 16-18 and 20 for `sync-teams-channels`.
22. `sync-inbox maps to/cc/bcc recipients; byOwner true when sender == username, false
    otherwise, absent without from`.
23. `sync-sent maps recipients incl. bcc and byOwner true`.

MCP
24. `identity-projection caps each list at 50 and sets recipientsTruncated`.
25. `identity-projection omits name when empty, omits bccRecipients when empty, emits [] for
    known-empty to/cc`.
26. `search projects the new fields on legacy and unified message hits`.
27. `search accepts by_owner / recipient_email alone (no query) and rejects wrong types /
    empty string`.
28. `search by_owner + recipient_email + after answers "owner sent to X after T"`.
29. `get_thread projects the new fields`.
30. `get_recent_activity projects the new fields in legacy and unified shapes`.
31. `get_recent_activity replied becomes true for a Teams thread whose latest row is owner-sent`.
32. `tool descriptions state absence semantics for byOwner, recipients and senderType`
    (string contains).

## Risks

- R1 **Existing-field population changes.** `senderName` appears on Teams app rows and
  `fromMe: true` on Teams owner rows in get_thread. The type and rule do not change, but a Jarvis
  consumer that inferred "no fromMe on Teams" sees new values. This is intended.
- R2 **`replied` in get_recent_activity changes meaning in practice for Teams** (always false
  today, correct after this). Jarvis's "likely done" logic may react. This is intended, but the
  user should know.
- R3 **Steering**: sender and body rules apply only to `from_me = 0` rows
  ([steering-filter.ts](../../src/store/steering-filter.ts) L60-110). Owner Teams messages stop
  being muted by `body_contains` rules once they get `from_me = 1`. This matches Outlook
  behaviour, but it changes what is muted.
- R4 **Outlook owner false negatives**: mail sent from an alias that lands in the Inbox is
  `byOwner: false`. The Sent Items copy is still `true`, so threads stay right. Fixing it
  would need the owner's proxyAddresses (`/me?$select=proxyAddresses`), see Q2.
- R5 **homeAccountId oid vs `from.user.id`**: these should match for home-tenant accounts. Not
  verified against live data, because that would mean reading the MSAL token cache, which this
  plan avoids. The live proof checks it. If they do not match, the fallback is a `GET
  /me?$select=id` once per sync (User.Read is already granted).
- R6 **Concurrency with D's merge upsert** (phase 0 clobber): until D lands, a minimal
  read-toggle delta also nulls the new columns, the same as it nulls the body today. D's merge
  must treat `recipients_json`, `sender_id`, `sender_type`, `sent_by_owner` as payload-derived
  columns that a partial payload must not overwrite.
- R7 **Migration runtime at boot**: about 70k JSON-parsed rows in one transaction. Mitigated by
  D5. Measure on a copy of the lake before deploy; the event-loop watchdog only runs after
  boot.
- R8 **Payload size**: get_recent_activity can return 200 messages with recipients. At an
  average of 1.9 recipients that is about 25 KB more, bounded by the 50-per-list cap.

## Dependencies and overlap with B-E

Build order per the [reconciliation](jarvis-reconciliation.md): A (v22) merges first, then B
(v23) rebased on A, then C, D (v24), E.

- **D (mail state)**: shares the upsert in `sqlite-message-store.ts`, the Outlook mappers and
  `GraphMessage`. D's Outlook partial-delta merge must preserve A's columns (R6). D no longer
  narrows `messages_au`; A owns it in v22.
- **E (new part of a mail)**: touches `sync-inbox.ts` / `sync-sent.ts` / `GraphMessage`. If E
  adds `$select` (or `uniqueBody`) to the delta URL, the select **must** keep `from, sender,
  toRecipients, ccRecipients, bccRecipients`, or A's data stops arriving.
- **C (Teams content)**: lands after A and depends on it. It reads `accounts.owner_object_id`
  (through `getAccountOwnerObjectId`) for reaction `byOwner`, and uses A's `sender_id` column for
  reactor name lookup. Shared rule: `senderType: "system"` iff `eventDetail` is present (= C's
  `systemEvent`). C rebases its `sync-teams.ts` `toMessage` edits on A and reuses
  `teamsSenderFrom` instead of adding a second mapping.
- **B (thread navigation)**: `byOwnerCount` in `find_related` is computed from A's
  `sent_by_owner` column, and A's `by_owner` + `recipient_email` filters replace B's deferred
  `counterpart`. B adds fields to get_thread / search projections. Suggest that both
  use the shared `identity-projection.ts` pattern, or agree one projection module, to avoid
  conflicting edits in the three `projectCore` functions.

## Out of scope

- WhatsApp owner flag (exports carry no ids; the owner display name is not stored) and Viva Engage
  owner flag (external-tenant UPNs differ from the username; needs the Yammer user id). Both stay
  `byOwner` absent = unknown. Possible follow-up.
- Teams "recipients" (chat members) and resolving a Teams `senderId` to an email (needs
  `User.ReadBasic.All` and an extra Graph call per new sender), see Q5.
- Repairing the 161 clobbered Outlook rows (D).
- Alias-aware Outlook owner detection (R4 / Q2).
- Recipient filters on `get_recent_activity` / `get_thread`.
- Any write tool, any change to accounts or login.

## Live proof (after `/deploy-local`)

All lake queries are `ssh waldomacmini1 'sqlite3 -readonly .../lake.db'`. MCP calls go through
the deployed server. Only counts and booleans are recorded, never names, addresses or content.

1. **Migration landed**: `PRAGMA user_version` = 22; the four message columns and
   `accounts.owner_object_id` exist; after one Teams sync cycle, `owner_object_id IS NOT NULL`
   for every account that syncs Teams (value not printed), and `list_accounts` output has no
   new key;
   `SELECT count(*) FROM messages WHERE source='outlook' AND recipients_json IS NOT NULL`
   about equal to the number of rows with `json_type(raw_json,'$.toRecipients')='array'`
   (33514 today); the remainder = the minimal-delta rows.
2. **Recipients**: `get_thread` on a recent Outlook thread (threadId taken from
   `get_recent_activity { hours: 24, sources:["outlook"], kinds:["message"] }`) shows
   `toRecipients` / `ccRecipients` on every message, and `bccRecipients` on at least one Sent
   row if the thread has one. Spot-check one message's addresses against Outlook by hand.
3. **Owner flag on both sources**: `search { sender_name: "<owner surname>", after:
   "2026-11-25" }` returns Outlook and Teams hits with `byOwner: true`. Then
   `search { by_owner: true, after: "2026-11-25" }` includes Teams hits (R5 check: if it
   has 0 Teams hits after a Teams sync, the homeAccountId assumption failed, so switch to the
   `/me` fallback).
4. **Item 4**: `search { by_owner: true, recipient_email: "<a recent To address>", after:
   "<iso>" }` returns that sent mail and no others.
5. **Teams sender identity, before/after (last 30 days)**:
   `SELECT sender_type, count(*), sum(sender_id IS NULL), sum(coalesce(sender_name,'')=''),
   sum(sent_by_owner IS NULL) FROM messages WHERE source IN ('teams','teams-channel') AND
   sent_at >= <now-30d ms> GROUP BY sender_type`.
   Before (2026-11-28): 1304 rows, 0 with any sender id, 186 without sender name (179 system +
   7 application), 0 owner-flagged. Expected after: user rows have `sender_id` 100% and
   `sent_by_owner` non-NULL 100% once each Teams account has synced; application rows have
   `sender_id` and a name; what remains without a sender id is **system events**
   (`sender_type = 'system'`, about 179, expected: Graph has no sender for them), plus any
   `from`-null rows without eventDetail (deleted messages, `sender_type` NULL, 0 in the 30-day
   baseline). Each remaining row is explained by one of these two groups.
   Also `count(*) WHERE sent_by_owner = 1` per account > 0 for accounts that chat.
6. **Pinned shape**: one `search` and one `get_recent_activity { kinds:["message"] }` response
   compared key by key with a pre-deploy capture: every old key is still present with the same
   type.

## Open questions for the user

- ~~Q1~~ Resolved by the contract sheet: tri-state `byOwner` next to the unchanged `fromMe`.
- Q2. Accept the Outlook alias false negatives (R4) for now, or add a `/me?$select=proxyAddresses`
  lookup per sync so Inbox mail from any owner alias counts as owner-sent?
  **Recommended: accept for now** (the Sent Items copy is right; alias lookup is a follow-up).
- Q3. Should `recipient_email` / `by_owner` also be filters on `get_recent_activity`, or is
  `search` enough for Jarvis? **Recommended: search only.**
- ~~Q4~~ Resolved: persisted in `accounts.owner_object_id` (v22), because C needs it at read time.
  Not exposed in `list_accounts`.
- Q5. Is a Teams `senderId` (Entra object id) enough for Jarvis, or does it need the sender's
  email? Email needs an extra scope (`User.ReadBasic.All`) and a cached id-to-email lookup, so it
  is out of scope here. **Recommended: `senderId` is enough.**
- Q6. Recipient cap of 50 per list in tool output: OK, or should search / recent-activity
  return only counts by default and the full lists only on get_thread? **Recommended: cap 50 is OK.**
