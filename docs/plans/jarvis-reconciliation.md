# Jarvis facts - reconciliation of plans A-E

Orchestrator document. Binding for all five plans: where a plan differs from the contract
sheet below, the contract sheet wins and the plan is corrected.

Plans: [A](jarvis-A-recipients-owner-identity.md) - [B](jarvis-B-thread-navigation.md) -
[C](jarvis-C-teams-content.md) - [D](jarvis-D-mail-state.md) - [E](jarvis-E-new-part-of-mail.md) -
shared facts: [phase 0](jarvis-facts-phase0-findings.md).

## 1. Overlap table

| File | A | B | C | D | E |
|---|---|---|---|---|---|
| src/mcp/tools/search.ts | x | | x | x | x |
| src/mcp/tools/get-thread.ts | x | x | x | x | x |
| src/mcp/tools/get-recent-activity.ts | x | | x | x | |
| src/mcp/tools/list-threads.ts | | | | x | |
| src/mcp/tools/body-projection.ts | | | x | | x |
| src/mcp/tools/find-related.ts (new) + mcp-server.ts | | x | | | |
| src/store/types.ts | x | | | x | |
| src/store/schema.ts | x (v22) | x (v23) | | x (v24) | |
| src/store/message-store.ts + contract + in-memory store | x | x | x | x | |
| src/store/sqlite-message-store.ts (upsert SQL) | x | x | | x | |
| src/store/sqlite-message-store.ts (queries) | x | x | x | x | |
| src/sources/graph.ts (GraphMessage) | x | | | x | |
| src/sources/teams.ts, teams-channel.ts | x | | x | | |
| src/sources/http-graph-client.ts + fake | | | | x | |
| src/sync/sync-inbox.ts, sync-sent.ts | x | | | x | |
| src/sync/sync-teams.ts, sync-teams-channels.ts (`toMessage`) | x | | x | | |
| src/text/html-to-text.ts | | | x | | |
| messages_au FTS trigger narrowing | x (owner) | | | ~~x~~ dropped | |
| src/cli.ts + docs/migrations registry | x | | x | x | |

Hot spots: the three projections (all five), the upsert SQL (A, B, D), `toMessage` in
sync-teams (A, C), GraphMessage + sync-inbox (A, D).

## 2. Contract sheet (all new fields and parameters)

Conventions: parameters snake_case, response fields camelCase; every new field is omitted
when absent; booleans that can be unknown are tri-state by presence (absent = unknown,
`false` = a real no). Top-level shapes untouched.

### Owner identity - ONE name: `byOwner`

| Name | Where | Shape | Absent means | Item |
|---|---|---|---|---|
| `byOwner` | message object in search, get_thread, get_recent_activity (legacy + unified) | boolean | unknown (WhatsApp/Viva, Outlook row without sender, Teams owner id not known) | A |
| `byOwner` | inside each `reactions[]` entry | boolean | owner id unknown for that account | C |
| `byOwnerCount` | `find_related` `threads[]` | number, only when > 0 | none of the stored rows is by the owner | B |
| `by_owner` | search param | boolean | - | A |
| `fromMe` | get_thread (existing, unchanged rule: emitted only when true) | `true` | - | existing; A now also sets it on Teams owner rows |

Owner object id is **persisted** as `accounts.owner_object_id` (A, migration 22), so C can
compute reaction `byOwner` at read time. Not exposed in list_accounts.

### Item A - recipients and sender identity

| Name | Where | Shape | Absent means |
|---|---|---|---|
| `toRecipients`, `ccRecipients` | message object, 3 tools | `[{name?, email}]` | unknown (non-Outlook or no full payload); `[]` = known empty |
| `bccRecipients` | same | same, only when non-empty | no Bcc known |
| `recipientsTruncated` | same | `true` | no list cut (cap 50 per list in output) |
| `senderId` | same, Teams + teams-channel | string (Entra object id or app id) | no stable id (system event, non-Teams) |
| `senderType` | same, Teams + teams-channel | `"user" \| "application" \| "system"` | not a Teams row, or `from` null without eventDetail |
| `recipient_email` | search param | string | - |

Rule shared with C: `senderType: "system"` **iff** the row has `eventDetail` (= C's
`systemEvent` is present). `from` null without eventDetail (deleted messages) -> `senderType` absent.

### Item B - thread navigation

| Name | Where | Shape | Absent means |
|---|---|---|---|
| `before` | get_thread param | ISO; exclusive (same as search) | - |
| `after` | get_thread param | ISO; inclusive (same as search) | - |
| `around_message_id`, `around_time` | get_thread params | string / ISO | - |
| `hasMoreBefore`, `hasMoreAfter` | get_thread top level | `true` | known: nothing more on that side |
| `isAnchor` | get_thread message | `true` | not the anchor |
| `find_related` | new tool | `{anchor, count, threads}` (see plan B 3.3) | - |
| `reasons` | find_related thread | enum array: `same_subject` (B); `counterpart` deferred | - |
| `conversationStartedAt`, `conversationStartMissing` | find_related anchor + threads | ISO / `true` | unknown / start stored or unknown |

