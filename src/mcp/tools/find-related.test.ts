import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { SqliteMessageStore } from "../../store/sqlite-message-store.js";
import type { Message } from "../../store/types.js";
import { syntheticConversationIndex } from "../../testing/conversation-index-fixture.js";
import { decodeConversationIndex } from "../../text/conversation-index.js";
import { FakeClock } from "../../testing/fake-clock.js";
import { InMemoryMessageStore } from "../../testing/in-memory-message-store.js";
import { InMemorySteeringStore } from "../../testing/in-memory-steering-store.js";
import { InvalidParamsError } from "./get-recent-activity.js";
import {
  FIND_RELATED_TOOL,
  handleFindRelated,
  type FindRelatedParams,
} from "./find-related.js";

// Scenario (synthetic, modelled on the reported case): an inbound mail
// starts conversation A on day 0. The sender later forwards it (day 9),
// which Exchange treats as a NEW conversation B; that forward is NOT in the
// lake (unsynced folder). The owner's reply to the forward (day 12) is
// stored in thread B. Only the subject links A and B.
const clock = new FakeClock(new Date("2026-06-01T12:00:00Z"));
const DAY = 86_400_000;
const D0 = Date.UTC(2026, 4, 1, 9, 0, 0);
const day = (n: number) => new Date(D0 + n * DAY);
const ACC = "a@example.test";
// conversationIndex keeps ~1.7 s precision; expect what the header encodes.
const rootIso = (d: Date) =>
  decodeConversationIndex(syntheticConversationIndex(d))!.rootTime.toISOString();

const mail = (id: string, o: Partial<Message>): Message => ({
  id: `outlook:${ACC}:${id}`,
  source: "outlook",
  account: ACC,
  nativeId: `native-${id}`,
  sentAt: day(0),
  importedAt: day(0),
  ...o,
});

const inbound = () =>
  mail("in-1", {
    threadId: "conv-A",
    threadName: "Urgent - reminder invoice batch",
    senderEmail: "sender@example.test",
    sentAt: day(0),
    rawJson: JSON.stringify({ conversationIndex: syntheticConversationIndex(day(0), 0, 0x0a) }),
  });

const ownerReply = () =>
  mail("reply-1", {
    threadId: "conv-B",
    threadName: "Re: Urgent - reminder invoice batch",
    fromMe: true,
    byOwner: true,
    sentAt: day(12),
    rawJson: JSON.stringify({ conversationIndex: syntheticConversationIndex(day(9), 1, 0x0b) }),
  });

const store = (extra: Message[] = []) =>
  new InMemoryMessageStore({ seed: { messages: [inbound(), ownerReply(), ...extra] } });

describe("FIND_RELATED_TOOL descriptor", () => {
  it("is named find_related, requires message_id, documents reasons and absence", () => {
    expect(FIND_RELATED_TOOL.name).toBe("find_related");
    expect(FIND_RELATED_TOOL.inputSchema.required).toEqual(["message_id"]);
    expect(Object.keys(FIND_RELATED_TOOL.inputSchema.properties).sort()).toEqual([
      "limit",
      "message_id",
      "window_days",
    ]);
    const d = FIND_RELATED_TOOL.description;
    expect(d).toMatch(/same_subject/);
    expect(d).toMatch(/counterpart/);
    expect(d).toMatch(/reply_header/);
    expect(d).toMatch(/Outlook/);
    expect(d).toMatch(/steering/i);
    expect(d).toMatch(/conversationStartMissing/);
    expect(d).toMatch(/unknown/i);
    expect(d).toMatch(/byOwnerCount/);
  });
});

