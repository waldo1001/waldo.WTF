# Jarvis facts - phase 0 findings (shared input for plans A-E)

Measured 2026-11-28 on the live lake (Mac mini, `sqlite3 -readonly` over SSH) plus a
read of the code on `main` at 4a7bb65. Sanitised: no names, addresses or content.
Counts are "last 30 days by sent_at" unless stated otherwise.

## Schema

- `PRAGMA user_version` = **21**; `CURRENT_SCHEMA_VERSION = 21` in
  [src/store/schema.ts:4](../../src/store/schema.ts#L4). Migration numbers for this
  work are assigned by the orchestrator, not by a plan.
- `messages` columns: id, source, account, native_id, thread_id, thread_name,
  sender_name, sender_email, sent_at, imported_at, is_read, body, body_html, raw_json,
  chat_type, reply_to_id, mentions_json, from_me (NOT NULL DEFAULT 0).
- `messages_fts` (fts5, external content) indexes **body, thread_name, sender_name** only.
- `accounts(username, display_name, tenant_id, added_at)` - **no owner Graph user id
  (object id) is stored**. Owner identity for Teams has to come from somewhere new
  (MSAL account `homeAccountId`/`idTokenClaims.oid`, or `/me`).
- raw_json is present on every row of every source.

## Outlook raw_json (1877 rows / 30d)

Full Graph message payload (no `$select` in the delta request) on 1852 rows:
toRecipients, ccRecipients, bccRecipients, isRead, flag{flagStatus,...}, categories,
importance, parentFolderId, internetMessageId, conversationId, conversationIndex,
replyTo, sender, from, body, bodyPreview, inferenceClassification, lastModifiedDateTime,
webLink. 39 meeting messages also carry meeting fields.

**Not stored**: `uniqueBody`, `internetMessageHeaders` (so no In-Reply-To / References),
folder display names.

All-time distributions: flagStatus notFlagged 33126 / flagged 374 / complete 14;
importance normal 31308 / low 2112 / high 94; categories non-empty on 13 rows;
bccRecipients non-empty on 9 rows; 8 distinct parentFolderId values.
`messages.is_read` column is NULL on **every** Outlook row (never set).
`from_me`: 5811 rows = 1 (Sent Items), 27864 = 0.

## !! Delta state-change clobbers rows (affects A, B, D, E)

25 rows in the last 30 days, **161 all-time** (2026-04-16 .. 2026-11-25), have a raw_json of
only `{@odata.type, id, parentFolderId, isRead}`. Graph's inbox delta sends a minimal
payload for some state changes (read toggled). `toMessage`
([src/sync/sync-inbox.ts:29](../../src/sync/sync-inbox.ts#L29)) builds a Message
without subject/from/body/conversationId and `sentAt = importedAt`, and the upsert
([src/store/sqlite-message-store.ts:190](../../src/store/sqlite-message-store.ts#L190))
overwrites every column. Result: the stored mail loses body, sender, thread_id
(NULL) and its sent_at jumps to the moment of the read. Those 161 mails are currently
content-less in the lake. Whoever owns mail state (D) must make partial deltas merge,
not replace; A/B/E must not assume every Outlook row has a full payload.

## Do state changes come through the delta?

- Outlook: yes. All 1852 full rows of the last 30 days have
  `imported_at >= lastModifiedDateTime - 60s`, i.e. the row was rewritten after its last
  change; plus the 161 minimal payloads above. But only raw_json changes: no column
  holds read/flag state.
- Removal: `@removed` entries -> `deleteMessages` (row gone). Moved/archived mail
  disappears; there is no marker.
- Teams: per-chat cursor `$filter=lastModifiedDateTime gt <cursor>`. Reactions bump
  lastModifiedDateTime: of 2341 reactions created >10 min after their message (all-time),
  2341 have `imported_at >= reaction.createdDateTime` -> reactions are picked up.

## Teams (`source = 'teams'`, 1302 rows / 30d)

raw_json keys (all rows): id, chatId, replyToId, messageType, from, body{contentType,content},
attachments, reactions, mentions, eventDetail, subject, summary, importance, locale,
createdDateTime, lastModifiedDateTime, lastEditedDateTime, deletedDateTime, etag,
policyViolation, webUrl, channelIdentity.

| Metric (30d) | Count |
|---|---|
| total | 1302 |
| body NULL | **1252** (all html-content rows; only bodyHtml stored) |
| body_html NULL | 50 (text-content rows, body set) |
| sender_name NULL/empty | 185 = 179 system events + 6 application senders |
| sender_email NULL | **1302** (all) |
| from_me = 1 | **0** |
| messageType `message` / `unknownFutureValue` (= systemEventMessage) | 1123 / 179 |
| `from` null (system event) | 179 |
| `from.application` set (bot/app) | 6 |
| `from.user` set | 1117; keys: id, displayName, userIdentityType, tenantId - **no userPrincipalName** |
| messages with attachments | 62: reference (files, name present) 34, adaptive card 20 (no name), messageReference 16, forwardedMessageReference 1 |
| inline hostedContents images in body_html | 52 |
| messages with reactions | 68; reaction keys reactionType, displayName, reactionContentUrl, createdDateTime, user{user{id, displayName, userIdentityType, tenantId}} |
| thread_id NULL | 0 |
| chat_type column | NULL on every Teams row (all-time) |

eventDetail types seen: callStarted 29, callEnded 32, callRecording 58, callTranscript 14,
chatRenamed 8, membersAdded 8, membersDeleted 4, membersJoined 17, membersLeft 3,
teamsAppInstalled 4, meetingPolicyUpdated 2.

Consequences: Teams full-text search runs on NULL body for 96% of rows (only
thread_name/sender_name match). `senderEmail` from `from.user.userPrincipalName` is
dead code for chat messages. Owner flag must use `from.user.id` vs. owner object id.

`teams-channel` (1308 rows all-time, 2 in 30d): body NULL on 1294, sender_email NULL on
all 1308 - same gap.

## Accounts (for item F, noted here only)

Outlook rows exist for 4 usernames, two of them in the same secondary tenant
(68 and 582 rows). To be compared with list_accounts in item F.
