# waldo.WTF MCP: fields and parameters added for Jarvis (2026-11-28)

Deployed on the Mac mini at main 839c78d, schema 25. Checked against the live `tools/list`.
Every existing field and top-level shape is unchanged: `{count, hits, muted_count}` (search),
`{count, messages}` (get_thread), `{count, messages, muted_count}` / `{items, muted_count}`
(get_recent_activity), `{count, accounts}` (list_accounts), `{count, threads}` (list_threads).
New fields are **omitted when absent**; the column "Absent means" is the contract.
"Message object" = `hits[].message` (search), `messages[]` (get_thread),
`messages[]` / `items[].message` (get_recent_activity).

## Owner and recipients (A) - message object in search, get_thread, get_recent_activity

| Field | Shape | Sources | Absent means |
|---|---|---|---|
| `byOwner` | boolean | outlook, teams, teams-channel | unknown (WhatsApp, Viva, Outlook copy without sender, Teams owner not determined). `false` = really not the owner. Never from display names. |
| `toRecipients`, `ccRecipients` | `[{name?, email}]` | outlook | recipients unknown. `[]` = known and empty. |
| `bccRecipients` | same | outlook | none known (only on mail the owner sent). |
| `recipientsTruncated` | `true` | outlook | no list cut (each list capped at 50). |
| `senderType` | `"user"` \| `"application"` \| `"system"` | teams, teams-channel | not Teams, or a Teams message without sender and event (deleted). |
| `senderId` | string (Entra object id / app id) | teams, teams-channel | no stable id (system events, non-Teams). |

Existing `fromMe: true` (get_thread) and `replied` (get_recent_activity) now also work for Teams.
Teams `senderEmail` stays absent (Graph chat messages carry no email).
search parameters: `by_owner` (boolean; unknown rows match neither value), `recipient_email`
(string, exact, To/Cc/Bcc, Outlook only). "Owner mailed X after T" =
`search {by_owner: true, recipient_email: X, after: T}`.

## Thread navigation (B)

get_thread parameters: `before` (ISO, exclusive), `after` (ISO, inclusive), `after`+`before`,
`around_message_id`, `around_time` (ISO; bare date = 00:00Z). Not combinable with `from_start`.
get_thread top level: `hasMoreBefore: true` / `hasMoreAfter: true` on every call; absent = known
nothing more on that side. `isAnchor: true` on the `around_message_id` message.

New tool `find_related {message_id, window_days? (60, max 365), limit? (20, max 50)}` ->
`{anchor, count, threads}`. Outlook only (other sources: `count: 0`). Not filtered by steering.
- `anchor`: `id, source, account, threadId?, threadMessageCount?, conversationStartedAt?,
  conversationStartMissing?, threadRemovedMessageCount?`
- `threads[]`: `threadId, threadName?, source, account, messageCount, oldestSentAt, newestSentAt,
  nearestMessageId, reasons, byOwnerCount?, conversationStartedAt?, conversationStartMissing?,
  removedMessageCount?`
- `reasons`: currently only `"same_subject"` (reserved: `counterpart`, `reply_header`).
- `conversationStartedAt` absent = unknown. `conversationStartMissing: true` = the mail that
  started the conversation is not in the lake; absent = stored or unknown.
- `byOwnerCount`, `removedMessageCount`, `threadRemovedMessageCount`: only when > 0.

## Teams content (C) - message object in search, get_thread, get_recent_activity

- `body` / `snippet` are plain text for Teams (snippet was raw HTML before). Markers: `[image]`,
  `[video]`, `[file: <name>]`, `[card]`, `[quoted message]`, `[forwarded message]`, `[attachment]`,
  `[system event: <type>]`. An image-only message is `[image]`.
- `attachments`: `[{kind, name?, contentType?}]`, kind `file|image|card|quote|forward|tab|other`.
  Teams: absent = none. Other sources: absent = not reported.
- `reactions`: `[{type, name?, userId?, userName?, byOwner?, at}]`. `userName` absent = not
  resolvable; `byOwner` absent = owner unknown. Teams: absent = none.
- `systemEvent`: e.g. `"callEnded"`, `"unknown"`; present exactly when `senderType` is `"system"`.
- Parameter `exclude_system_events` (boolean, default false) on search, get_thread,
  get_recent_activity; applied before `limit`. A system-event `around_message_id` anchor is still returned.
- A new reaction does not change `sentAt`, so get_recent_activity does not surface it; get_thread does.

## Outlook mail state (D) - message object in search, get_thread, get_recent_activity

| Field | Shape | Absent means |
|---|---|---|
| `isRead` | boolean | unknown, never "unread" |
| `flagStatus` | `"notFlagged"` \| `"flagged"` \| `"complete"` | unknown |
| `importance` | `"low"` \| `"normal"` \| `"high"` | unknown |
| `categories` | non-empty string[] | none when `isRead` is present; unknown otherwise |
| `location` | `"inbox"` \| `"sentItems"` \| `"archive"` \| `"deletedItems"` \| `"junk"` \| `"otherFolder"` \| `"deleted"` \| `"removed"` | not Outlook |
| `locationChangedAt` | ISO | location is inbox / sentItems |

Removed mail (left Inbox / Sent Items) is kept with its plain-text body, recipients and state as of
`locationChangedAt`. Defaults: **get_thread includes it** (`include_removed: false` excludes);
search, get_recent_activity and list_threads **exclude it** (`include_removed: true` includes).
list_threads threads gain `removedMessageCount` (only when > 0).

## Only the new part of a mail (E) - get_thread and search only

Parameter `include_new_part` (boolean, default false; works without `include_body`).

| Field | Shape | Absent means |
|---|---|---|
| `newPart` | string | not requested, not Outlook, no body stored, or body budget exhausted (`bodyBudgetExhausted: true`). Never "empty reply". |
| `newPartStatus` | `"stripped"` \| `"no_quote_found"` \| `"undetermined"` | as `newPart`. `no_quote_found` / `undetermined` = newPart is the full body. |
| `newPartTruncated` | `true` | not truncated |
| `newPartSignatureStripped` | `true` | no recognised signature removed (one may remain) |

`body` keeps its meaning. newPart shares the per-call body budget with `body`.

## Accounts (F)

- list_accounts `addedAt`: first seen, stable. For accounts from before 2026-11-28 it is the first
  time the lake stored data for them (original login dates were not kept).
- list_accounts `lastSyncedAt` (ISO): last tick that found the account in the auth cache; absent =
  not synced since 2026-11-28.
- diagnose_sync_health category `account-missing-from-auth` (warn), and the key in
  `summary.byCategory`.
