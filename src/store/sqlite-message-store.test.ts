import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { runMessageStoreContract } from "./message-store-contract.js";
import { runThreadNavigationContract } from "./thread-navigation-contract.js";
import { runMailStateContract } from "./mail-state-contract.js";
import { SqliteMessageStore } from "./sqlite-message-store.js";
import type { Message } from "./types.js";

runMessageStoreContract("SqliteMessageStore", () => {
  const db = new Database(":memory:");
  const store = new SqliteMessageStore(db);
  return {
    store,
    readSyncLog: () => {
      const rows = db
        .prepare(
          "SELECT ts, account, source, status, messages_added, error_message FROM sync_log ORDER BY ts ASC",
        )
        .all() as {
        ts: number;
        account: string;
        source: string;
        status: string;
        messages_added: number | null;
        error_message: string | null;
      }[];
      return rows.map((r) => ({
        ts: new Date(r.ts),
        account: r.account,
        source: r.source as "outlook" | "teams" | "whatsapp",
        status: r.status as "ok" | "error",
        ...(r.messages_added !== null && { messagesAdded: r.messages_added }),
        ...(r.error_message !== null && { errorMessage: r.error_message }),
      }));
    },
  };
});

runThreadNavigationContract("SqliteMessageStore", () => ({
  store: new SqliteMessageStore(new Database(":memory:")),
}));

runMailStateContract("SqliteMessageStore", () => ({
  store: new SqliteMessageStore(new Database(":memory:")),
}));

function baseMsg(id: string, overrides: Partial<Message> = {}): Message {
  return {
    id,
    source: "outlook",
    account: "a@example.test",
    nativeId: `native-${id}`,
    sentAt: new Date("2026-04-13T10:00:00.123Z"),
    importedAt: new Date("2026-04-13T10:05:00.456Z"),
    ...overrides,
  };
}

