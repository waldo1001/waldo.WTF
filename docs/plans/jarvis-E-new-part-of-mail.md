# Plan E: only the new part of a mail (`newPart`)

Status: **Approved by user 2026-11-28.** Answers to the open questions (section 11):
- Q1: strip recognised signatures inside `newPart` (flagged by `newPartSignatureStripped`).
- Q2: no `newPart` on `get_recent_activity`.
- Q3: Teams `newPart` is decided after C; out of this build.
- Q4: names as planned: `include_new_part`, `newPart`, `newPartStatus`, `newPartTruncated`,
  `newPartSignatureStripped`.

Build base: `main` b45eb51 (A, B, C, D merged, schema 24). Build-time deviations from the
plan text are listed in section 12.

Input: [jarvis-facts-phase0-findings.md](jarvis-facts-phase0-findings.md) plus the live
measurements below (Mac mini, `sqlite3 -readonly`, 2026-11-28). Sanitised: counts and
markup names only. The evidence message from brief E is called "the evidence message"
here; the operator supplies its account, date and subject at proof time, they are not
written into this repo.

## 1. Goal

Give waldo.Jarvis a way to read only what the sender wrote in an Outlook message,
without the quoted chain and, where it can be recognised, without the signature. `body`
keeps its exact meaning and default. When the new part cannot be determined reliably the
tool says so and returns the full body text in its place: losing the actual answer is
worse than a long prompt.

## 2. Decision: strip locally from `body_html` at read time; no `uniqueBody`

### Live measurements (all-time unless stated)

| Metric | Count |
|---|---|
| Outlook rows | 33675 |
| with `body_html` | 33151 |
| text-only body (no html, body present) | 363 |
| `raw_json` containing `uniqueBody` | **0** |
| Reply/forward subjects (RE/FW/FWD/AW/TR/ANTW/WG) | 8986 |
| ... of which carry at least one HTML or text quote marker | 3963 |
| ... of which carry no marker | 5020: 4978 GitHub notifications + 24 Yammer notifications (no quoted chain in them), 18 others |

So of ~3984 human reply/forward mails, **~99.5% carry a recognisable quote marker**.

Quote markers seen in `body_html` (rows containing the marker):

| Marker | Rows | Client |
|---|---|---|
| `id="mail-editor-reference-message-container"` | 1747 | new Outlook / OWA / Outlook mobile |
| `div` with `border-top:solid #E1E1E1` (Word reply header block) | 2155 | classic Outlook desktop |
| `div` with `border-top:solid #B5C4DF` | 95 | older classic Outlook |
| `id="divRplyFwdMsg"` (404 of them `x_`-prefixed) | 1075 | OWA / Outlook for Mac |
| `<blockquote` (any) | 647 | mostly nested inside the above |
| `id="appendonsend"` | 227 | OWA |
| `class="gmail_quote"` | 22 | Gmail |
| `type="cite"` blockquote | 29 | Apple Mail |
| `OLK_SRC_BODY_SECTION` | 16 | Outlook for Mac |

Text header blocks in the plain `body` of replies: English `From:`+`Sent:`/`Date:` 3421,
Dutch `Van:`+`Verzonden:`/`Ontvangen op:`/`Datum:` 1039, German `Von:`+`Gesendet:` 13,
French `De :` 6, "On ... wrote:"/"Op ... schreef"/"a écrit" 77. These almost always
coincide with an HTML marker; they are the fallback for the 363 text-only rows.

Signature markers: `id="Signature"` (incl. `x_`) 1982 rows (1837 of them sent by the
owner), `id="ms-outlook-mobile-signature"` 2418, `class="gmail_signature"` 217. Third-party
signatures in classic Outlook are plain paragraphs with no marker: they are kept.

The evidence message (owner, Outlook mobile, sent items) has
`ms-outlook-mobile-signature` before `mail-editor-reference-message-container`, which
itself holds a nested `blockquote` with the second quoted mail. A throwaway prototype
(not committed) produced the three-word answer plus a two-word sign-off line that sits
above the signature div.

