import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../testing/fake-clock.js";
import { SqliteMessageStore } from "../../store/sqlite-message-store.js";
import { InMemoryMessageStore } from "../../testing/in-memory-message-store.js";
import type { Message } from "../../store/types.js";
import {
  MAX_BODY_CHARS,
  TRUNCATION_SENTINEL,
} from "./body-projection.js";
import { InvalidParamsError } from "./get-recent-activity.js";
import {
  GET_THREAD_TOOL,
  handleGetThread,
  type GetThreadParams,
} from "./get-thread.js";

const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));

const mk = (overrides: Partial<Message> & Pick<Message, "id">): Message => ({
  source: "teams",
  account: "a@example.test",
  nativeId: `native-${overrides.id}`,
  sentAt: new Date("2026-04-13T10:00:00Z"),
  importedAt: new Date("2026-04-13T10:05:00Z"),
  ...overrides,
});

describe("GET_THREAD_TOOL descriptor", () => {
  it("is named get_thread and requires thread_id", () => {
    expect(GET_THREAD_TOOL.name).toBe("get_thread");
    expect(GET_THREAD_TOOL.inputSchema.required).toEqual(["thread_id"]);
    expect(GET_THREAD_TOOL.inputSchema.properties.thread_id.type).toBe(
      "string",
    );
  });
});

