import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SqliteMessageStore } from "./sqlite-message-store.js";
import type { Message } from "./types.js";
import { backfillTeamsContent } from "./backfill-teams-content.js";

// Synthetic rows only. Rows are written through the store (schema 23,
// including A's narrowed messages_au trigger) and then "aged" with a raw
// UPDATE to the state the live lake is in: body NULL or ''.
const at = new Date("2026-04-13T10:00:00Z");
const row = (id: string, over: Partial<Message>): Message => ({
  id,
  source: "teams",
  account: "a@example.test",
  nativeId: id,
  threadId: "chat-1",
  sentAt: at,
  importedAt: at,
  ...over,
});

const html = '<p>zebrafish notes</p><p><img src="https://example.test/hosted/1"></p>';

async function setup() {
  const db = new Database(":memory:");
  const store = new SqliteMessageStore(db);
  await store.upsertMessages([
    row("t-null", {
      bodyHtml: html,
      rawJson: JSON.stringify({ body: { contentType: "html", content: html } }),
    }),
    row("t-empty", {
      bodyHtml: "<systemEventMessage/>",
      senderType: "system",
      rawJson: JSON.stringify({
        eventDetail: { "@odata.type": "#microsoft.graph.callEndedEventMessageDetail" },
        body: { contentType: "html", content: "<systemEventMessage/>" },
      }),
    }),
    row("c-null", {
      source: "teams-channel",
      bodyHtml: "<p>channel walrus</p>",
      rawJson: JSON.stringify({ body: { contentType: "html", content: "<p>channel walrus</p>" } }),
    }),
    row("t-text", {
      body: "already plain",
      rawJson: JSON.stringify({ body: { contentType: "text", content: "already plain" } }),
    }),
    row("t-bad", { bodyHtml: "<p>broken payload otter</p>", rawJson: "{oops" }),
    row("t-nothing", { rawJson: JSON.stringify({ deletedDateTime: "2026-04-13T10:00:00Z" }) }),
    row("mail", { source: "outlook", bodyHtml: "<p>mail heron</p>", rawJson: "{}" }),
    row("wa", { source: "whatsapp", body: "chat text" }),
  ]);
  db.exec(`UPDATE messages SET body = NULL WHERE id IN ('t-null', 'c-null', 't-bad', 'mail')`);
  db.exec(`UPDATE messages SET body = '' WHERE id = 't-empty'`);
  const body = (id: string) =>
    (db.prepare("SELECT body FROM messages WHERE id = ?").get(id) as { body: string | null }).body;
  return { db, store, body };
}

describe("backfillTeamsContent", () => {
  it("fills NULL and empty-string bodies of teams and teams-channel rows from raw_json", async () => {
    const { db, body } = await setup();
    const r = backfillTeamsContent({ db });
    expect(body("t-null")).toBe("zebrafish notes\n\n[image]");
    expect(body("t-empty")).toBe("[system event: callEnded]");
    expect(body("c-null")).toBe("channel walrus");
    expect(body("t-text")).toBe("already plain");
    expect(r).toEqual({ scanned: 6, updated: 4, fallbacks: 1 });
  });

  it("does not touch outlook or whatsapp rows", async () => {
    const { db, body } = await setup();
    backfillTeamsContent({ db });
    expect(body("mail")).toBeNull();
    expect(body("wa")).toBe("chat text");
  });

  it("leaves a Teams row without any content alone", async () => {
    const { db, body } = await setup();
    backfillTeamsContent({ db });
    expect(body("t-nothing")).toBeNull();
  });

  it("falls back to htmlToText when raw_json is unparseable and reports the count", async () => {
    const { db, body } = await setup();
    const r = backfillTeamsContent({ db });
    expect(body("t-bad")).toBe("broken payload otter");
    expect(r.fallbacks).toBe(1);
  });

  it("second run updates 0 rows (idempotent)", async () => {
    const { db } = await setup();
    backfillTeamsContent({ db });
    expect(backfillTeamsContent({ db })).toEqual({ scanned: 6, updated: 0, fallbacks: 1 });
  });

  it("updated rows are found by FTS search afterwards (narrowed messages_au trigger)", async () => {
    const { db, store } = await setup();
    expect((await store.searchMessages("zebrafish", 10)).hits).toEqual([]);
    backfillTeamsContent({ db });
    const hits = (await store.searchMessages("zebrafish", 10)).hits;
    expect(hits.map((h) => h.message.id)).toEqual(["t-null"]);
    expect(hits[0]?.snippet).toContain("zebrafish");
    expect((await store.searchMessages("walrus", 10)).hits.map((h) => h.message.id)).toEqual(["c-null"]);
  });

  it("processes in chunks and reports progress", async () => {
    const { db, body } = await setup();
    const progress: number[] = [];
    const r = backfillTeamsContent({ db, chunkSize: 2, onProgress: (n) => progress.push(n) });
    expect(progress).toEqual([2, 4, 6]);
    expect(r.updated).toBe(4);
    expect(body("c-null")).toBe("channel walrus");
  });

  it("dry-run counts what would change without writing", async () => {
    const { db, body } = await setup();
    const r = backfillTeamsContent({ db, dryRun: true });
    expect(r).toEqual({ scanned: 6, updated: 4, fallbacks: 1 });
    expect(body("t-null")).toBeNull();
    expect(body("t-empty")).toBe("");
  });

  it("skips a row with an unparseable payload and no body_html", async () => {
    const { db, store, body } = await setup();
    await store.upsertMessages([row("t-void", { rawJson: "{oops" })]);
    const r = backfillTeamsContent({ db });
    expect(body("t-void")).toBeNull();
    expect(r).toEqual({ scanned: 7, updated: 4, fallbacks: 1 });
  });

  it("dry-run writes nothing at all (works on a read-only connection)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wtf-c-backfill-"));
    const file = `${dir}/lake.db`;
    const rw = new Database(file);
    const store = new SqliteMessageStore(rw);
    await store.upsertMessages([
      row("t1", { bodyHtml: "<p>a</p>", rawJson: JSON.stringify({ body: { contentType: "html", content: "<p>a</p>" } }) }),
    ]);
    rw.exec("UPDATE messages SET body = NULL");
    rw.close();
    const ro = new Database(file, { readonly: true });
    expect(backfillTeamsContent({ db: ro, dryRun: true })).toEqual({ scanned: 1, updated: 1, fallbacks: 0 });
    ro.close();
    await rm(dir, { recursive: true, force: true });
  });
});