Prototype over two samples (cut at the earliest quote marker, then cut at a signature
marker, then `htmlToText`):

| Sample | Determined via HTML | via text | Undetermined | full body chars | new part chars | ratio |
|---|---|---|---|---|---|---|
| last 200 Outlook messages | 32 | 0 | 168 (165 non-replies: newsletters, notifications, originals) | 2 914 515 | 2 767 103 | 0.95 |
| last 500 human reply/forward mails | 461 | 1 | 38 (32 empty after cut, 6 no marker) | 2 580 133 | 284 262 | **0.11** |

Of the 32 "empty after cut": 29 had nothing typed above the signature div (the guard in
4.3 keeps the signature then), 3 were forwards with nothing typed above the quote
(full body returned).

### Why not Graph `uniqueBody`

- 0 of 33675 rows have it. Getting it for existing rows means one GET per message
  (or `$batch` of 20: ~1700 calls) against live mailboxes; moved/deleted mails are gone,
  and the 161 clobbered rows (findings, item D) have no id worth refetching until D repairs them.
- Adding it to the delta needs `$select`, and a `$select` on the delta **drops every
  field not listed**: the delta then has to enumerate the full payload that today arrives
  for free. That collides directly with D (partial-payload merge) and A/B (recipients, flags).
- `uniqueBody` still contains the signature, and Exchange computes it against items in
  the same mailbox; for a first message in a mailbox it returns the whole body.
- It is not verified that the `/messages/delta` endpoint honours `uniqueBody` in
  `$select` at all (it is not a default property). That would need a spike against a live tenant.
- Local stripping works on all 33k stored rows immediately, with no migration and no
  backfill, and improvements to the rules apply retroactively.

`uniqueBody` stays a possible follow-up (section 9) if local stripping proves
insufficient in the live proof.

### Why read time, not a stored column

- No schema migration; nothing to backfill; rule fixes apply to every row on deploy.
- Cost is bounded: the quote marker is located by a string scan on the raw HTML and only
  the prefix before it is parsed (`body_html` averages 23 KB, max 4.6 MB). Only computed
  when the caller asks (`include_new_part: true`).
- FTS keeps indexing the full `body`: a search for words in a quoted mail still finds
  the reply, which is the current behaviour.

**Migration needed: no.**

## 3. Response fields and parameters

All additions are optional and omitted when absent. No existing field changes name,
type, meaning or default. Top-level shapes stay `{count, messages}` (get_thread) and
`{count, hits, muted_count, ...}` (search, legacy and unified).

### New parameter

| Param | Tools | Type | Default | Meaning |
|---|---|---|---|---|
| `include_new_part` | `get_thread`, `search` | boolean | `false` | Project `newPart` + `newPartStatus` per Outlook message. Independent of `include_body`: `include_new_part: true` alone returns only the new part (the cheap path for Jarvis). Non-boolean -> `InvalidParamsError("include_new_part must be a boolean")`. |

In `search` it only applies to `kind: "message"` hits (like `include_body`); transcript
hits are untouched.

### New fields on a projected message (get_thread `messages[]`, search `hits[].message`)

| Field | JSON shape | Present when | Absence means |
|---|---|---|---|
| `newPart` | `string` | `include_new_part: true`, source is `outlook`, the message has a body, and the per-call body budget allowed it | Not requested, not an Outlook message, no body stored (e.g. the 161 clobbered rows), or budget exhausted (then `bodyBudgetExhausted: true` on the response, as today). Never means "empty reply". |
| `newPartStatus` | `"stripped" \| "no_quote_found" \| "undetermined"` | whenever `newPart` is present | same as `newPart` |
| `newPartTruncated` | `true` | `newPart` exceeded `MAX_BODY_CHARS` and was head-truncated with the existing sentinel | not truncated |
| `newPartSignatureStripped` | `true` | a known signature block (`Signature`, `ms-outlook-mobile-signature`, `gmail_signature`) was removed | no signature block was recognised; the new part **may still contain** a signature (classic-Outlook third-party signatures have no marker) |

