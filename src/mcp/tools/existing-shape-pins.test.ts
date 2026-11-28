// Pinned existing response shapes (Jarvis facts, plan A, hard rule 1).
//
// waldo.Jarvis parses search / get_thread / get_recent_activity without a
// model in the loop. These tests pin the pre-existing top-level shapes and
// per-message keys so that later additive fields can never rename, retype or
// drop an existing one. A row without any of the new data must project to
// exactly the shape it had before the change.
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../testing/fake-clock.js";
import { InMemoryMessageStore } from "../../testing/in-memory-message-store.js";
import type { Message } from "../../store/types.js";
import { handleSearch } from "./search.js";
import { handleGetThread } from "./get-thread.js";
import { handleGetRecentActivity } from "./get-recent-activity.js";

const NOW = new Date("2026-04-13T12:00:00Z");

const legacyOutlook: Message = {
  id: "outlook:a@example.test:m1",
  source: "outlook",
  account: "a@example.test",
  nativeId: "m1",
  threadId: "conv-1",
  threadName: "Quarterly numbers",
  senderName: "Alice Example",
  senderEmail: "alice@example.test",
  sentAt: new Date("2026-04-13T10:00:00Z"),
  importedAt: new Date("2026-04-13T10:01:00Z"),
  body: "pinned body text",
  rawJson: "{}",
};

const legacySent: Message = {
  id: "outlook:a@example.test:m2",
  source: "outlook",
  account: "a@example.test",
  nativeId: "m2",
  threadId: "conv-1",
  threadName: "RE: Quarterly numbers",
  senderName: "Owner Example",
  senderEmail: "a@example.test",
  sentAt: new Date("2026-04-13T11:00:00Z"),
  importedAt: new Date("2026-04-13T11:01:00Z"),
  body: "pinned reply text",
  rawJson: "{}",
  fromMe: true,
};

const legacyTeams: Message = {
  id: "teams:a@example.test:t1",
  source: "teams",
  account: "a@example.test",
  nativeId: "t1",
  threadId: "chat-1",
  senderName: "Bob Example",
  sentAt: new Date("2026-04-13T09:00:00Z"),
  importedAt: new Date("2026-04-13T09:01:00Z"),
  body: "pinned teams text",
  chatType: "group",
  replyToId: "t0",
  mentions: ["Carol Example"],
};

const pinnedOutlookCore = {
  id: "outlook:a@example.test:m1",
  source: "outlook",
  account: "a@example.test",
  threadId: "conv-1",
  threadName: "Quarterly numbers",
  senderName: "Alice Example",
  senderEmail: "alice@example.test",
  sentAt: "2026-04-13T10:00:00.000Z",
};

const pinnedTeamsCore = {
  id: "teams:a@example.test:t1",
  source: "teams",
  account: "a@example.test",
  threadId: "chat-1",
  senderName: "Bob Example",
  sentAt: "2026-04-13T09:00:00.000Z",
  chatType: "group",
  replyToId: "t0",
  mentions: ["Carol Example"],
};

const storeWith = (messages: Message[]): InMemoryMessageStore =>
  new InMemoryMessageStore({ seed: { messages } });

describe("pinned existing shapes: search", () => {
  it("search pins legacy hit keys (legacy {count, hits, muted_count} shape)", async () => {
    const store = storeWith([legacyOutlook]);
    const result = await handleSearch(store, new FakeClock(NOW), {
      query: "pinned",
    });
    expect(Object.keys(result).sort()).toEqual(["count", "hits", "muted_count"]);
    expect(result.count).toBe(1);
    const hit = result.hits[0]!;
    expect(Object.keys(hit).sort()).toEqual(["message", "rank", "snippet"]);
    expect(hit.message).toStrictEqual(pinnedOutlookCore);
  });

  it("search pins unified hit keys (kinds message+transcript)", async () => {
    const store = storeWith([legacyTeams]);
    const result = await handleSearch(store, new FakeClock(NOW), {
      query: "pinned",
      kinds: ["message", "transcript"],
    });
    expect(Object.keys(result).sort()).toEqual(["count", "hits", "muted_count"]);
    const hit = result.hits[0]!;
    expect(Object.keys(hit).sort()).toEqual(["kind", "message", "rank", "snippet"]);
    expect((hit as { message: unknown }).message).toStrictEqual(pinnedTeamsCore);
  });
});

describe("pinned existing shapes: get_thread", () => {
  it("get_thread pins message keys incl. fromMe:true-only rule", async () => {
    const store = storeWith([legacyOutlook, legacySent]);
    const result = await handleGetThread(store, new FakeClock(NOW), {
      thread_id: "conv-1",
    });
    expect(Object.keys(result).sort()).toEqual(["count", "messages"]);
    expect(result.messages[0]).toStrictEqual({
      ...pinnedOutlookCore,
      snippet: "pinned body text",
    });
    expect(result.messages[1]).toStrictEqual({
      id: "outlook:a@example.test:m2",
      source: "outlook",
      account: "a@example.test",
      threadId: "conv-1",
      threadName: "RE: Quarterly numbers",
      senderName: "Owner Example",
      senderEmail: "a@example.test",
      sentAt: "2026-04-13T11:00:00.000Z",
      snippet: "pinned reply text",
      fromMe: true,
    });
    expect("fromMe" in result.messages[0]!).toBe(false);
  });

  it("get_thread pins Teams message keys", async () => {
    const store = storeWith([legacyTeams]);
    const result = await handleGetThread(store, new FakeClock(NOW), {
      thread_id: "chat-1",
    });
    expect(result.messages[0]).toStrictEqual({
      ...pinnedTeamsCore,
      snippet: "pinned teams text",
    });
  });
});

describe("pinned existing shapes: get_recent_activity", () => {
  it("get_recent_activity pins legacy {count, messages, muted_count} shape and replied for Outlook threads", async () => {
    const store = storeWith([legacyOutlook, legacySent]);
    const result = await handleGetRecentActivity(store, new FakeClock(NOW), {
      hours: 24,
      kinds: ["message"],
    });
    expect(Object.keys(result).sort()).toEqual(["count", "messages", "muted_count"]);
    const messages = (result as { messages: unknown[] }).messages;
    expect(messages).toContainEqual({
      ...pinnedOutlookCore,
      snippet: "pinned body text",
      replied: true,
    });
    expect(messages).toContainEqual({
      id: "outlook:a@example.test:m2",
      source: "outlook",
      account: "a@example.test",
      threadId: "conv-1",
      threadName: "RE: Quarterly numbers",
      senderName: "Owner Example",
      senderEmail: "a@example.test",
      sentAt: "2026-04-13T11:00:00.000Z",
      snippet: "pinned reply text",
      replied: true,
    });
  });

  it("get_recent_activity pins unified {items, muted_count} shape", async () => {
    const store = storeWith([legacyOutlook]);
    const result = await handleGetRecentActivity(store, new FakeClock(NOW), {
      hours: 24,
    });
    expect(Object.keys(result).sort()).toEqual(["items", "muted_count"]);
    const items = (result as { items: unknown[] }).items;
    expect(items).toStrictEqual([
      {
        kind: "message",
        at: "2026-04-13T10:00:00.000Z",
        message: {
          ...pinnedOutlookCore,
          snippet: "pinned body text",
          replied: false,
        },
      },
    ]);
  });
});
