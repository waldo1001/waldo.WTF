# Jarvis facts - live proof log

Counts and field names only. No names, addresses or content.

## Baseline before any deploy (2026-11-28 10:44Z, schema 21, main 4a7bb65)

| Metric | Value |
|---|---|
| Teams rows, last 30d | 1302 |
| ... without sender_name | 185 |
| ... without sender_email | 1302 |
| ... from_me = 1 | 0 |
| ... body NULL | 1252 |
| ... body = '' | 0 |
| Outlook clobbered stub rows | 161 |
| Outlook rows with is_read set | 0 |

## Decisions recorded

- 2026-11-28: user approved A, B, C, D, E. D retention = option C (slim tombstone);
  get_thread includes removed mail with location marker by default. Recommended answers to
  all smaller open questions accepted.

## Fix: flaky fs-node watch test (main 1abb7c4)

Pre-existing flake (failed on unchanged main 1 of 3 full runs, tripped the fs-node branch gate).
Fixed by waiting for chokidar `ready`; 5 of 5 full runs green after. Test-only, shipped with A.

## Item A - deployed 2026-11-28 11:20Z (main 7822d38, schema 22)

- Backup before deploy: `/Users/waldo/waldo-wtf/db/lake.db.pre-v22-20261128` (sqlite .backup with
  service stopped; quick_check ok, user_version 21, 129612 rows = live).
- Dry run of migration 22 on a live copy: 24 s, integrity ok.
- Health ok, Funnel on, first sync tick complete 11:32Z, 0 errors; owner_object_id set on 4/4 accounts.
- search sender_name <owner surname> after 2026-11-25, limit 40: 40 hits, outlook 21 x byOwner true,
  teams 19 x byOwner true. Teams hit keys add byOwner, senderId, senderType; Outlook hit keys add
  byOwner, toRecipients, ccRecipients. Top-level {count, hits, muted_count, steering_hint} unchanged.
- get_thread on the latest owner-sent Outlook thread: toRecipients [{name, email}] x2, ccRecipients [],
  byOwner true, fromMe true; top-level {count, messages} unchanged.
- Teams last 30d (1302 rows): without sender identity 185 (no sender_name) -> 179 (no senderId);
  all 179 remaining are system events (senderType system, byOwner false). senderType user 1117,
  application 6 (now with senderName), system 179. byOwner true 457, false 845, unknown 0
  (before: from_me 457 vs 0). senderEmail stays absent on Teams by design (no UPN in chat payloads).

## Item B - deployed 2026-11-28 (main 939447b, schema 23)

- Backup: `lake.db.pre-v23-20261128` (service stopped, quick_check ok, user_version 22, rows = live).
- Dry run of migration 23 on a live copy: 19 s, quick_check ok, subject_key on 33324 of 33675 Outlook rows.
- Health ok, schema 23, Funnel on; local smoke 15 tools incl. find_related.
- Proof 1 (two calls): find_related on the brief's 2026-11-09 inbox mail -> 1 thread, reasons
  [same_subject], newest 2026-11-21, byOwnerCount 1, conversationStartedAt 2026-11-18T11:15:18Z,
  conversationStartMissing true (the forward that started it is in an unsynced folder). get_thread on
  that thread -> the owner's reply of 2026-11-21, byOwner true.
- Proof 2: Teams chat of 1999 messages. Default get_thread limit 10 -> 2026-11-12..11-17, hasMoreBefore
  true. around_time 2026-11-03T12:00Z limit 10 -> 2026-10-27 .. 2026-11-03 (x2) .. 2026-11-12, both
  hasMore flags; top-level adds only hasMoreBefore/hasMoreAfter.

## Item C - deployed 2026-11-28 (main 089c2d5, schema 23, one-shot teams-content-backfill)

- Backup: `lake.db.pre-teamsC-20261128` (service stopped, quick_check ok, rows = live).
- Backfill run with the service stopped: 34712 Teams rows scanned, 18232 bodies updated, 0 fallbacks,
  0.9 s; quick_check ok after; health ok, Funnel on.
- Teams body NULL: all-time teams 10663 -> 0 (body '' 3864 -> 74, deleted messages), teams-channel
  1294 -> 2; last 30 days 1252 -> 0. HTML left in html-payload bodies: 0.