`newPartStatus` values:

- `stripped`: a quote marker was found and non-empty text precedes it. `newPart` is that text.
- `no_quote_found`: no quote marker in HTML or text. `newPart` equals the full plain-text body.
  For an original (non-reply) mail that is the correct new part; for a reply in an
  unrecognised format it is the safe fallback.
- `undetermined`: a marker was found but nothing precedes it (e.g. a forward with nothing
  typed above it), or the HTML could not be processed. `newPart` equals the full plain-text body.

Rule: `newPart` is never empty and never shorter than the real answer by design; in
doubt it is the full body.

Budget: `newPart` draws from the same per-call `MAX_TOTAL_BODY_CHARS` budget as `body`
(body first, then newPart, per message), so asking for both cannot blow the context.

`get_recent_activity` and `list_threads` are **not** changed (see open question 2).
`snippet` keeps its current meaning (first 280 chars of `body`).

### Tool descriptions (wording to pin in tests)

- get_thread / search: "Pass `include_new_part: true` to get `newPart`: only what the
  sender wrote in this Outlook message, without the quoted earlier mails and without a
  recognised signature. `newPartStatus` says how it was obtained: `stripped`,
  `no_quote_found` (newPart is the full body) or `undetermined` (could not be determined,
  newPart is the full body). `newPart` is only computed for Outlook; its absence on a
  Teams/WhatsApp/other message means 'not computed', use `body`. `body` is unchanged."

## 4. Design

### 4.1 Pure function `extractNewPart` (new file `src/text/new-part.ts`)

```ts
export type NewPartStatus = "stripped" | "no_quote_found" | "undetermined";
export interface NewPartResult {
  readonly text: string;
  readonly status: NewPartStatus;
  readonly newPartSignatureStripped: boolean;
}
export function extractNewPart(input: { bodyHtml?: string; body?: string }): NewPartResult | undefined;
```

Returns `undefined` only when there is neither `bodyHtml` nor `body`.

### 4.2 HTML path (when `bodyHtml` present)

1. Find the earliest offset of any quote marker (regex table, case-insensitive,
   tolerant of `x_` prefixes and quote/no-quote attribute styles):
   `mail-editor-reference-message-container`, `divRplyFwdMsg`, `appendonsend`,
   `gmail_quote` (class), `blockquote type="cite"`, `OLK_SRC_BODY_SECTION`,
   `div` whose style has `border-top:solid #E1E1E1` / `#B5C4DF`, and an `<hr>` directly
   followed by a `From:/Van:/De :/Von:` header line. A bare `<blockquote>` without
   `type="cite"` is **not** a marker on its own (users quote inline; measured mostly nested anyway).
2. Prefix = HTML before that offset. `htmlToText(prefix)` (existing converter; unclosed
   tags are tolerated by `node-html-parser`).
3. Signature: within the prefix, find the earliest signature marker; if the text before
   it is non-empty, cut there and set `newPartSignatureStripped`; if it would be empty, keep
   the text with signature (4.3).
4. Empty text after step 2 -> `undetermined`, full body. No marker -> go to 4.4 text
   path on `body` (catches replies whose HTML carries only a text header block); still
   nothing -> `no_quote_found`, full body.

### 4.3 Guards (never lose the answer)

- Empty after quote cut -> full body, `undetermined`.
- Empty after signature cut -> keep pre-signature-cut text, `newPartSignatureStripped` absent.
- Full body = `body` if present, else `htmlToText(bodyHtml)`.

### 4.4 Text path (text-only rows, and fallback)

Cut `body` at the first line matching a header block (two consecutive lines
`From|Van|De|Von :` then `Sent|Date|Verzonden|Ontvangen op|Datum|Envoyé|Gesendet :`), or
an attribution line (`On ... wrote:`, `Op ... schreef ...:`, `Le ... a écrit :`), or a
line `-----Original Message-----` / `-----Oorspronkelijk bericht-----`. Only if it is
not at offset 0. Signature: a line that is exactly `-- ` (RFC 3676 delimiter) and only
if text remains above it.

