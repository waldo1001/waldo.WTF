// Jarvis C: the three message tools carry attachments / reactions /
// systemEvent and accept exclude_system_events. Synthetic data only.
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../testing/fake-clock.js";
import { InMemoryMessageStore } from "../../testing/in-memory-message-store.js";
import { SqliteMessageStore } from "../../store/sqlite-message-store.js";
import type { MessageStore } from "../../store/message-store.js";
import type { Message } from "../../store/types.js";
import { InvalidParamsError, GET_RECENT_ACTIVITY_TOOL, handleGetRecentActivity } from "./get-recent-activity.js";
import { GET_THREAD_TOOL, handleGetThread } from "./get-thread.js";
import { SEARCH_TOOL, handleSearch } from "./search.js";

const NOW = new Date("2026-04-13T12:00:00Z");
const clock = new FakeClock(NOW);
const OWNER = "00000000-0000-0000-0000-00000000000a";
const OTHER = "00000000-0000-0000-0000-00000000000b";

const t = (id: string, hhmm: string, payload: Record<string, unknown>, over: Partial<Message> = {}): Message => ({
  id,
  source: "teams",
  account: "a@example.test",
  nativeId: id,
  threadId: "chat-1",
  sentAt: new Date(`2026-04-13T${hhmm}:00Z`),
  importedAt: new Date(`2026-04-13T${hhmm}:30Z`),
  rawJson: JSON.stringify({ id, ...payload }),
  ...over,
});

const fromOther = t("t1", "10:00", { body: { contentType: "text", content: "kickoff alpha" } }, {
  body: "kickoff alpha",
  senderId: OTHER,
  senderName: "Bob Example",
  senderType: "user",
});
const event = t("s1", "10:01", {
  eventDetail: { "@odata.type": "#microsoft.graph.callEndedEventMessageDetail" },
}, { body: "[system event: callEnded] alpha", senderType: "system" });
const withFile = t("t2", "10:02", {
  body: { contentType: "html", content: '<p>file alpha</p><attachment id="f"></attachment>' },
  attachments: [{ id: "f", contentType: "reference", name: "Plan.docx" }],
  reactions: [
    { reactionType: "👍", displayName: "Like", createdDateTime: "2026-04-13T10:05:00Z", user: { user: { id: OTHER } } },
  ],
}, { bodyHtml: '<p>file alpha</p><attachment id="f"></attachment>', senderType: "user" });
const lateEvent = t("s2", "10:03", {
  eventDetail: { "@odata.type": "#microsoft.graph.membersAddedEventMessageDetail" },
}, { body: "[system event: membersAdded] alpha", senderType: "system" });

const stores: [string, () => Promise<MessageStore>][] = [
  ["in-memory", async () => new InMemoryMessageStore()],
  ["sqlite", async () => new SqliteMessageStore(new Database(":memory:"))],
];