describe("handleGetThread", () => {
  it("rejects missing thread_id with InvalidParamsError", async () => {
    const store = new InMemoryMessageStore();
    await expect(
      handleGetThread(store, clock, {} as unknown as GetThreadParams),
    ).rejects.toBeInstanceOf(InvalidParamsError);
  });

  it("rejects empty thread_id with InvalidParamsError", async () => {
    const store = new InMemoryMessageStore();
    await expect(
      handleGetThread(store, clock, { thread_id: "" }),
    ).rejects.toBeInstanceOf(InvalidParamsError);
  });

  it("rejects non-numeric limit with InvalidParamsError", async () => {
    const store = new InMemoryMessageStore();
    await expect(
      handleGetThread(store, clock, {
        thread_id: "chat-1",
        limit: "ten" as unknown as number,
      }),
    ).rejects.toBeInstanceOf(InvalidParamsError);
  });

  it("rejects limit > 500 with InvalidParamsError", async () => {
    const store = new InMemoryMessageStore();
    await expect(
      handleGetThread(store, clock, { thread_id: "chat-1", limit: 501 }),
    ).rejects.toBeInstanceOf(InvalidParamsError);
  });

  it("validates from_start as a boolean only", async () => {
    const store = new InMemoryMessageStore();
    await expect(
      handleGetThread(store, clock, {
        thread_id: "chat-1",
        from_start: "true" as unknown as boolean,
      }),
    ).rejects.toBeInstanceOf(InvalidParamsError);
    await expect(
      handleGetThread(store, clock, {
        thread_id: "chat-1",
        from_start: 1 as unknown as boolean,
      }),
    ).rejects.toBeInstanceOf(InvalidParamsError);
  });

  it("plumbs the latest-N window to the store when from_start is omitted", async () => {
    const store = new InMemoryMessageStore();
    await handleGetThread(store, clock, { thread_id: "chat-1" });
    const call = store.calls.find((c) => c.method === "getThreadWindow");
    expect(call?.method).toBe("getThreadWindow");
    if (call?.method === "getThreadWindow") {
      expect(call.opts.anchor).toEqual({ kind: "latest" });
    }
  });

  it("plumbs the first-N window to the store when from_start: true is passed", async () => {
    const store = new InMemoryMessageStore();
    await handleGetThread(store, clock, {
      thread_id: "chat-1",
      from_start: true,
    });
    const call = store.calls.find((c) => c.method === "getThreadWindow");
    expect(call?.method).toBe("getThreadWindow");
    if (call?.method === "getThreadWindow") {
      expect(call.opts.anchor).toEqual({ kind: "first" });
    }
  });

  it("returns empty for an unknown thread id", async () => {
    const store = new InMemoryMessageStore();
    const result = await handleGetThread(store, clock, {
      thread_id: "nope",
    });
    expect(result).toEqual({ count: 0, messages: [] });
  });

  it("projects the same shape as get_recent_activity with no body/rawJson leak", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        messages: [
          mk({
            id: "teams:a@example.test:1",
            threadId: "chat-1",
            senderName: "Alice",
            senderEmail: "alice@example.test",
            chatType: "group",
            replyToId: "root",
            mentions: ["bob@example.test"],
            body: "hello world",
            rawJson: JSON.stringify({ secret: true }),
          }),
        ],
      },
    });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-1",
    });
    expect(result.count).toBe(1);
    const m = result.messages[0]!;
    expect(m.id).toBe("teams:a@example.test:1");
    expect(m.source).toBe("teams");
    expect(m.senderName).toBe("Alice");
    expect(m.chatType).toBe("group");
    expect(m.replyToId).toBe("root");
    expect(m.mentions).toEqual(["bob@example.test"]);
    expect(m.snippet).toBe("hello world");
    expect((m as unknown as { body?: unknown }).body).toBeUndefined();
    expect((m as unknown as { rawJson?: unknown }).rawJson).toBeUndefined();
  });

  it("falls back to the plain text of bodyHtml for the snippet when body is missing (Jarvis C)", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        messages: [
          mk({
            id: "teams:a@example.test:1",
            threadId: "chat-1",
            bodyHtml: "<p>hi html</p>",
          }),
        ],
      },
    });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-1",
    });
    expect(result.messages[0]?.snippet).toBe("hi html");
  });

  it("omits snippet when neither body nor bodyHtml is set", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        messages: [
          mk({ id: "teams:a@example.test:1", threadId: "chat-1" }),
        ],
      },
    });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-1",
    });
    expect(result.messages[0]?.snippet).toBeUndefined();
  });

  it("truncates a long body to SNIPPET_MAX (280 chars) and surfaces threadName", async () => {
    const long = "x".repeat(400);
    const store = new InMemoryMessageStore({
      seed: {
        messages: [
          mk({
            id: "teams:a@example.test:1",
            threadId: "chat-1",
            threadName: "Weekly sync",
            body: long,
          }),
        ],
      },
    });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-1",
    });
    expect(result.messages[0]?.snippet?.length).toBe(280);
    expect(result.messages[0]?.threadName).toBe("Weekly sync");
  });

  it("projects threadId on every returned message", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        messages: [
          mk({
            id: "teams:a@example.test:1",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T10:00:00Z"),
          }),
          mk({
            id: "teams:a@example.test:2",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T11:00:00Z"),
          }),
        ],
      },
    });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-1",
    });
    expect(result.count).toBe(2);
    expect(result.messages.every((m) => m.threadId === "chat-1")).toBe(true);
  });

  it("default returns the LATEST messages within the limit, ordered chronologically", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        messages: [
          mk({
            id: "teams:a@example.test:3",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T12:00:00Z"),
            body: "third",
          }),
          mk({
            id: "teams:a@example.test:1",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T10:00:00Z"),
            body: "first",
          }),
          mk({
            id: "teams:a@example.test:2",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T11:00:00Z"),
            body: "second",
          }),
        ],
      },
    });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-1",
      limit: 2,
    });
    expect(result.messages.map((m) => m.snippet)).toEqual(["second", "third"]);
  });

  it("from_start: true returns the FIRST messages within the limit (regression)", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        messages: [
          mk({
            id: "teams:a@example.test:3",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T12:00:00Z"),
            body: "third",
          }),
          mk({
            id: "teams:a@example.test:1",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T10:00:00Z"),
            body: "first",
          }),
          mk({
            id: "teams:a@example.test:2",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T11:00:00Z"),
            body: "second",
          }),
        ],
      },
    });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-1",
      limit: 2,
      from_start: true,
    });
    expect(result.messages.map((m) => m.snippet)).toEqual(["first", "second"]);
  });

  it("description recommends get_thread over search for known persons", () => {
    expect(GET_THREAD_TOOL.description).toContain(
      "Prefer this over search",
    );
  });

  it("truncates a single oversized body without affecting other messages", async () => {
    const big = "x".repeat(MAX_BODY_CHARS + 200);
    const store = new InMemoryMessageStore({
      seed: {
        messages: [
          mk({
            id: "teams:a@example.test:1",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T10:00:00Z"),
            body: "short a",
          }),
          mk({
            id: "teams:a@example.test:2",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T10:05:00Z"),
            body: big,
          }),
          mk({
            id: "teams:a@example.test:3",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T10:10:00Z"),
            body: "short c",
          }),
        ],
      },
    });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-1",
      include_body: true,
    });
    expect(result.messages[0]?.bodyTruncated).toBeUndefined();
    expect(result.messages[0]?.body).toBe("short a");
    expect(result.messages[1]?.bodyTruncated).toBe(true);
    expect(result.messages[1]?.body?.endsWith(TRUNCATION_SENTINEL)).toBe(true);
    expect(result.messages[2]?.bodyTruncated).toBeUndefined();
    expect(result.messages[2]?.body).toBe("short c");
    expect(result.bodyBudgetExhausted).toBeUndefined();
  });

  it("projects body on every message when include_body is true and bodies fit", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        messages: [
          mk({
            id: "teams:a@example.test:1",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T10:00:00Z"),
            body: "first message body",
          }),
          mk({
            id: "teams:a@example.test:2",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T10:05:00Z"),
            body: "second message body",
          }),
          mk({
            id: "teams:a@example.test:3",
            threadId: "chat-1",
            sentAt: new Date("2026-04-13T10:10:00Z"),
            body: "third message body",
          }),
        ],
      },
    });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-1",
      include_body: true,
    });
    expect(result.count).toBe(3);
    expect(result.messages.map((m) => m.body)).toEqual([
      "first message body",
      "second message body",
      "third message body",
    ]);
    expect(result.messages.every((m) => m.bodyTruncated === undefined)).toBe(
      true,
    );
    expect(result.bodyBudgetExhausted).toBeUndefined();
  });

  it("marks bodyBudgetExhausted when cumulative bodies exceed the per-call budget", async () => {
    const chunk = "y".repeat(MAX_BODY_CHARS);
    const store = new InMemoryMessageStore({
      seed: {
        messages: Array.from({ length: 10 }, (_, i) =>
          mk({
            id: `teams:a@example.test:${i + 1}`,
            threadId: "chat-1",
            sentAt: new Date(`2026-04-13T10:${String(i).padStart(2, "0")}:00Z`),
            body: chunk,
          }),
        ),
      },
    });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-1",
      include_body: true,
    });
    expect(result.count).toBe(10);
    expect(result.bodyBudgetExhausted).toBe(true);
    const withBody = result.messages.filter((m) => m.body !== undefined);
    const withoutBody = result.messages.filter((m) => m.body === undefined);
    expect(withBody.length).toBeGreaterThan(0);
    expect(withoutBody.length).toBeGreaterThan(0);
    expect(withBody.length + withoutBody.length).toBe(10);
  });

  it("defaults to include_body=false when the flag is omitted", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        messages: [
          mk({
            id: "teams:a@example.test:1",
            threadId: "chat-1",
            body: "should not appear",
          }),
        ],
      },
    });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-1",
    });
    expect(result.messages[0]?.body).toBeUndefined();
    expect(result.bodyBudgetExhausted).toBeUndefined();
  });

  it("omits body when include_body is explicitly false", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        messages: [
          mk({
            id: "teams:a@example.test:1",
            threadId: "chat-1",
            body: "should not appear",
          }),
        ],
      },
    });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-1",
      include_body: false,
    });
    expect(result.messages[0]?.body).toBeUndefined();
  });

  it("rejects non-boolean include_body with InvalidParamsError", async () => {
    const store = new InMemoryMessageStore();
    await expect(
      handleGetThread(store, clock, {
        thread_id: "chat-1",
        include_body: "yes" as unknown as boolean,
      }),
    ).rejects.toBeInstanceOf(InvalidParamsError);
  });

  it("AC-R1/R2: interleaves inbox + sent rows in sent_at order with fromMe surfaced", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        messages: [
          mk({
            id: "outlook:a@example.test:inbound-1",
            source: "outlook",
            threadId: "conv-1",
            senderEmail: "gunter@example.test",
            sentAt: new Date("2026-04-13T09:00:00Z"),
            body: "Can you confirm?",
          }),
          mk({
            id: "outlook:a@example.test:reply-1",
            source: "outlook",
            threadId: "conv-1",
            senderEmail: "a@example.test",
            fromMe: true,
            sentAt: new Date("2026-04-13T10:00:00Z"),
            body: "Confirmed — shipping today.",
          }),
          mk({
            id: "outlook:a@example.test:inbound-2",
            source: "outlook",
            threadId: "conv-1",
            senderEmail: "gunter@example.test",
            sentAt: new Date("2026-04-13T11:00:00Z"),
            body: "Thanks.",
          }),
        ],
      },
    });
    const result = await handleGetThread(store, clock, {
      thread_id: "conv-1",
    });
    expect(result.count).toBe(3);
    expect(result.messages.map((m) => m.id)).toEqual([
      "outlook:a@example.test:inbound-1",
      "outlook:a@example.test:reply-1",
      "outlook:a@example.test:inbound-2",
    ]);
    expect(result.messages[0]?.fromMe).toBeUndefined();
    expect(result.messages[1]?.fromMe).toBe(true);
    expect(result.messages[2]?.fromMe).toBeUndefined();
  });
});

