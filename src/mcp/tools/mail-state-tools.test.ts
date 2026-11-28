// Jarvis D: Outlook mail state in the MCP tools. Synthetic fixtures only.
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../testing/fake-clock.js";
import { InMemoryMessageStore } from "../../testing/in-memory-message-store.js";
import { InMemorySteeringStore } from "../../testing/in-memory-steering-store.js";
import type { Message } from "../../store/types.js";
import { handleSearch, SEARCH_TOOL } from "./search.js";
import { handleGetThread, GET_THREAD_TOOL } from "./get-thread.js";
import {
  handleGetRecentActivity,
  GET_RECENT_ACTIVITY_TOOL,
  InvalidParamsError,
} from "./get-recent-activity.js";
import { handleListThreads, LIST_THREADS_TOOL } from "./list-threads.js";
import { handleFindRelated, FIND_RELATED_TOOL } from "./find-related.js";

const NOW = new Date("2026-04-13T12:00:00Z");
const clock = new FakeClock(NOW);
const ACC = "a@example.test";

const mail = (id: string, o: Partial<Message> = {}): Message => ({
  id: `outlook:${ACC}:${id}`,
  source: "outlook",
  account: ACC,
  nativeId: id,
  threadId: "conv-1",
  threadName: "Budget review",
  senderName: "Sender One",
  senderEmail: "one@example.test",
  sentAt: new Date("2026-04-13T10:00:00Z"),
  importedAt: new Date("2026-04-13T10:01:00Z"),
  body: "budget text",
  location: "inbox",
  ...o,
});

const tomb = (id: string, o: Partial<Message> = {}): Message =>
  mail(id, {
    location: "archive",
    locationChangedAt: new Date("2026-04-13T11:30:00Z"),
    sentAt: new Date("2026-04-13T10:30:00Z"),
    ...o,
  });

const teams = (o: Partial<Message> = {}): Message => ({
  id: `teams:${ACC}:t1`,
  source: "teams",
  account: ACC,
  nativeId: "t1",
  threadId: "chat-1",
  sentAt: new Date("2026-04-13T09:00:00Z"),
  importedAt: new Date("2026-04-13T09:01:00Z"),
  body: "budget teams",
  ...o,
});

const storeWith = (messages: Message[]) => new InMemoryMessageStore({ seed: { messages } });

type AnyMsg = Record<string, unknown>;
const searchMsgs = async (store: InMemoryMessageStore, extra: AnyMsg = {}) =>
  (await handleSearch(store, clock, { query: "budget", ...extra })).hits.map(
    (h) => (h as { message: AnyMsg }).message,
  );
const recentMsgs = async (store: InMemoryMessageStore, extra: AnyMsg = {}) =>
  ((await handleGetRecentActivity(store, clock, { hours: 24, kinds: ["message"], ...extra })) as {
    messages: AnyMsg[];
  }).messages;
const threadMsgs = async (store: InMemoryMessageStore, extra: AnyMsg = {}) =>
  (await handleGetThread(store, clock, { thread_id: "conv-1", ...extra })).messages as unknown as AnyMsg[];