for (const [label, make] of stores) {
  const seeded = async (): Promise<MessageStore> => {
    const store = await make();
    await store.upsertAccount({ username: "a@example.test", addedAt: new Date("2026-04-01T00:00:00Z") });
    await store.setAccountOwnerObjectId("a@example.test", OWNER);
    await store.upsertMessages([fromOther, event, withFile, lateEvent]);
    return store;
  };

  describe(`Teams content on the tools (${label})`, () => {
    it("get_thread returns attachments, reactions with resolved userName/byOwner, systemEvent, and plain-text snippets", async () => {
      const r = await handleGetThread(await seeded(), clock, { thread_id: "chat-1" });
      const byId = new Map(r.messages.map((m) => [m.id, m]));
      expect(byId.get("t2")).toMatchObject({
        snippet: "file alpha\n[file: Plan.docx]",
        attachments: [{ kind: "file", name: "Plan.docx", contentType: "reference" }],
        reactions: [{ type: "👍", name: "Like", userId: OTHER, userName: "Bob Example", byOwner: false, at: "2026-04-13T10:05:00Z" }],
      });
      expect(byId.get("s1")).toMatchObject({ systemEvent: "callEnded", senderType: "system" });
      expect("systemEvent" in byId.get("t1")!).toBe(false);
      expect("reactions" in byId.get("t1")!).toBe(false);
    });

    it("get_thread include_body returns the converted body for a row with only bodyHtml", async () => {
      const r = await handleGetThread(await seeded(), clock, { thread_id: "chat-1", include_body: true });
      expect(r.messages.find((m) => m.id === "t2")?.body).toBe("file alpha\n[file: Plan.docx]");
    });

    it("get_thread exclude_system_events drops events before the limit and keeps hasMore flags right", async () => {
      const store = await seeded();
      const plain = await handleGetThread(store, clock, { thread_id: "chat-1", limit: 2 });
      expect(plain.messages.map((m) => m.id)).toEqual(["t2", "s2"]);
      expect(plain.hasMoreBefore).toBe(true);
      const r = await handleGetThread(store, clock, { thread_id: "chat-1", limit: 2, exclude_system_events: true });
      expect(r.messages.map((m) => m.id)).toEqual(["t1", "t2"]);
      expect(r.count).toBe(2);
      expect("hasMoreBefore" in r).toBe(false);
      expect("hasMoreAfter" in r).toBe(false);
    });

    it("get_thread keeps a system-event anchor when excluding system events", async () => {
      const r = await handleGetThread(await seeded(), clock, {
        thread_id: "chat-1",
        around_message_id: "s1",
        limit: 3,
        exclude_system_events: true,
      });
      expect(r.messages.map((m) => m.id)).toEqual(["t1", "s1", "t2"]);
      expect(r.messages[1]).toMatchObject({ isAnchor: true, systemEvent: "callEnded" });
    });

    it("search carries the new fields (legacy and unified) and honours exclude_system_events", async () => {
      const store = await seeded();
      const legacy = await handleSearch(store, clock, { query: "alpha" });
      const ids = legacy.hits.map((h) => h.message.id).sort();
      expect(ids).toEqual(["s1", "s2", "t1"]);
      const ev = legacy.hits.find((h) => h.message.id === "s1");
      expect(ev?.message).toMatchObject({ systemEvent: "callEnded" });
      const filtered = await handleSearch(store, clock, { query: "alpha", exclude_system_events: true });
      expect(filtered.hits.map((h) => h.message.id).some((id) => id.startsWith("s"))).toBe(false);
      const unified = await handleSearch(store, clock, { query: "kickoff", kinds: ["message", "transcript"] });
      expect(unified.hits[0]).toMatchObject({ kind: "message", message: { id: "t1" } });
    });

    it("search include_body projects reactions and attachments next to the body", async () => {
      const store = await seeded();
      await store.upsertMessages([{ ...withFile, body: "file alpha\n[file: Plan.docx]" }]);
      const r = await handleSearch(store, clock, { query: "Plan", include_body: true });
      expect(r.hits[0]?.message).toMatchObject({
        id: "t2",
        body: "file alpha\n[file: Plan.docx]",
        attachments: [{ kind: "file", name: "Plan.docx", contentType: "reference" }],
        reactions: [{ userName: "Bob Example", byOwner: false }],
      });
    });

    it("get_recent_activity (legacy and unified) carries the new fields and honours exclude_system_events", async () => {
      const store = await seeded();
      const legacy = (await handleGetRecentActivity(store, clock, { hours: 24, kinds: ["message"] })) as {
        messages: { id: string; systemEvent?: string; attachments?: unknown }[];
      };
      expect(legacy.messages.find((m) => m.id === "s2")?.systemEvent).toBe("membersAdded");
      expect(legacy.messages.find((m) => m.id === "t2")?.attachments).toEqual([
        { kind: "file", name: "Plan.docx", contentType: "reference" },
      ]);
      const filtered = (await handleGetRecentActivity(store, clock, {
        hours: 24,
        kinds: ["message"],
        exclude_system_events: true,
      })) as { count: number; messages: { id: string }[] };
      expect(filtered.messages.map((m) => m.id)).toEqual(["t2", "t1"]);
      expect(filtered.count).toBe(2);
      const unified = (await handleGetRecentActivity(store, clock, { hours: 24, exclude_system_events: true })) as {
        items: { kind: string; message?: { id: string; reactions?: unknown } }[];
      };
      expect(unified.items.map((i) => i.message?.id)).toEqual(["t1", "t2"]);
      expect(unified.items[1]?.message?.reactions).toBeDefined();
    });
  });
}

describe("exclude_system_events validation and descriptors", () => {
  const store = new InMemoryMessageStore();
  it("rejects non-boolean exclude_system_events on all three tools", async () => {
    const bad = "yes" as unknown as boolean;
    await expect(handleGetThread(store, clock, { thread_id: "c", exclude_system_events: bad })).rejects.toBeInstanceOf(InvalidParamsError);
    await expect(handleSearch(store, clock, { query: "q", exclude_system_events: bad })).rejects.toBeInstanceOf(InvalidParamsError);
    await expect(handleGetRecentActivity(store, clock, { hours: 1, exclude_system_events: bad })).rejects.toBeInstanceOf(InvalidParamsError);
  });

  it("advertises exclude_system_events and the Teams content fields on all three tools", () => {
    for (const tool of [GET_THREAD_TOOL, SEARCH_TOOL, GET_RECENT_ACTIVITY_TOOL]) {
      const props = tool.inputSchema.properties as Record<string, { type: string; description: string }>;
      expect(props.exclude_system_events?.type).toBe("boolean");
      expect(props.exclude_system_events?.description).toContain("Default false");
      expect(tool.description).toContain("`reactions`");
      expect(tool.description).toContain("`systemEvent`");
    }
  });

  it("get_thread documents that an around_message_id anchor is returned even when it is a system event", () => {
    const props = GET_THREAD_TOOL.inputSchema.properties as Record<string, { description: string }>;
    expect(props.exclude_system_events?.description).toContain("around_message_id");
  });
});