describe("handleFindRelated", () => {
  it("from the inbound mail, surfaces the owner's reply thread with reason same_subject and a missing start", async () => {
    const r = await handleFindRelated(store(), clock, { message_id: `outlook:${ACC}:in-1` });
    expect(r).toEqual({
      anchor: {
        id: `outlook:${ACC}:in-1`,
        source: "outlook",
        account: ACC,
        threadId: "conv-A",
        threadMessageCount: 1,
        conversationStartedAt: rootIso(day(0)),
      },
      count: 1,
      threads: [
        {
          threadId: "conv-B",
          threadName: "Re: Urgent - reminder invoice batch",
          source: "outlook",
          account: ACC,
          messageCount: 1,
          oldestSentAt: day(12).toISOString(),
          newestSentAt: day(12).toISOString(),
          nearestMessageId: `outlook:${ACC}:reply-1`,
          byOwnerCount: 1,
          reasons: ["same_subject"],
          conversationStartedAt: rootIso(day(9)),
          conversationStartMissing: true,
        },
      ],
    });
  });

  it("reverse: from the reply, surfaces the inbound thread and flags the anchor's own missing start", async () => {
    const r = await handleFindRelated(store(), clock, { message_id: `outlook:${ACC}:reply-1` });
    expect(r.anchor.conversationStartedAt).toBe(rootIso(day(9)));
    expect(r.anchor.conversationStartMissing).toBe(true);
    expect(r.threads.map((t) => t.threadId)).toEqual(["conv-A"]);
    // conv-A is a root (depth 0) and stored: its start is not missing
    expect("conversationStartMissing" in r.threads[0]!).toBe(false);
    expect(r.threads[0]!.conversationStartedAt).toBe(rootIso(day(0)));
  });

  it("does not flag a missing start when the stored oldest row is within tolerance of the root time", async () => {
    const forward = mail("fwd-1", {
      threadId: "conv-B",
      threadName: "Fwd: Urgent - reminder invoice batch",
      sentAt: new Date(day(9).getTime() + 90_000), // delivered 90 s after the client stamped it
      rawJson: JSON.stringify({ conversationIndex: syntheticConversationIndex(day(9), 0, 0x0b) }),
    });
    // anchor = the depth-1 reply, so only the time tolerance can clear the flag
    const r = await handleFindRelated(store([forward]), clock, { message_id: `outlook:${ACC}:reply-1` });
    expect(r.anchor.threadMessageCount).toBe(2);
    expect(r.anchor.conversationStartedAt).toBe(rootIso(day(9)));
    expect("conversationStartMissing" in r.anchor).toBe(false);
  });

  it("omits conversationStartedAt when the rows carry no conversationIndex", async () => {
    const s = new InMemoryMessageStore({
      seed: {
        messages: [
          { ...inbound(), rawJson: JSON.stringify({ id: "x" }) },
          { ...ownerReply(), rawJson: undefined } as Message,
        ],
      },
    });
    const r = await handleFindRelated(s, clock, { message_id: `outlook:${ACC}:in-1` });
    expect("conversationStartedAt" in r.anchor).toBe(false);
    expect("conversationStartMissing" in r.anchor).toBe(false);
    expect("conversationStartedAt" in r.threads[0]!).toBe(false);
    expect("conversationStartMissing" in r.threads[0]!).toBe(false);
  });

  it("respects window_days and plumbs the window, limit and own thread to the store", async () => {
    const s = store();
    const narrow = await handleFindRelated(s, clock, {
      message_id: `outlook:${ACC}:in-1`,
      window_days: 5,
      limit: 7,
    });
    expect(narrow).toMatchObject({ count: 0, threads: [] });
    const call = s.calls.find((c) => c.method === "findRelatedThreads");
    expect(call?.method === "findRelatedThreads" && call.opts).toEqual({
      account: ACC,
      subjectKey: "urgent - reminder invoice batch",
      excludeThreadId: "conv-A",
      from: day(-5),
      to: day(5),
      anchorAt: day(0),
      limit: 7,
    });
  });

  it("uses defaults window_days 60 and limit 20", async () => {
    const s = store();
    await handleFindRelated(s, clock, { message_id: `outlook:${ACC}:in-1` });
    const call = s.calls.find((c) => c.method === "findRelatedThreads");
    expect(call?.method === "findRelatedThreads" && call.opts.limit).toBe(20);
    expect(call?.method === "findRelatedThreads" && call.opts.from).toEqual(day(-60));
  });

  it("omits byOwnerCount when no stored row of the thread is by the owner", async () => {
    const r = await handleFindRelated(store(), clock, { message_id: `outlook:${ACC}:reply-1` });
    expect(r.threads[0]!.threadId).toBe("conv-A");
    expect("byOwnerCount" in r.threads[0]!).toBe(false);
  });

  it("reasons only ever contain same_subject (counterpart and reply_header are reserved)", async () => {
    const r = await handleFindRelated(store(), clock, { message_id: `outlook:${ACC}:in-1` });
    for (const t of r.threads) expect(t.reasons).toEqual(["same_subject"]);
  });

  it("non-Outlook anchor: anchor block, count 0, no lookup", async () => {
    const s = new InMemoryMessageStore({
      seed: {
        messages: [
          {
            id: "teams:a@example.test:t1",
            source: "teams",
            account: ACC,
            nativeId: "t1",
            threadId: "19:chat",
            threadName: "Urgent - reminder invoice batch",
            sentAt: day(0),
            importedAt: day(0),
          },
        ],
      },
    });
    const r = await handleFindRelated(s, clock, { message_id: "teams:a@example.test:t1" });
    expect(r).toEqual({
      anchor: {
        id: "teams:a@example.test:t1",
        source: "teams",
        account: ACC,
        threadId: "19:chat",
        threadMessageCount: 1,
      },
      count: 0,
      threads: [],
    });
    expect(s.calls.some((c) => c.method === "findRelatedThreads")).toBe(false);
  });

  it("stub anchor (no thread, no subject): anchor without threadId, count 0, no throw", async () => {
    const s = store([mail("stub-1", { rawJson: JSON.stringify({ id: "x", isRead: true }) })]);
    const r = await handleFindRelated(s, clock, { message_id: `outlook:${ACC}:stub-1` });
    expect(r).toEqual({
      anchor: { id: `outlook:${ACC}:stub-1`, source: "outlook", account: ACC },
      count: 0,
      threads: [],
    });
  });

  it("generic subject too short for a key: count 0", async () => {
    const s = store([mail("short", { threadId: "conv-S", threadName: "RE: hi", sentAt: day(1) })]);
    const r = await handleFindRelated(s, clock, { message_id: `outlook:${ACC}:short` });
    expect(r.count).toBe(0);
  });

  it("accepts boundary and fractional window_days and limit", async () => {
    for (const p of [
      { window_days: 365, limit: 50 },
      { window_days: 2.5 },
    ]) {
      await expect(
        handleFindRelated(store(), clock, { message_id: `outlook:${ACC}:in-1`, ...p }),
      ).resolves.toMatchObject({ count: expect.any(Number) });
    }
  });

  it("a stored root (depth 0) delivered long after its client time is not a missing start", async () => {
    const lateRoot = mail("late-root", {
      threadId: "conv-L",
      threadName: "Delayed delivery planning",
      sentAt: new Date(day(3).getTime() + 30 * 60_000),
      rawJson: JSON.stringify({ conversationIndex: syntheticConversationIndex(day(3), 0, 0x0c) }),
    });
    const r = await handleFindRelated(store([lateRoot]), clock, { message_id: `outlook:${ACC}:late-root` });
    expect(r.anchor.conversationStartedAt).toBe(rootIso(day(3)));
    expect("conversationStartMissing" in r.anchor).toBe(false);
  });

  it("missing-start boundary: exactly at the 5 minute tolerance is not missing, just after is", async () => {
    const at = (offsetMs: number, id: string) => [
      mail(`${id}-reply`, {
        threadId: `conv-${id}`,
        threadName: `Re: Boundary case ${id}`,
        sentAt: new Date(day(4).getTime() + offsetMs),
        rawJson: JSON.stringify({ conversationIndex: syntheticConversationIndex(day(4), 1, 0x0d) }),
      }),
    ];
    const root = decodeConversationIndex(syntheticConversationIndex(day(4)))!.rootTime.getTime();
    const delta = root - day(4).getTime(); // <= 0: header truncation
    const onEdge = await handleFindRelated(store(at(5 * 60_000 + delta, "e")), clock, {
      message_id: `outlook:${ACC}:e-reply`,
    });
    expect("conversationStartMissing" in onEdge.anchor).toBe(false);
    const past = await handleFindRelated(store(at(5 * 60_000 + delta + 1, "p")), clock, {
      message_id: `outlook:${ACC}:p-reply`,
    });
    expect(past.anchor.conversationStartMissing).toBe(true);
  });

  it("an Outlook anchor with a conversationIndex but no thread gets conversationStartedAt and no missing flag", async () => {
    const s = store([
      mail("nothread", {
        threadName: "Orphan planning mail",
        sentAt: day(2),
        rawJson: JSON.stringify({ conversationIndex: syntheticConversationIndex(day(1), 1, 0x0e) }),
      }),
    ]);
    const r = await handleFindRelated(s, clock, { message_id: `outlook:${ACC}:nothread` });
    expect(r.anchor).toEqual({
      id: `outlook:${ACC}:nothread`,
      source: "outlook",
      account: ACC,
      conversationStartedAt: rootIso(day(1)),
    });
  });

  it("does not decode conversationIndex for non-Outlook anchors", async () => {
    const s = new InMemoryMessageStore({
      seed: {
        messages: [
          {
            id: "teams:a@example.test:t2",
            source: "teams",
            account: ACC,
            nativeId: "t2",
            threadId: "19:chat2",
            sentAt: day(0),
            importedAt: day(0),
            rawJson: JSON.stringify({ conversationIndex: syntheticConversationIndex(day(0)) }),
          },
        ],
      },
    });
    const r = await handleFindRelated(s, clock, { message_id: "teams:a@example.test:t2" });
    expect("conversationStartedAt" in r.anchor).toBe(false);
  });

  it.each([
    [{}, /message_id must be a non-empty string/],
    [{ message_id: "" }, /message_id must be a non-empty string/],
    [{ message_id: `outlook:${ACC}:in-1`, window_days: 0 }, /window_days/],
    [{ message_id: `outlook:${ACC}:in-1`, window_days: 366 }, /window_days/],
    [{ message_id: `outlook:${ACC}:in-1`, window_days: "7" }, /window_days/],
    [{ message_id: `outlook:${ACC}:in-1`, window_days: Number.POSITIVE_INFINITY }, /window_days/],
    [{ message_id: `outlook:${ACC}:in-1`, limit: 0 }, /limit/],
    [{ message_id: `outlook:${ACC}:in-1`, limit: 51 }, /limit/],
    [{ message_id: `outlook:${ACC}:in-1`, limit: 2.5 }, /limit/],
  ])("rejects invalid params %j", async (params, msg) => {
    await expect(
      handleFindRelated(store(), clock, params as unknown as FindRelatedParams),
    ).rejects.toThrow(msg);
  });

  it("rejects an unknown message_id with InvalidParamsError", async () => {
    await expect(
      handleFindRelated(store(), clock, { message_id: "nope" }),
    ).rejects.toBeInstanceOf(InvalidParamsError);
  });

  it("is not filtered by steering rules (navigation from a known message)", async () => {
    const steering = new InMemorySteeringStore();
    await steering.addRule({ ruleType: "thread_id", pattern: "conv-B" });
    const db = new Database(":memory:");
    const s = new SqliteMessageStore(db, steering);
    await s.upsertMessages([inbound(), ownerReply()]);
    const r = await handleFindRelated(s, clock, { message_id: `outlook:${ACC}:in-1` });
    expect(r.threads.map((t) => t.threadId)).toEqual(["conv-B"]);
  });
});