describe("SqliteMessageStore — sqlite-specific behavior", () => {
  it("writes are visible to a second store built over the same handle", async () => {
    const db = new Database(":memory:");
    const a = new SqliteMessageStore(db);
    await a.upsertMessages([baseMsg("1"), baseMsg("2")]);
    await a.setSyncState({
      account: "a@example.test",
      source: "outlook",
      deltaToken: "tok",
      lastSyncAt: new Date("2026-04-13T09:00:00Z"),
    });

    const b = new SqliteMessageStore(db);
    const reAdd = await b.upsertMessages([baseMsg("1"), baseMsg("3")]);
    expect(reAdd).toEqual({ added: 1, updated: 1 });
    const sync = await b.getSyncState("a@example.test", "outlook");
    expect(sync).toEqual({
      account: "a@example.test",
      source: "outlook",
      deltaToken: "tok",
      lastSyncAt: new Date("2026-04-13T09:00:00Z"),
    });
  });

  it("upsertMessages rolls back the whole batch on mid-batch failure", async () => {
    const db = new Database(":memory:");
    const store = new SqliteMessageStore(db);
    const bad = { ...baseMsg("2"), account: null as unknown as string };
    await expect(
      store.upsertMessages([baseMsg("1"), bad, baseMsg("3")]),
    ).rejects.toThrow();

    const reAdd = await store.upsertMessages([
      baseMsg("1"),
      baseMsg("2"),
      baseMsg("3"),
    ]);
    expect(reAdd).toEqual({ added: 3, updated: 0 });
  });

  it("nullable fields round-trip as undefined", async () => {
    const db = new Database(":memory:");
    const store = new SqliteMessageStore(db);
    const bare = baseMsg("bare");
    await store.upsertMessages([bare]);

    const row = db
      .prepare("SELECT * FROM messages WHERE id = ?")
      .get("bare") as Record<string, unknown>;
    expect(row.thread_id).toBeNull();
    expect(row.thread_name).toBeNull();
    expect(row.sender_name).toBeNull();
    expect(row.sender_email).toBeNull();
    expect(row.is_read).toBeNull();
    expect(row.body).toBeNull();
    expect(row.body_html).toBeNull();
    expect(row.raw_json).toBeNull();

    const reUpsert = await store.upsertMessages([bare]);
    expect(reUpsert).toEqual({ added: 0, updated: 1 });
  });

  it("Date columns round-trip with millisecond precision", async () => {
    const db = new Database(":memory:");
    const store = new SqliteMessageStore(db);
    const sentAt = new Date("2026-04-13T10:00:00.123Z");
    const importedAt = new Date("2026-04-13T10:05:00.456Z");
    await store.upsertMessages([baseMsg("1", { sentAt, importedAt })]);

    const row = db
      .prepare("SELECT sent_at, imported_at FROM messages WHERE id = ?")
      .get("1") as { sent_at: number; imported_at: number };
    expect(row.sent_at).toBe(sentAt.getTime());
    expect(row.imported_at).toBe(importedAt.getTime());

    const lastSyncAt = new Date("2026-04-13T09:00:00.789Z");
    await store.setSyncState({
      account: "a@example.test",
      source: "outlook",
      deltaToken: "t",
      lastSyncAt,
    });
    const entry = await store.getSyncState("a@example.test", "outlook");
    expect(entry?.lastSyncAt?.getTime()).toBe(lastSyncAt.getTime());
  });

  it("getSyncState distinguishes missing row from row with undefined deltaToken", async () => {
    const db = new Database(":memory:");
    const store = new SqliteMessageStore(db);
    expect(await store.getSyncState("a@example.test", "outlook")).toBeNull();

    await store.setSyncState({
      account: "a@example.test",
      source: "outlook",
    });
    const entry = await store.getSyncState("a@example.test", "outlook");
    expect(entry).not.toBeNull();
    expect(entry?.deltaToken).toBeUndefined();
    expect(entry?.lastSyncAt).toBeUndefined();
  });

  it("sync_log rows persist across re-construction over the same handle", async () => {
    const db = new Database(":memory:");
    const a = new SqliteMessageStore(db);
    await a.appendSyncLog({
      ts: new Date("2026-04-13T10:00:00Z"),
      account: "a@example.test",
      source: "outlook",
      status: "ok",
      messagesAdded: 7,
    });

    new SqliteMessageStore(db); // second construction must not wipe data
    const count = (
      db.prepare("SELECT COUNT(*) AS n FROM sync_log").get() as { n: number }
    ).n;
    expect(count).toBe(1);
  });

  it("ranks messages with more term occurrences higher (lower bm25)", async () => {
    const db = new Database(":memory:");
    const store = new SqliteMessageStore(db);
    await store.upsertMessages([
      baseMsg("once", { body: "kangaroo grass field" }),
      baseMsg("thrice", { body: "kangaroo kangaroo kangaroo grass field" }),
    ]);
    const { hits } = await store.searchMessages("kangaroo", 10);
    expect(hits.map((h) => h.message.id)).toEqual(["thrice", "once"]);
    expect(hits[0]?.rank).toBeLessThan(hits[1]?.rank ?? 0);
  });

  it("returns a snippet wrapping the matched term", async () => {
    const db = new Database(":memory:");
    const store = new SqliteMessageStore(db);
    await store.upsertMessages([
      baseMsg("1", { body: "the quick brown kangaroo jumps" }),
    ]);
    const { hits } = await store.searchMessages("kangaroo", 10);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.snippet).toMatch(/\[kangaroo\]/i);
  });

  it("sanitises FTS5 metacharacters in user input", async () => {
    const db = new Database(":memory:");
    const store = new SqliteMessageStore(db);
    await store.upsertMessages([
      baseMsg("1", { body: "alpha bravo charlie" }),
      baseMsg("2", { body: "completely unrelated content" }),
    ]);
    await expect(
      store.searchMessages('foo" OR 1=1', 10).then((r) => r.hits),
    ).resolves.toEqual([]);
    await expect(
      store.searchMessages("alp*", 10).then((r) => r.hits),
    ).resolves.toEqual([]);
    await expect(
      store.searchMessages("alpha", 10).then((r) => r.hits),
    ).resolves.toHaveLength(1);
  });

  it("searchMessages round-trips all optional fields on a hit", async () => {
    const db = new Database(":memory:");
    const store = new SqliteMessageStore(db);
    const full: Message = {
      id: "full",
      source: "outlook",
      account: "a@example.test",
      nativeId: "n-full",
      threadId: "thr-1",
      threadName: "Project Falcon",
      senderName: "Eric",
      senderEmail: "eric@example.test",
      sentAt: new Date("2026-04-13T10:00:00Z"),
      importedAt: new Date("2026-04-13T10:05:00Z"),
      isRead: true,
      body: "kangaroo body",
      bodyHtml: "<p>kangaroo</p>",
      rawJson: '{"x":1}',
    };
    await store.upsertMessages([full]);
    const { hits } = await store.searchMessages("kangaroo", 10);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.message).toEqual(full);
  });

  it("searchMessages survives store reconstruction", async () => {
    const db = new Database(":memory:");
    const a = new SqliteMessageStore(db);
    await a.upsertMessages([baseMsg("1", { body: "kangaroo" })]);
    const b = new SqliteMessageStore(db);
    const { hits } = await b.searchMessages("kangaroo", 10);
    expect(hits.map((h) => h.message.id)).toEqual(["1"]);
  });

  it("chat cursors persist across store reconstruction", async () => {
    const db = new Database(":memory:");
    const a = new SqliteMessageStore(db);
    await a.setChatCursor({
      account: "a@example.test",
      chatId: "chat-1",
      cursor: "2026-04-13T10:00:00.000Z",
    });
    const b = new SqliteMessageStore(db);
    expect(await b.getChatCursor("a@example.test", "chat-1")).toBe(
      "2026-04-13T10:00:00.000Z",
    );
    const rows = await b.listChatCursors("a@example.test");
    expect(rows).toEqual([
      {
        account: "a@example.test",
        chatId: "chat-1",
        cursor: "2026-04-13T10:00:00.000Z",
      },
    ]);
  });

  it("isRead boolean round-trips through INTEGER column", async () => {
    const db = new Database(":memory:");
    const store = new SqliteMessageStore(db);
    await store.upsertMessages([
      baseMsg("read", { isRead: true }),
      baseMsg("unread", { isRead: false }),
    ]);
    const rows = db
      .prepare("SELECT id, is_read FROM messages ORDER BY id")
      .all() as { id: string; is_read: number | null }[];
    expect(rows).toEqual([
      { id: "read", is_read: 1 },
      { id: "unread", is_read: 0 },
    ]);
  });
});