// Jarvis B rule 1: waldo.Jarvis parses get_thread without a model in the loop.
// These goldens pin every pre-existing field so the windowing work can only ADD.
describe("handleGetThread pinned existing shape (jarvis B)", () => {
  const full = (): Message[] => [
    mk({
      id: "teams:a@example.test:p1",
      threadId: "chat-pin",
      threadName: "Pinned chat",
      senderName: "Sender One",
      senderEmail: "one@example.test",
      sentAt: new Date("2026-04-13T09:00:00Z"),
      chatType: "group",
      replyToId: "root",
      mentions: ["two@example.test"],
      body: "first body",
      rawJson: JSON.stringify({ secret: true }),
    }),
    mk({
      id: "teams:a@example.test:p2",
      threadId: "chat-pin",
      threadName: "Pinned chat",
      sentAt: new Date("2026-04-13T10:00:00Z"),
      fromMe: true,
      bodyHtml: "<p>second</p>",
    }),
  ];

  it("default call returns exactly {count, messages} with every pre-existing item field", async () => {
    const store = new InMemoryMessageStore({ seed: { messages: full() } });
    const result = await handleGetThread(store, clock, { thread_id: "chat-pin" });
    expect(result).toEqual({
      count: 2,
      messages: [
        {
          id: "teams:a@example.test:p1",
          source: "teams",
          account: "a@example.test",
          threadId: "chat-pin",
          threadName: "Pinned chat",
          senderName: "Sender One",
          senderEmail: "one@example.test",
          sentAt: "2026-04-13T09:00:00.000Z",
          snippet: "first body",
          chatType: "group",
          replyToId: "root",
          mentions: ["two@example.test"],
        },
        {
          id: "teams:a@example.test:p2",
          source: "teams",
          account: "a@example.test",
          threadId: "chat-pin",
          threadName: "Pinned chat",
          sentAt: "2026-04-13T10:00:00.000Z",
          // Jarvis C: snippet value is plain text now (was raw HTML); key unchanged.
          snippet: "second",
          fromMe: true,
        },
      ],
    });
  });

  it("include_body keeps body on items and bodyBudgetExhausted absent when bodies fit", async () => {
    const store = new InMemoryMessageStore({ seed: { messages: full() } });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-pin",
      include_body: true,
    });
    expect(Object.keys(result).sort()).toEqual(["count", "messages"]);
    expect(result.messages[0]?.body).toBe("first body");
  });

  it("from_start: true keeps {count, messages} and oldest-first order", async () => {
    const store = new InMemoryMessageStore({ seed: { messages: full() } });
    const result = await handleGetThread(store, clock, {
      thread_id: "chat-pin",
      from_start: true,
      limit: 1,
    });
    expect(result.count).toBe(1);
    expect(result.messages.map((m) => m.id)).toEqual(["teams:a@example.test:p1"]);
  });
});

