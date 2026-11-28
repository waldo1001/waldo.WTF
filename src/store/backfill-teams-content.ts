// Jarvis C one-shot: recompute messages.body for every Teams chat and
// channel row from its stored Graph payload (raw_json), so rows synced
// before the mapper fix get the same plain text with markers as new rows.
// Covers body NULL (since 2026-05) and body '' (system events and
// attachment-only messages that the April body-backfill flattened).
//
// Idempotent: a row is only written when the text differs. FTS stays in
// sync through the messages_au trigger (fires on UPDATE OF body), so no
// rebuild is needed; the run ends with an FTS 'optimize'.
import type { Database } from "better-sqlite3";
import { htmlToText } from "../text/html-to-text.js";
import { parseTeamsPayload, teamsBodyText } from "../text/teams-content.js";

export interface BackfillTeamsContentDeps {
  readonly db: Database;
  readonly chunkSize?: number;
  readonly dryRun?: boolean;
  readonly onProgress?: (scannedSoFar: number) => void;
}

export interface BackfillTeamsContentResult {
  // Teams / Teams channel rows looked at.
  readonly scanned: number;
  // Rows whose body changed (or would change, in a dry run).
  readonly updated: number;
  // Rows whose raw_json could not be parsed; text came from body_html.
  readonly fallbacks: number;
}

const DEFAULT_CHUNK_SIZE = 5_000;

interface Row {
  readonly rowid: number;
  readonly body: string | null;
  readonly body_html: string | null;
  readonly raw_json: string | null;
}

export function backfillTeamsContent(
  deps: BackfillTeamsContentDeps,
): BackfillTeamsContentResult {
  const { db, onProgress } = deps;
  const chunkSize = deps.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const dryRun = deps.dryRun === true;
  const select = db.prepare<[number, number], Row>(
    `SELECT rowid, body, body_html, raw_json FROM messages
     WHERE source IN ('teams', 'teams-channel') AND rowid > ?
     ORDER BY rowid LIMIT ?`,
  );
  const update = db.prepare<[string, number]>(
    `UPDATE messages SET body = ? WHERE rowid = ?`,
  );

  let scanned = 0;
  let updated = 0;
  let fallbacks = 0;
  let lastRowid = 0;
  for (;;) {
    const rows = select.all(lastRowid, chunkSize);
    if (rows.length === 0) break;
    const changes: [string, number][] = [];
    for (const r of rows) {
      const payload = parseTeamsPayload(r.raw_json ?? undefined);
      let text: string | undefined;
      if (payload !== undefined) {
        text = teamsBodyText(payload);
      } else if (r.body_html !== null) {
        fallbacks += 1;
        text = htmlToText(r.body_html);
      }
      if (text !== undefined && text !== r.body) changes.push([text, r.rowid]);
    }
    if (!dryRun) {
      db.transaction(() => {
        for (const [text, rowid] of changes) update.run(text, rowid);
      })();
    }
    updated += changes.length;
    scanned += rows.length;
    lastRowid = rows[rows.length - 1]!.rowid;
    if (onProgress) onProgress(scanned);
    if (rows.length < chunkSize) break;
  }

  if (!dryRun) db.exec(`INSERT INTO messages_fts(messages_fts) VALUES('optimize');`);
  return { scanned, updated, fallbacks };
}