### 4.5 Wiring

- `src/mcp/tools/body-projection.ts`: add `projectNewPart(m, budget)` that calls
  `extractNewPart` only for `m.source === "outlook"`, applies the same truncation /
  budget rules as `projectBody`, returns `{ newPart?, newPartStatus?, newPartTruncated?, newPartSignatureStripped?, consumed }`.
- `get-thread.ts`, `search.ts`: validate param, add to schema + description, spread
  fields after `body`/`bodyTruncated`, share the `remaining` budget, set
  `bodyBudgetExhausted` when a newPart was skipped for budget.
- Build order: E builds last (after A, C, D). C adds a shared plain-text helper in
  `body-projection.ts`; at rebase, `projectNewPart` is placed next to that helper and
  reuses it for the "full body" fallback instead of duplicating plain-text logic.

### 4.6 Teams (applies? partly, not in this item)

Teams replies quote with a `blockquote itemtype="http://schema.skype.com/Reply"` at the
**top** of the body (386 rows all-time) plus a `messageReference` attachment (401 rows).
No signatures. Item C renders `messageReference` as a `[quoted message]` marker in the new
plain-text body and does not expand quote previews, so after C the Teams `body` is
already close to "the new part". This item computes `newPart` for Outlook only and
documents absence on other sources as "not computed". Teams support (remove the skype
Reply blockquote, status `stripped`) is a small follow-up **after C lands**, because it
must reuse C's renderer rather than fork it (open question 3).

## 5. Files to touch

- `src/text/new-part.ts` (new) - `extractNewPart`, marker tables.
- `src/text/new-part.test.ts` (new) - synthetic fixtures.
- `src/mcp/tools/body-projection.ts` - `projectNewPart`.
- `src/mcp/tools/body-projection.test.ts` - budget/truncation for newPart.
- `src/mcp/tools/get-thread.ts`, `src/mcp/tools/get-thread.test.ts`
- `src/mcp/tools/search.ts`, `src/mcp/tools/search.test.ts`
- `src/mcp/mcp-server.test.ts` - only if it snapshots tool schemas/descriptions.
- Docs: `docs/changelog.md`, `docs/user-guide.md` (tool fields), via `/docs-update`.

No changes to sync, store, schema, Graph client or `html-to-text.ts`.

Seams: none new. Pure function + existing in-memory store fakes for tool tests.

## 6. RED test list

All fixtures synthetic: invented names like "Sender A", `a@example.test`, lorem-style
sentences, no real mail fragments, no real signatures or invoice data.

`src/text/new-part.test.ts`
1. `returns undefined when neither bodyHtml nor body is present`
2. `cuts at mail-editor-reference-message-container (new Outlook / mobile)`
3. `cuts at divRplyFwdMsg and at x_divRplyFwdMsg`
4. `cuts at appendonsend`
5. `cuts at gmail_quote div`
6. `cuts at blockquote type=cite (Apple Mail)`
7. `cuts at OLK_SRC_BODY_SECTION`
8. `cuts at classic Outlook border-top #E1E1E1 header div and at #B5C4DF`
9. `cuts at hr followed by an English From: header and by a Dutch Van: header`
10. `uses the earliest marker when several are present (nested chain)`
11. `does not treat a bare inline blockquote as a quote marker`
12. `strips Signature / x_Signature, ms-outlook-mobile-signature and gmail_signature and flags newPartSignatureStripped`
13. `keeps the signature when nothing precedes it (signature-only reply)`
14. `marker at the very top -> undetermined with the full body (forward with nothing typed)`
15. `no marker in a plain original mail -> no_quote_found with the full body`
16. `text path: cuts at English From/Sent and From/Date header blocks`
17. `text path: cuts at Dutch Van/Verzonden and Van/Ontvangen op header blocks`
18. `text path: cuts at French De :/Envoyé : and German Von:/Gesendet:`
19. `text path: cuts at On ... wrote: and Op ... schreef ...: attribution lines`
20. `text path: cuts at -----Original Message-----`
21. `text path: header block at offset 0 -> undetermined`
22. `text path: strips the "-- " signature delimiter only when text remains`
23. `html without any marker falls back to the text path on body`
23b. `outlook row with body only (no bodyHtml, tombstone shape) and a Dutch Van/Verzonden or English From/Sent header block -> stripped via the text path` (two cases, synthetic)
24. `full body is body when present, else htmlToText(bodyHtml)`
25. `evidence-shaped fixture: short reply + mobile signature + reference container with nested blockquote + table -> stripped, only the short reply (and its sign-off) remains` (synthetic replica of the structure, no real text)
26. `large html (>1 MB) with an early marker only parses the prefix` (assert on result and that it completes under a generous time bound)