// Jarvis B rule 1: the subject_key column added for find_related is an
// internal index column. It must never leak into the Message objects the
// read paths return, and list_threads summaries keep their exact shape.
describe("SqliteMessageStore pinned read shapes (jarvis B)", () => {
  const seed = (): Message =>
    baseMsg("outlook:a@example.test:pin-1", {
      threadId: "conv-pin",
      threadName: "RE: Quarterly planning review",
      senderName: "Sender One",
      senderEmail: "one@example.test",
      body: "planning body text",
      rawJson: JSON.stringify({ conversationIndex: "AQ==" }),
    });

  const expectedMessage = {
    id: "outlook:a@example.test:pin-1",
    source: "outlook",
    account: "a@example.test",
    nativeId: "native-outlook:a@example.test:pin-1",
    threadId: "conv-pin",
    threadName: "RE: Quarterly planning review",
    senderName: "Sender One",
    senderEmail: "one@example.test",
    sentAt: new Date("2026-04-13T10:00:00.123Z"),
    importedAt: new Date("2026-04-13T10:05:00.456Z"),
    body: "planning body text",
    rawJson: JSON.stringify({ conversationIndex: "AQ==" }),
  };

  it("getThread returns the exact pre-existing Message shape", async () => {
    const store = new SqliteMessageStore(new Database(":memory:"));
    await store.upsertMessages([seed()]);
    expect(await store.getThread({ threadId: "conv-pin" })).toEqual([
      expectedMessage,
    ]);
  });

  it("searchMessages and getRecentMessages return the exact pre-existing Message shape", async () => {
    const store = new SqliteMessageStore(new Database(":memory:"));
    await store.upsertMessages([seed()]);
    const { hits } = await store.searchMessages("planning", 10);
    expect(hits.map((h) => h.message)).toEqual([expectedMessage]);
    const { messages } = await store.getRecentMessages({
      since: new Date("2026-04-01T00:00:00Z"),
      limit: 10,
    });
    expect(messages).toEqual([expectedMessage]);
  });

  it("listThreadSummaries keeps its exact shape", async () => {
    const store = new SqliteMessageStore(new Database(":memory:"));
    await store.upsertMessages([seed()]);
    expect(await store.listThreadSummaries({ source: "outlook" })).toEqual([
      {
        source: "outlook",
        threadId: "conv-pin",
        threadName: "RE: Quarterly planning review",
        messageCount: 1,
        newestSentAt: new Date("2026-04-13T10:00:00.123Z"),
        oldestSentAt: new Date("2026-04-13T10:00:00.123Z"),
      },
    ]);
  });
});

describe("SqliteMessageStore subject_key on upsert (jarvis B)", () => {
  const keys = (db: Database.Database) =>
    db
      .prepare("SELECT id, subject_key FROM messages ORDER BY id")
      .all() as { id: string; subject_key: string | null }[];

  it("writes subject_key for outlook rows and NULL for other sources", async () => {
    const db = new Database(":memory:");
    const store = new SqliteMessageStore(db);
    await store.upsertMessages([
      baseMsg("o1", { threadName: "RE: Quarterly planning review" }),
      baseMsg("t1", { source: "teams", threadName: "Quarterly planning review" }),
    ]);
    expect(keys(db)).toEqual([
      { id: "o1", subject_key: "quarterly planning review" },
      { id: "t1", subject_key: null },
    ]);
  });

  it("writes NULL for a stub row without threadName and recomputes on update", async () => {
    const db = new Database(":memory:");
    const store = new SqliteMessageStore(db);
    await store.upsertMessages([baseMsg("o1")]);
    expect(keys(db)).toEqual([{ id: "o1", subject_key: null }]);
    await store.upsertMessages([
      baseMsg("o1", { threadName: "FW: Quarterly planning review" }),
    ]);
    expect(keys(db)).toEqual([
      { id: "o1", subject_key: "quarterly planning review" },
    ]);
  });
});