describe("mail-state fields on Outlook messages (search, get_thread, get_recent_activity)", () => {
  const stateful = mail("m1", {
    isRead: false,
    flagStatus: "flagged",
    importance: "high",
    categories: ["Blue category"],
  });

  it.each([
    ["search", searchMsgs],
    ["get_recent_activity", recentMsgs],
    ["get_thread", threadMsgs],
  ] as const)("%s emits isRead false as false, flagStatus, importance, categories and location", async (_n, read) => {
    const [m] = await read(storeWith([stateful]));
    expect(m).toMatchObject({
      isRead: false,
      flagStatus: "flagged",
      importance: "high",
      categories: ["Blue category"],
      location: "inbox",
    });
    expect(m).not.toHaveProperty("locationChangedAt");
  });

  it.each([
    ["search", searchMsgs],
    ["get_recent_activity", recentMsgs],
    ["get_thread", threadMsgs],
  ] as const)("%s omits unknown state and empty categories", async (_n, read) => {
    const [m] = await read(storeWith([mail("m1", { categories: [] })]));
    for (const k of ["isRead", "flagStatus", "importance", "categories", "locationChangedAt"]) {
      expect(m).not.toHaveProperty(k);
    }
    expect(m).toHaveProperty("location", "inbox");
  });

  it.each([
    ["search", searchMsgs],
    ["get_recent_activity", recentMsgs],
    ["get_thread", threadMsgs],
  ] as const)("%s never emits mail-state fields on a non-Outlook message", async (_n, read) => {
    const t = teams({ threadId: "conv-1", isRead: true, location: "inbox", flagStatus: "flagged" });
    const [m] = await read(storeWith([t]));
    for (const k of ["isRead", "flagStatus", "importance", "categories", "location", "locationChangedAt"]) {
      expect(m).not.toHaveProperty(k);
    }
  });
});

describe("locationChangedAt is only emitted on removed mail and only when known", () => {
  it("a live row never carries it; a removed row without the time carries only location", async () => {
    const live = mail("live", { locationChangedAt: new Date("2026-04-13T11:00:00Z") });
    const { locationChangedAt: _drop, ...noTime } = tomb("gone");
    const msgs = await threadMsgs(storeWith([live, noTime]));
    expect(msgs[0]).not.toHaveProperty("locationChangedAt");
    expect(msgs[1]).toMatchObject({ location: "archive" });
    expect(msgs[1]).not.toHaveProperty("locationChangedAt");
  });

  it("names the parameter in the validation error", async () => {
    await expect(
      handleSearch(storeWith([]), clock, { query: "x", include_removed: "yes" as unknown as boolean }),
    ).rejects.toThrow("include_removed must be a boolean");
  });
});