### Item C - Teams content

| Name | Where | Shape | Absent means |
|---|---|---|---|
| `body`, `snippet` | existing fields | now plain text with markers for Teams (value change, intended) | - |
| `attachments` | message object, 3 tools | `[{kind, name?, contentType?}]`, kind `file\|image\|card\|quote\|forward\|tab\|other` | Teams: none; other sources: not reported |
| `reactions` | message object, 3 tools | `[{type, name?, userId?, userName?, byOwner?, at}]` | Teams: none; other sources: not reported |
| `systemEvent` | message object, 3 tools | string, e.g. `"callEnded"`, `"unknown"` | a regular message / not applicable |
| `exclude_system_events` | param on get_thread, search, get_recent_activity | boolean, default false | - |

### Item D - mail state (Outlook only)

| Name | Where | Shape | Absent means |
|---|---|---|---|
| `isRead` | message object, 3 tools | boolean | unknown, never "unread" |
| `flagStatus` | same | `"notFlagged" \| "flagged" \| "complete"` | unknown |
| `importance` | same | `"low" \| "normal" \| "high"` | unknown |
| `categories` | same | non-empty `string[]` | none if `isRead` present, else unknown |
| `location` | same | `"inbox" \| "sentItems"` (+ `"archive" \| "deletedItems" \| "junk" \| "otherFolder" \| "deleted" \| "removed"` under retention B/C) | not Outlook |
| `locationChangedAt` | same | ISO | location is inbox/sentItems |
| `removedMessageCount` | list_threads thread | number > 0 | none |
| `include_removed` | param on search, get_recent_activity, list_threads (default false), get_thread (default per user decision) | boolean | - |

### Item E - new part of a mail (Outlook only)

| Name | Where | Shape | Absent means |
|---|---|---|---|
| `include_new_part` | get_thread, search param | boolean, default false | - |
| `newPart` | message object (get_thread, search) | string | not requested / not Outlook / no body / budget exhausted; never "empty reply" |
| `newPartStatus` | same | `"stripped" \| "no_quote_found" \| "undetermined"` | as newPart |
| `newPartTruncated` | same | `true` | not truncated |
| `newPartSignatureStripped` | same (renamed from `signatureStripped`) | `true` | no signature block recognised |

### Renames sent back to the sessions

- A: `sentByOwner` -> `byOwner`; param `sent_by_owner` -> `by_owner`; persist owner id in
  `accounts.owner_object_id`; senderType "system" rule as above; A owns the FTS trigger narrowing.
- B: `fromMeCount` -> `byOwnerCount` (from A's column); `counterpart` deferred (A's
  `by_owner` + `recipient_email` search filters cover "owner mailed X after T").
- C: reaction `fromMe` -> `byOwner` (tri-state, false when owner id known and different);
  reactor name lookup uses A's `sender_id` column; system rule as above.
- D: drop the FTS trigger narrowing (A owns it in v22); partial-merge is Outlook-only, Teams
  keeps full replace (C relies on it); at rebase, check find_related against tombstones.
- E: `signatureStripped` -> `newPartSignatureStripped`; under retention option C tombstones
  have no body_html, so the text path applies.

## 3. Schema migration numbers (build order)

| Version | Item | Content |
|---|---|---|
| 22 | A | sender_id, sender_type, sent_by_owner, recipients_json; accounts.owner_object_id; narrow messages_au; backfill from raw_json |
| 23 | B | subject_key + backfill; idx (thread_id, sent_at); idx (account, subject_key, sent_at) |
| 24 | D | flag_status, importance, categories_json, location (+ location_changed_at, internet_message_id + index under B/C); backfill |
| - | C | no schema change; data one-shot `teams-content-backfill` |
| - | E | none |

## 4. Build order

Default kept: wave 1 = A and B in parallel (own worktrees), merge **A first**, then B
rebased on A (both edit the upsert SQL and schema.ts). Plan B proposed starting only after
A merged; overruled: B builds in parallel from main, and its tests that depend on A's narrowed
trigger (37b) and `sent_by_owner` (`byOwnerCount`) are completed after the rebase on A, before merge. Then C (needs A's owner id and
sender_id), then D, then E. E is independent in code but last is fine; D's partial-merge
fix is the only data-loss bug (about 25 rows per month), and the stub heal in D recovers
past damage, so it does not need to jump the queue.