describe("SqliteMessageStore thread window query plans (jarvis B)", () => {
  const plan = (db: Database.Database, sql: string, ...p: unknown[]) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...p) as { detail: string }[])
      .map((r) => r.detail)
      .join(" ");

  it.each([
    "SELECT * FROM messages WHERE thread_id = ? AND (sent_at, id) < (?, ?) ORDER BY sent_at DESC, id DESC LIMIT 5",
    "SELECT * FROM messages WHERE thread_id = ? AND sent_at >= ? ORDER BY sent_at ASC, id ASC LIMIT 5",
    "SELECT EXISTS(SELECT 1 FROM messages WHERE thread_id = ? AND (sent_at, id) > (?, ?)) AS e",
  ])("uses idx_messages_thread_sent: %s", (sql) => {
    const db = new Database(":memory:");
    new SqliteMessageStore(db);
    const n = (sql.match(/\?/g) ?? []).length;
    const params = ["t", 1, "x"].slice(0, n);
    expect(plan(db, sql, ...params)).toMatch(/idx_messages_thread_sent/);
  });

  it("findRelatedThreads candidate lookup uses idx_messages_account_subject_key", () => {
    const db = new Database(":memory:");
    new SqliteMessageStore(db);
    expect(
      plan(
        db,
        "SELECT DISTINCT thread_id FROM messages WHERE account = ? AND subject_key = ? AND sent_at >= ? AND sent_at <= ? AND thread_id IS NOT NULL",
        "a",
        "k",
        1,
        2,
      ),
    ).toMatch(/idx_messages_account_subject_key/);
  });
});

describe("SqliteMessageStore mail state does not touch FTS (Jarvis D)", () => {
  const seedMail = (): Message =>
    baseMsg("outlook:a@example.test:fts-1", {
      threadId: "conv-fts",
      threadName: "Budget",
      body: "quarterly budget",
      bodyHtml: "<p>quarterly budget</p>",
      rawJson: JSON.stringify({ receivedDateTime: "2026-04-13T10:00:00Z", body: { content: "x" } }),
      location: "inbox",
    });

  const setup = async () => {
    const db = new Database(":memory:");
    const store = new SqliteMessageStore(db);
    await store.upsertMessages([seedMail()]);
    const totalChanges = () =>
      (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const hits = () =>
      (db.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'quarterly'").get() as { n: number }).n;
    return { store, totalChanges, hits };
  };

  it("a state-only patch writes one row and does not reindex FTS", async () => {
    const { store, totalChanges, hits } = await setup();
    const before = totalChanges();
    await store.patchMessageState("outlook:a@example.test:fts-1", {
      isRead: true,
      rawJsonPatch: JSON.stringify({ isRead: true }),
      importedAt: new Date("2026-04-14T00:00:00Z"),
    });
    expect(totalChanges() - before).toBe(1);
    expect(hits()).toBe(1);
  });

  it("tombstoning writes one row, does not reindex FTS and the plain body stays searchable", async () => {
    const { store, totalChanges, hits } = await setup();
    const before = totalChanges();
    await store.tombstoneMessage({
      id: "outlook:a@example.test:fts-1",
      location: "archive",
      at: new Date("2026-04-14T00:00:00Z"),
    });
    expect(totalChanges() - before).toBe(1);
    expect(hits()).toBe(1);
    const r = await store.searchMessages("quarterly", 5, { includeRemoved: true });
    expect(r.hits).toHaveLength(1);
  });

  it("never reads internet_message_id back into a Message (write-only lookup key)", async () => {
    const db = new Database(":memory:");
    const store = new SqliteMessageStore(db);
    await store.upsertMessages([{ ...seedMail(), internetMessageId: "<x@example.test>" }]);
    const m = await store.getMessage("outlook:a@example.test:fts-1");
    expect(m?.internetMessageId).toBeUndefined();
    expect(
      (await store.getInternetMessageIds(["outlook:a@example.test:fts-1"])).get(
        "outlook:a@example.test:fts-1",
      ),
    ).toBe("<x@example.test>");
  });
});