describe("tombstones: defaults and include_removed", () => {
  const store = () => storeWith([mail("live"), tomb("gone"), teams()]);

  it("search hides removed mail by default and shows it with include_removed: true, with location + locationChangedAt", async () => {
    expect((await searchMsgs(store())).map((m) => m.id)).not.toContain(`outlook:${ACC}:gone`);
    const all = await searchMsgs(store(), { include_removed: true });
    expect(all.find((m) => m.id === `outlook:${ACC}:gone`)).toMatchObject({
      location: "archive",
      locationChangedAt: "2026-04-13T11:30:00.000Z",
    });
  });

  it("search with kinds message+transcript passes include_removed too", async () => {
    const r = await handleSearch(store(), clock, {
      query: "budget",
      kinds: ["message", "transcript"],
      include_removed: true,
    });
    expect(r.count).toBe(3);
  });

  it("get_recent_activity hides removed mail by default (legacy and unified) and shows it with include_removed", async () => {
    expect((await recentMsgs(store())).map((m) => m.id)).not.toContain(`outlook:${ACC}:gone`);
    expect((await recentMsgs(store(), { include_removed: true })).map((m) => m.id)).toContain(
      `outlook:${ACC}:gone`,
    );
    const unified = (await handleGetRecentActivity(store(), clock, {
      hours: 24,
      kinds: ["message", "event"],
    })) as { items: { message: AnyMsg }[] };
    expect(unified.items.map((i) => i.message.id)).not.toContain(`outlook:${ACC}:gone`);
    const unifiedAll = (await handleGetRecentActivity(store(), clock, {
      hours: 24,
      kinds: ["message", "event"],
      include_removed: true,
    })) as { items: { message: AnyMsg }[] };
    expect(unifiedAll.items.map((i) => i.message.id)).toContain(`outlook:${ACC}:gone`);
  });

  it("get_thread includes removed mail by default with markers; include_removed: false excludes it", async () => {
    const def = await threadMsgs(store());
    expect(def.map((m) => m.id)).toEqual([`outlook:${ACC}:live`, `outlook:${ACC}:gone`]);
    expect(def[1]).toMatchObject({ location: "archive", locationChangedAt: "2026-04-13T11:30:00.000Z" });
    const s = store();
    const ex = await threadMsgs(s, { include_removed: false });
    expect(ex.map((m) => m.id)).toEqual([`outlook:${ACC}:live`]);
    const call = s.calls.find((c) => c.method === "getThreadWindow");
    expect(call).toMatchObject({ opts: { excludeRemoved: true } });
  });

  it("get_thread does not ask the store to exclude when include_removed is omitted or true", async () => {
    for (const extra of [{}, { include_removed: true }]) {
      const s = store();
      await threadMsgs(s, extra);
      const call = s.calls.find((c) => c.method === "getThreadWindow") as { opts: AnyMsg };
      expect(call.opts).not.toHaveProperty("excludeRemoved");
    }
  });

  it("muted_count counts only rows that would otherwise be returned (removal filter first)", async () => {
    const steering = new InMemorySteeringStore();
    await steering.addRule({ ruleType: "sender_email", pattern: "one@example.test" });
    const s = new InMemoryMessageStore({
      seed: { messages: [mail("live"), tomb("gone")] },
      steeringStore: steering,
    });
    const r = (await handleGetRecentActivity(s, clock, { hours: 24, kinds: ["message"] })) as {
      muted_count: number;
    };
    expect(r.muted_count).toBe(1);
    const all = (await handleGetRecentActivity(s, clock, {
      hours: 24,
      kinds: ["message"],
      include_removed: true,
    })) as {
      muted_count: number;
    };
    expect(all.muted_count).toBe(2);
    const sr = await handleSearch(s, clock, { query: "budget" });
    expect(sr.muted_count).toBe(1);
  });

  it.each([
    ["search", () => handleSearch(storeWith([]), clock, { query: "x", include_removed: "yes" as unknown as boolean })],
    ["get_recent_activity", () => handleGetRecentActivity(storeWith([]), clock, { hours: 1, include_removed: 1 as unknown as boolean })],
    ["get_thread", () => handleGetThread(storeWith([]), clock, { thread_id: "c", include_removed: "no" as unknown as boolean })],
    ["list_threads", () => handleListThreads(storeWith([]), clock, { source: "outlook", include_removed: 0 as unknown as boolean })],
  ] as const)("%s rejects a non-boolean include_removed", async (_n, call) => {
    await expect(call()).rejects.toBeInstanceOf(InvalidParamsError);
  });
});

describe("list_threads with tombstones", () => {
  const store = () =>
    storeWith([
      mail("a1", { threadId: "A" }),
      tomb("a2", { threadId: "A" }),
      tomb("b1", { threadId: "B" }),
    ]);

  it("counts live rows by default, adds removedMessageCount, omits all-removed threads", async () => {
    const r = await handleListThreads(store(), clock, { source: "outlook" });
    expect(r.threads).toEqual([
      {
        source: "outlook",
        threadId: "A",
        threadName: "Budget review",
        messageCount: 1,
        newestSentAt: "2026-04-13T10:00:00.000Z",
        oldestSentAt: "2026-04-13T10:00:00.000Z",
        removedMessageCount: 1,
      },
    ]);
  });

  it("include_removed: true counts them and lists all-removed threads", async () => {
    const r = await handleListThreads(store(), clock, { source: "outlook", include_removed: true });
    expect(r.threads.map((t) => [t.threadId, t.messageCount, t.removedMessageCount])).toEqual([
      ["A", 2, 1],
      ["B", 1, 1],
    ]);
  });
});