`src/mcp/tools/body-projection.test.ts`
27. `projectNewPart is undefined-fielded for non-outlook sources`
28. `projectNewPart head-truncates above MAX_BODY_CHARS and sets newPartTruncated`
29. `projectNewPart skips when budget is insufficient and reports consumed 0`

`src/mcp/tools/get-thread.test.ts`
30. `include_new_part rejects non-boolean`
31. `include_new_part: true adds newPart + newPartStatus on outlook messages only`
32. `include_new_part without include_body returns newPart but no body`
33. `include_body + include_new_part share one budget; overflow sets bodyBudgetExhausted`
34. `newPartSignatureStripped and newPartTruncated are omitted when false`
35. **Pinned shape:** `default call (no new params) returns exactly {count, messages} and each message carries exactly the existing keys (id, source, account, threadId, threadName, senderName, senderEmail, sentAt, snippet, chatType, replyToId, mentions, fromMe as applicable) and no newPart* keys`
36. **Pinned shape:** `include_body: true still returns body/bodyTruncated with unchanged content (full text incl. quotes)`
37. `tool description mentions include_new_part, the three newPartStatus values and absence = not computed`

`src/mcp/tools/search.test.ts`
38. `include_new_part rejects non-boolean`
39. `legacy search (kinds default) with include_new_part adds fields under hits[].message only`
40. `unified search: transcript hits unchanged by include_new_part`
41. **Pinned shape:** `legacy default returns {count, hits, muted_count[, steering_hint]} with hits[] = {message, snippet, rank} and message keys unchanged`
42. **Pinned shape:** `unified default returns hits with {kind, message|segment, snippet, rank} unchanged`
43. `snippet is unchanged (still from full body / FTS) when include_new_part is true`

Coverage target: >=90% line + branch on `new-part.ts`, `body-projection.ts`, and the touched
tool files.

## 7. Risks

- **False cut inside the answer**: a user pastes an `<hr>` or a Word header block mid-reply.
  Mitigation: `<hr>` only counts when immediately followed by a header line; bare
  blockquotes never count; the `stripped` status is visible to the caller.
- **Third-party signatures stay in**: classic-Outlook signatures have no marker. Accepted
  ("give or take the signature"); `newPartSignatureStripped` absent tells the caller.
- **Sign-off line stays**: a "regards"-type line typed above the signature div is kept. Accepted.
- **Disclaimers / legal footers** inserted by mail gateways below the quote are cut with
  the quote (fine); those above the quote stay.
- **Marker drift**: Outlook changes ids over time. Mitigation: the live size-comparison
  query (section 10) can be rerun; status counts reveal drift (`no_quote_found` on RE: mails).
- **Performance** on multi-MB HTML: the marker scan is a regex over the raw string; parse
  only the prefix. Test 26.
- **Clobbered rows (D)**: 161 rows have no body; `newPart` is simply absent. Once D
  repairs them, they get `newPart` for free (read time).