describe("handleGetThread anchored windows (jarvis B)", () => {
  const T0 = Date.UTC(2026, 3, 1, 9, 0, 0);
  const MIN = 60_000;
  const iso = (i: number) => new Date(T0 + i * MIN).toISOString();
  const seed = () =>
    new InMemoryMessageStore({
      seed: {
        messages: Array.from({ length: 10 }, (_, i) =>
          mk({
            id: `teams:a@example.test:m${i}`,
            threadId: "chat-w",
            sentAt: new Date(T0 + i * MIN),
            body: `m${i}`,
          }),
        ),
      },
    });
  const ids = (r: { messages: readonly { id: string }[] }) =>
    r.messages.map((m) => m.id.replace("teams:a@example.test:", ""));

  it("default call on a thread longer than limit sets hasMoreBefore only", async () => {
    const r = await handleGetThread(seed(), clock, { thread_id: "chat-w", limit: 3 });
    expect(ids(r)).toEqual(["m7", "m8", "m9"]);
    expect(r.hasMoreBefore).toBe(true);
    expect("hasMoreAfter" in r).toBe(false);
  });

  it("from_start on a longer thread sets hasMoreAfter only", async () => {
    const r = await handleGetThread(seed(), clock, {
      thread_id: "chat-w",
      limit: 3,
      from_start: true,
    });
    expect(ids(r)).toEqual(["m0", "m1", "m2"]);
    expect("hasMoreBefore" in r).toBe(false);
    expect(r.hasMoreAfter).toBe(true);
  });

  it("before is exclusive and returns the latest messages below it", async () => {
    const r = await handleGetThread(seed(), clock, {
      thread_id: "chat-w",
      limit: 2,
      before: iso(5),
    });
    expect(ids(r)).toEqual(["m3", "m4"]);
    expect(r.hasMoreBefore).toBe(true);
    expect(r.hasMoreAfter).toBe(true);
  });

  it("after is inclusive and returns the earliest messages from it", async () => {
    const r = await handleGetThread(seed(), clock, {
      thread_id: "chat-w",
      limit: 2,
      after: iso(8),
    });
    expect(ids(r)).toEqual(["m8", "m9"]);
    expect(r.hasMoreBefore).toBe(true);
    expect("hasMoreAfter" in r).toBe(false);
  });

  it("after equal to before is allowed and returns an empty range", async () => {
    const r = await handleGetThread(seed(), clock, {
      thread_id: "chat-w",
      after: iso(3),
      before: iso(3),
    });
    expect(r.count).toBe(0);
    expect(r.hasMoreBefore).toBe(true);
    expect(r.hasMoreAfter).toBe(true);
  });

  it("after + before returns the range", async () => {
    const r = await handleGetThread(seed(), clock, {
      thread_id: "chat-w",
      after: iso(2),
      before: iso(4),
    });
    expect(ids(r)).toEqual(["m2", "m3"]);
  });

  it("around_time centres on the time; a bare date is UTC midnight", async () => {
    const r = await handleGetThread(seed(), clock, {
      thread_id: "chat-w",
      limit: 4,
      around_time: iso(5),
    });
    expect(ids(r)).toEqual(["m3", "m4", "m5", "m6"]);
    const store = seed();
    await handleGetThread(store, clock, { thread_id: "chat-w", around_time: "2026-04-01" });
    const call = store.calls.find((c) => c.method === "getThreadWindow");
    if (call?.method === "getThreadWindow") {
      expect(call.opts.anchor).toEqual({
        kind: "aroundTime",
        at: new Date("2026-04-01T00:00:00Z"),
      });
    }
  });

  it("around_message_id centres on the message and marks only it isAnchor", async () => {
    const r = await handleGetThread(seed(), clock, {
      thread_id: "chat-w",
      limit: 3,
      around_message_id: "teams:a@example.test:m5",
    });
    expect(ids(r)).toEqual(["m4", "m5", "m6"]);
    expect(r.messages.map((m) => m.isAnchor)).toEqual([undefined, true, undefined]);
    expect(r.hasMoreBefore).toBe(true);
    expect(r.hasMoreAfter).toBe(true);
  });

  it("isAnchor is never set without around_message_id", async () => {
    const r = await handleGetThread(seed(), clock, { thread_id: "chat-w" });
    expect(r.messages.every((m) => !("isAnchor" in m))).toBe(true);
  });

  it.each([
    [{ from_start: true, before: "2026-04-01T09:05:00Z" }, /from_start/],
    [{ from_start: true, around_time: "2026-04-01T09:05:00Z" }, /from_start/],
    [{ around_time: "2026-04-01T09:05:00Z", before: "2026-04-01T09:06:00Z" }, /around_time/],
    [{ around_message_id: "teams:a@example.test:m5", after: "2026-04-01T09:00:00Z" }, /around_message_id/],
    [{ around_message_id: "teams:a@example.test:m5", around_time: "2026-04-01T09:00:00Z" }, /around_/],
    [{ before: "not a date" }, /before/],
    [{ after: 12 as unknown as string }, /after/],
    [{ around_time: "yesterday-ish" }, /around_time/],
    [{ after: "2026-04-01T10:00:00Z", before: "2026-04-01T09:00:00Z" }, /after must be <= before/],
    [{ around_message_id: "" }, /around_message_id must be a non-empty string/],
    [{ around_message_id: 5 as unknown as string }, /around_message_id must be a non-empty string/],
    [{ around_time: "2026-04-01T09:05:00Z", before: "2026-04-01T09:06:00Z" }, /^around_time cannot be combined with before$/],
    [{ around_message_id: "x", after: "2026-04-01T09:00:00Z", before: "2026-04-01T09:06:00Z" }, /^around_message_id cannot be combined with before, after$/],
  ])("rejects invalid combination %j", async (extra, msg) => {
    await expect(
      handleGetThread(seed(), clock, { thread_id: "chat-w", ...extra }),
    ).rejects.toThrow(msg);
  });

  it("rejects around_message_id that is unknown or in another thread", async () => {
    const store = seed();
    await store.upsertMessages([
      mk({ id: "teams:a@example.test:other", threadId: "chat-other" }),
    ]);
    await expect(
      handleGetThread(store, clock, { thread_id: "chat-w", around_message_id: "nope" }),
    ).rejects.toThrow(/not found/);
    await expect(
      handleGetThread(store, clock, {
        thread_id: "chat-w",
        around_message_id: "teams:a@example.test:other",
      }),
    ).rejects.toThrow(/belongs to another thread/);
    await expect(
      handleGetThread(store, clock, { thread_id: "chat-w", around_message_id: "nope" }),
    ).rejects.toBeInstanceOf(InvalidParamsError);
  });

  it("descriptor lists the new optional params and documents bounds and flag absence", () => {
    const props = GET_THREAD_TOOL.inputSchema.properties;
    expect(Object.keys(props)).toEqual(
      expect.arrayContaining(["before", "after", "around_message_id", "around_time"]),
    );
    expect(GET_THREAD_TOOL.inputSchema.required).toEqual(["thread_id"]);
    expect(props.before.description).toMatch(/exclusive/i);
    expect(props.after.description).toMatch(/inclusive/i);
    expect(GET_THREAD_TOOL.description).toMatch(/hasMoreBefore/);
    expect(GET_THREAD_TOOL.description).toMatch(/absen/i);
    expect(GET_THREAD_TOOL.description).toMatch(/same as .*search/i);
  });
});