describe("find_related with tombstones", () => {
  it("tombstones count; removedMessageCount on threads and threadRemovedMessageCount on the anchor, only when > 0", async () => {
    const s = storeWith([
      mail("anchor", { threadId: "Y" }),
      tomb("y-gone", { threadId: "Y" }),
      mail("x1", { threadId: "X", threadName: "RE: Budget review" }),
      tomb("x2", { threadId: "X", threadName: "RE: Budget review" }),
      mail("z1", { threadId: "Z", threadName: "FW: Budget review" }),
    ]);
    const r = await handleFindRelated(s, clock, { message_id: `outlook:${ACC}:anchor` });
    expect(r.anchor).toMatchObject({ threadMessageCount: 2, threadRemovedMessageCount: 1 });
    const x = r.threads.find((t) => t.threadId === "X")!;
    const z = r.threads.find((t) => t.threadId === "Z")!;
    expect(x).toMatchObject({ messageCount: 2, removedMessageCount: 1 });
    expect(z).not.toHaveProperty("removedMessageCount");
  });

  it("an anchor thread without tombstones has no threadRemovedMessageCount", async () => {
    const r = await handleFindRelated(storeWith([mail("anchor", { threadId: "Y" })]), clock, {
      message_id: `outlook:${ACC}:anchor`,
    });
    expect(r.anchor).not.toHaveProperty("threadRemovedMessageCount");
  });
});

describe("tool descriptions document the mail-state fields and defaults", () => {
  it.each([
    ["search", SEARCH_TOOL],
    ["get_recent_activity", GET_RECENT_ACTIVITY_TOOL],
    ["get_thread", GET_THREAD_TOOL],
  ] as const)("%s describes isRead/flagStatus/importance/categories/location and their absence", (_n, tool) => {
    for (const k of ["isRead", "flagStatus", "importance", "categories", "location", "locationChangedAt"]) {
      expect(tool.description).toContain(`\`${k}\``);
    }
    expect(tool.description).toMatch(/absent `isRead` means unknown/i);
    expect(tool.inputSchema.properties).toHaveProperty("include_removed");
  });

  it("search and get_recent_activity default include_removed to false, get_thread to true", () => {
    expect(SEARCH_TOOL.inputSchema.properties.include_removed.description).toMatch(/Default false/);
    expect(GET_RECENT_ACTIVITY_TOOL.inputSchema.properties.include_removed.description).toMatch(/Default false/);
    expect(GET_THREAD_TOOL.inputSchema.properties.include_removed.description).toMatch(/Default true/);
    expect(LIST_THREADS_TOOL.inputSchema.properties).toHaveProperty("include_removed");
    expect(LIST_THREADS_TOOL.description).toContain("removedMessageCount");
  });

  it("find_related documents removedMessageCount and threadRemovedMessageCount", () => {
    expect(FIND_RELATED_TOOL.description).toContain("removedMessageCount");
    expect(FIND_RELATED_TOOL.description).toContain("threadRemovedMessageCount");
  });
});

describe("pinned existing shapes: list_threads and find_related (Jarvis D guard)", () => {
  it("list_threads stays {count, threads} with the six thread keys when no tombstone exists", async () => {
    const r = await handleListThreads(storeWith([mail("m1")]), clock, { source: "outlook" });
    expect(Object.keys(r).sort()).toEqual(["count", "threads"]);
    expect(Object.keys(r.threads[0]!).sort()).toEqual([
      "messageCount",
      "newestSentAt",
      "oldestSentAt",
      "source",
      "threadId",
      "threadName",
    ]);
  });

  it("find_related stays {anchor, count, threads} with B's keys when no tombstone exists", async () => {
    const r = await handleFindRelated(
      storeWith([mail("anchor", { threadId: "Y" }), mail("x1", { threadId: "X", threadName: "RE: Budget review" })]),
      clock,
      { message_id: `outlook:${ACC}:anchor` },
    );
    expect(Object.keys(r).sort()).toEqual(["anchor", "count", "threads"]);
    expect(Object.keys(r.anchor).sort()).toEqual(["account", "id", "source", "threadId", "threadMessageCount"]);
    expect(Object.keys(r.threads[0]!).sort()).toEqual([
      "account",
      "messageCount",
      "nearestMessageId",
      "newestSentAt",
      "oldestSentAt",
      "reasons",
      "source",
      "threadId",
      "threadName",
    ]);
  });
});