- **Tombstones (D, retention option C)**: tombstone rows keep plain `body` but drop
  `body_html`. The HTML path cannot run on them; the text path (4.4) applies, which is
  less precise (no signature markers, only header blocks / attribution lines). Test 23b.
- **Merge conflicts with C**: C also edits `body-projection.ts`, `get-thread.ts`,
  `search.ts` (new fields + `plainText` snippets). Purely additive on both sides; land
  order fixed by the reconciliation: E builds last and rebases onto C's shared
  plain-text helper in `body-projection.ts` (4.5). E does not touch `html-to-text.ts`; if C changes
  `htmlToText` output for `<img>`/emoji, E's newPart inherits it (desired).

## 8. Dependencies and overlap

- **A** (recipients / owner identity): no overlap in code. Jarvis will likely combine
  `byOwner` (A's owner flag) + `newPart` to read the owner's own answer; nothing to coordinate.
- **B** (thread navigation / flags): if B adds a "what changed in this thread" view, it
  should reuse `extractNewPart`. No dependency.
- **C** (Teams content): file overlap in projections (above). Teams `newPart` deferred until
  C lands (4.6).
- **D** (partial delta payloads, retention): no code dependency, because E adds nothing to
  the sync. Under retention option C, tombstones have `body` without `body_html`, so E uses
  its text path for them (test 23b). If
  `uniqueBody` were ever added, it would have to go into D's merge rules and a `$select`
  listing the full payload; that is exactly why it is out of scope here.

## 9. Out of scope

- Graph `uniqueBody` (fetch, store, or refetch for existing rows).
- Storing `newPart` in a column or indexing it in FTS.
- Changing `snippet` or `get_recent_activity` / `list_threads` output.
- Teams / teams-channel / WhatsApp / Viva `newPart`.
- Stripping inline-quoted replies ("see my answers in red below"): those keep the full
  quoted chain because the answer is interleaved; they will mostly come out as `stripped`
  at the first marker only when the client inserted one, otherwise `no_quote_found`.
- Language detection or ML-based signature detection.

## 10. Live proof (after `/deploy-local`)

Run from a session with the waldo-wtf MCP connected, read-only:

1. **Evidence message.** The operator gives the account, date and subject from brief E.
   `search` with `query` = a subject word, `after`/`before` bracketing the date, then
   `get_thread` on its `threadId` with `include_new_part: true`. Expect, on the owner's
   message of that date: `newPartStatus: "stripped"`, `newPart` = the three-word answer
   from the brief, give or take a short sign-off line, no signature table, no quoted
   headers in either language, no invoice table; `newPartSignatureStripped: true`. Also confirm the
   same call with `include_body: true` still returns the full body unchanged.
2. **Size comparison, last 200 Outlook messages.** A one-off script (kept outside the
   repo, deleted after) reads the last 200 Outlook rows read-only from the lake, runs the
   deployed `extractNewPart` (imported from the built `dist/`), and prints only aggregates:
   count per `newPartStatus`, `newPartSignatureStripped` count, total chars of `body` vs `newPart`,
   ratio. Repeat on the last 500 human reply/forward mails (excluding notification
   senders). Expected from the prototype: ratio ~0.95 on the mixed 200 (mostly
   non-replies), ~0.1 on replies; `undetermined` <= ~1% of replies.
3. **Shape regression.** `get_thread` and `search` without the new parameter: compare key
   sets against a pre-deploy capture; they must be identical.
4. Record in the PR / PROGRESS note as counts and field names only; no content, names or
   addresses.

## 11. Open questions for the user

1. **Signature by default?** The proposal strips recognised signature blocks inside
   `newPart` (flagged by `newPartSignatureStripped`). Alternative: keep signatures and offer a
   second flag. Recommended: strip, because the marker-based cut never touches typed text.
2. **get_recent_activity too?** Jarvis' triage feed shows `snippet`, which for a reply is
   often the start of the answer and then quoted text. Add `include_new_part` there as well
   (adds a per-message HTML scan to a 50-200 item feed), or leave it to get_thread/search
   as planned? Recommended: leave it out of E; revisit after the live proof.
3. **Teams follow-up**: do Teams `newPart` (drop the skype Reply blockquote) as a small item
   after C lands, or not at all because C's `[quoted message]` body is good enough?
4. **Name check**: `include_new_part` / `newPart` / `newPartStatus` / `newPartSignatureStripped`
   acceptable to waldo.Jarvis, or does Jarvis prefer e.g. `body_part: "new"`? (A mode
   parameter that swaps `body`'s content was rejected because it would change `body`'s meaning.)

## 12. Build-time deviations (re-read against A-D on main b45eb51)

1. **Projection module layout.** A, C and D each put their tool fields in a
   `*-projection.ts` module with a `*_FIELDS_DESCRIPTION` constant spread into the tool
   descriptions. E follows that pattern but, as agreed in the reconciliation, keeps
   `projectNewPart` in `src/mcp/tools/body-projection.ts` next to `plainText` /
   `projectBody`, together with `ProjectedNewPart` and `NEW_PART_FIELDS_DESCRIPTION`.
   No separate `new-part-projection.ts`.
2. **Full-body fallback uses C's `plainText(m)`**, not `body ?? htmlToText(bodyHtml)`.
   `extractNewPart` stays pure and source-agnostic: it receives `{ bodyHtml, fullText }`
   where `fullText = plainText(m)`. Test 24 becomes "fallback text is the `fullText` input".
3. **Interfaces.** `ProjectedThreadMessage` and `ProjectedSearchMessage` already extend
   `ProjectedIdentity`, `ProjectedTeamsContent`, `ProjectedMailState`; they also extend
   `ProjectedNewPart`. The newPart group is spread after `body` / `bodyTruncated` in the
   per-message budget loop (it is opt-in per call, like body, so it cannot live in
   `projectCore`).
4. **Budget.** Unchanged from the plan: one `remaining` counter per call; body first, then
   newPart, per message. Exhaustion is reported through the existing `bodyBudgetExhausted`.
5. **Tool tests in one feature file.** A/C/D put tool-level tests in
   `identity-fields.test.ts`, `teams-content-tools.test.ts`, `mail-state-tools.test.ts`.
   E puts tests 30-43 in `src/mcp/tools/new-part-tools.test.ts` (pinned shapes via
   `Object.keys(...).sort()`, the D style) instead of extending `get-thread.test.ts` /
   `search.test.ts`. Same tests, different file.
6. **Pinned-shape key lists now include the A-D fields** that the default fixtures
   produce (identity, Teams content, mail state, `isAnchor`, `hasMoreBefore/After`), so
   tests 35/41/42 pin the post-D shape, and assert no `newPart*` key without the param.
7. **Tombstones at tool level.** Besides 23b (pure function), add
   **31b** `get_thread (include_removed default true) on an Outlook tombstone row (body,
   no bodyHtml, location "archive") with a header block returns newPartStatus "stripped"
   via the text path`. `search` returns tombstones only with `include_removed: true`;
   **39b** covers that combination.
8. **Files touched** drop `src/mcp/mcp-server.test.ts` unless a schema test breaks, and add
   `src/mcp/tools/new-part-tools.test.ts`. Still no sync, store, schema or migration change.
9. **Signature also stripped under `no_quote_found`** (follows from Q1: "strip recognised
   signatures inside newPart"). An original mail with a recognised signature block returns
   `newPartStatus: "no_quote_found"` with the signature removed and
   `newPartSignatureStripped: true`. The tool description says "newPart is the full body
   (minus a recognised signature)". `undetermined` still returns the full body untouched.
10. **Mutation work simplified the code**: `extractNewPart` now accepts `undefined` values
   in its input (no conditional spreads), and the signature lookup scans the whole HTML and
   relies on the "must shorten the result" rule, which already excludes signatures inside
   the quoted part.