// Jarvis B on top of A: anchored windows go through getThreadWindow
// (SELECT * + fromRow), so A's identity fields must still be projected.
describe("handleGetThread windows keep item A's identity fields", () => {
  const T0 = Date.UTC(2026, 3, 1, 9, 0, 0);
  const MIN = 60_000;

  async function sqliteStore() {
    const store = new SqliteMessageStore(new Database(":memory:"));
    await store.upsertMessages([
      mk({
        id: "outlook:a@example.test:o1",
        source: "outlook",
        threadId: "conv-id",
        sentAt: new Date(T0),
        senderEmail: "one@example.test",
        byOwner: false,
        recipients: {
          to: [{ name: "Owner", email: "a@example.test" }],
          cc: [{ email: "two@example.test" }],
          bcc: [],
        },
      }),
      mk({
        id: "outlook:a@example.test:o2",
        source: "outlook",
        threadId: "conv-id",
        sentAt: new Date(T0 + MIN),
        senderEmail: "a@example.test",
        byOwner: true,
        recipients: { to: [{ email: "one@example.test" }], cc: [], bcc: [] },
      }),
      mk({
        id: "teams:a@example.test:t1",
        threadId: "chat-id",
        sentAt: new Date(T0),
        senderId: "00000000-0000-0000-0000-0000000000a1",
        senderType: "user",
        byOwner: false,
      }),
      mk({
        id: "teams:a@example.test:t2",
        threadId: "chat-id",
        sentAt: new Date(T0 + MIN),
        senderType: "system",
        byOwner: false,
      }),
    ]);
    return store;
  }

  it("around_message_id on an Outlook thread projects byOwner, toRecipients, ccRecipients", async () => {
    const r = await handleGetThread(await sqliteStore(), clock, {
      thread_id: "conv-id",
      around_message_id: "outlook:a@example.test:o2",
    });
    expect(r.messages).toMatchObject([
      {
        id: "outlook:a@example.test:o1",
        byOwner: false,
        toRecipients: [{ name: "Owner", email: "a@example.test" }],
        ccRecipients: [{ email: "two@example.test" }],
      },
      {
        id: "outlook:a@example.test:o2",
        byOwner: true,
        fromMe: true,
        isAnchor: true,
        toRecipients: [{ email: "one@example.test" }],
        ccRecipients: [],
      },
    ]);
  });

  it("around_time and before on a Teams chat project senderId, senderType, byOwner", async () => {
    const store = await sqliteStore();
    for (const p of [
      { around_time: new Date(T0 + MIN).toISOString() },
      { before: new Date(T0 + 2 * MIN).toISOString() },
    ]) {
      const r = await handleGetThread(store, clock, { thread_id: "chat-id", ...p });
      expect(r.messages).toMatchObject([
        {
          id: "teams:a@example.test:t1",
          senderId: "00000000-0000-0000-0000-0000000000a1",
          senderType: "user",
          byOwner: false,
        },
        { id: "teams:a@example.test:t2", senderType: "system", byOwner: false },
      ]);
    }
  });
});