- get_thread include_body on a recent Teams chat with an inline image (30 msgs): body on 30/30,
  0 snippets starting with '<', [image] marker present.
- Attachment: attachments [{kind: file, name, contentType: reference}], body contains "[file: ...]".
- System events: thread of 500 msgs, 91 with systemEvent (callStarted/Ended/Recording/Transcript,
  membersJoined/Left), all senderType system; exclude_system_events true -> 0 events left.
- Reaction: reactions [{type, name: Like, userId, userName (resolved), byOwner: true, at}].
- search for a word occurring only in a Teams body: 1 hit, source teams, text snippet.
- To do: repeat the body-NULL count after 24 h of sync (proves the mapper fix, not only the backfill).

## Item D - deployed 2026-11-28 12:55Z (main b45eb51, schema 24, retention option C)

- Backup: `lake.db.pre-v24-20261128` (service stopped, quick_check ok, user_version 23, rows = live).
- Note: the local smoke run before this deploy failed on a fixed 6 s boot wait in the orchestrator's
  smoke harness and the deploy chain did not stop on it. Re-run after deploy with a readiness wait:
  PASS twice (15 tools, include_removed listed, public 401, internal 200). Harness fixed.
- Migration 24 backfill: location inbox 27865, sentItems 5811; is_read set on all Outlook rows (was 0).
- Stub heal: 161 clobbered rows -> healed 20/tick per account, 0 gone, 0 failed; completed 13:42Z.
- User actions on one of the owner's mailboxes (mark read, flag, archive), next inbox tick 17:22:58Z,
  log `outlook sync removals: folder=inbox removed=3 resolved=3 unresolved=0`. Through MCP:
  - read: isRead false (12:55Z backup) -> isRead true, location inbox;
  - flagged: flagStatus flagged, location inbox;
  - archived: location archive, locationChangedAt 2026-11-28T17:22:58Z, returned by get_thread
    (default include), absent from default search, present with include_removed true.
- Read state changes arrive through the delta (no follow-up refresh item needed).

## Item E - deployed 2026-11-28 (main 2c2025b, schema 24, no migration)

- Backup: `lake.db.pre-newpartE-20261128` (service stopped, quick_check ok, rows = live). Smoke PASS.
- Evidence message (owner's 2026-11-21 reply from brief E), get_thread include_new_part true:
  newPartStatus stripped, newPartSignatureStripped true, newPart 24 chars / 3 lines, starts with the
  three-word answer from the brief, no quoted header lines. include_body true: body 1796 chars
  unchanged, no newPart keys without the parameter.
- Size, deployed extractNewPart, read-only: last 200 Outlook messages: stripped 32, no_quote_found 164,
  undetermined 4; 2902142 -> 2756451 chars (0.950). Last 500 human replies/forwards: stripped 490,
  no_quote_found 6, undetermined 4; 2579328 -> 255341 chars (0.099).

## Item F - deployed 2026-11-28 17:3xZ (main 839c78d, schema 25)

- Before deploy, list_accounts addedAt = tick times of 2026-11-28 17:22-17:30Z (overwritten every tick).
- Backup: `lake.db.pre-v25-20261128` (service stopped, quick_check ok, rows = live). Smoke PASS.
  Dry run of migrations 24+25 on an older copy: quick_check ok, addedAt restored as below.
- Call 2 (after first tick, 17:44Z) and call 3 (after the next tick, 18:03Z): addedAt identical in both
  (2026-04-14T21:19:38Z, 2026-04-14T21:33:34Z, 2026-04-14T21:58:47Z, 2026-04-20T17:11:02Z = first
  stored import per account); lastSyncedAt moved for all 4 accounts.
- Tick log: `sync tick complete: 4 account(s), 5 profile(s), 25 ok, 0 error(s)`.
- diagnose_sync_health: healthy, 0 findings, account-missing-from-auth 0.

## Follow-up checks

- C mapper (new Teams rows store a text body): no Teams rows were written between the C deploy and
  18:00Z (quiet Saturday), so it is proven by tests only so far; Teams body NULL over 30 days is 0.
- D stub heal: 0 stubs left.
- One-off failure of `src/index.test.ts > main() calls scheduler.start ...` in 1 of 4 full runs while
  another session ran tests in parallel (green 3 of 3 alone). Not investigated.
