import { describe, expect, it } from "vitest";
import type { MessageStore } from "./message-store.js";
import type { Message } from "./types.js";

// Jarvis B store contract: anchored thread windows and related-thread lookup.
// Kept apart from message-store-contract.ts so parallel items do not collide.
// Fixtures are synthetic only.

export type ThreadNavigationStoreFactory = () =>
  | { store: MessageStore }
  | Promise<{ store: MessageStore }>;

const T0 = Date.UTC(2026, 3, 1, 9, 0, 0);
const MIN = 60_000;
const DAY = 86_400_000;

function msg(overrides: Partial<Message> & Pick<Message, "id">): Message {
  return {
    source: "teams",
    account: "a@example.test",
    nativeId: `native-${overrides.id}`,
    sentAt: new Date(T0),
    importedAt: new Date(T0),
    ...overrides,
  };
}

// Ten messages one minute apart: m0 .. m9.
function chat(threadId = "chat-w"): Message[] {
  return Array.from({ length: 10 }, (_, i) =>
    msg({
      id: `teams:a@example.test:m${i}`,
      threadId,
      sentAt: new Date(T0 + i * MIN),
      body: `m${i}`,
    }),
  );
}

const bodies = (ms: readonly Message[]): (string | undefined)[] =>
  ms.map((m) => m.body);

const at = (i: number): Date => new Date(T0 + i * MIN);

function mail(
  id: string,
  overrides: Partial<Message> = {},
): Message {
  return msg({
    id: `outlook:a@example.test:${id}`,
    source: "outlook",
    ...overrides,
  });
}

export function runThreadNavigationContract(
  label: string,
  factory: ThreadNavigationStoreFactory,
): void {
  describe(`MessageStore thread navigation contract (${label})`, () => {
    async function seeded(extra: Message[] = []) {
      const { store } = await factory();
      await store.upsertMessages([...chat(), ...extra]);
      return store;
    }

    describe("getMessage", () => {
      it("returns the stored message or null", async () => {
        const store = await seeded();
        expect((await store.getMessage("teams:a@example.test:m3"))?.body).toBe("m3");
        expect(await store.getMessage("nope")).toBeNull();
      });
    });

    describe("getThreadWindow", () => {
      it("latest: last N chronologically, hasMoreBefore only", async () => {
        const store = await seeded();
        const w = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 3,
          anchor: { kind: "latest" },
        });
        expect(bodies(w.messages)).toEqual(["m7", "m8", "m9"]);
        expect(w.hasMoreBefore).toBe(true);
        expect(w.hasMoreAfter).toBe(false);
      });

      it("first: first N, hasMoreAfter only", async () => {
        const store = await seeded();
        const w = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 3,
          anchor: { kind: "first" },
        });
        expect(bodies(w.messages)).toEqual(["m0", "m1", "m2"]);
        expect(w.hasMoreBefore).toBe(false);
        expect(w.hasMoreAfter).toBe(true);
      });

      it("whole thread within limit: no flags", async () => {
        const store = await seeded();
        const w = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 50,
          anchor: { kind: "latest" },
        });
        expect(w.messages).toHaveLength(10);
        expect(w.hasMoreBefore).toBe(false);
        expect(w.hasMoreAfter).toBe(false);
      });

      it("before: latest N strictly older than before (exclusive)", async () => {
        const store = await seeded();
        const w = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 3,
          anchor: { kind: "before", before: at(5) },
        });
        expect(bodies(w.messages)).toEqual(["m2", "m3", "m4"]);
        expect(w.hasMoreBefore).toBe(true);
        expect(w.hasMoreAfter).toBe(true);
      });

      it("after: earliest N at or after after (inclusive)", async () => {
        const store = await seeded();
        const w = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 3,
          anchor: { kind: "after", after: at(5) },
        });
        expect(bodies(w.messages)).toEqual(["m5", "m6", "m7"]);
        expect(w.hasMoreBefore).toBe(true);
        expect(w.hasMoreAfter).toBe(true);
      });

      it("after + before: range earliest-first, capped by limit", async () => {
        const store = await seeded();
        const w = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 10,
          anchor: { kind: "after", after: at(2), before: at(5) },
        });
        expect(bodies(w.messages)).toEqual(["m2", "m3", "m4"]);
        expect(w.hasMoreBefore).toBe(true);
        expect(w.hasMoreAfter).toBe(true);
        const capped = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 2,
          anchor: { kind: "after", after: at(2), before: at(5) },
        });
        expect(bodies(capped.messages)).toEqual(["m2", "m3"]);
        expect(capped.hasMoreAfter).toBe(true);
      });

      it("aroundTime: floor(limit/2) before t, the rest from t, no back-fill", async () => {
        const store = await seeded();
        const w = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 4,
          anchor: { kind: "aroundTime", at: at(5) },
        });
        expect(bodies(w.messages)).toEqual(["m3", "m4", "m5", "m6"]);
        expect(w.hasMoreBefore).toBe(true);
        expect(w.hasMoreAfter).toBe(true);

        const nearStart = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 6,
          anchor: { kind: "aroundTime", at: at(1) },
        });
        // only m0 is before t; the after side is NOT widened to fill the gap
        expect(bodies(nearStart.messages)).toEqual(["m0", "m1", "m2", "m3"]);
        expect(nearStart.hasMoreBefore).toBe(false);
        expect(nearStart.hasMoreAfter).toBe(true);
      });

      it("aroundMessage: centred on the anchor by (sent_at, id)", async () => {
        const store = await seeded();
        const w = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 5,
          anchor: {
            kind: "aroundMessage",
            id: "teams:a@example.test:m5",
            sentAt: at(5),
          },
        });
        expect(bodies(w.messages)).toEqual(["m3", "m4", "m5", "m6", "m7"]);
        const one = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 1,
          anchor: {
            kind: "aroundMessage",
            id: "teams:a@example.test:m5",
            sentAt: at(5),
          },
        });
        expect(bodies(one.messages)).toEqual(["m5"]);
        expect(one.hasMoreBefore).toBe(true);
        expect(one.hasMoreAfter).toBe(true);
      });

      it("aroundMessage with same-millisecond siblings neither drops nor duplicates", async () => {
        const { store } = await factory();
        const same = new Date(T0);
        await store.upsertMessages(
          ["a", "b", "c", "d", "e"].map((s) =>
            msg({ id: `teams:a@example.test:${s}`, threadId: "chat-tie", sentAt: same, body: s }),
          ),
        );
        const w = await store.getThreadWindow({
          threadId: "chat-tie",
          limit: 3,
          anchor: { kind: "aroundMessage", id: "teams:a@example.test:c", sentAt: same },
        });
        expect(bodies(w.messages)).toEqual(["b", "c", "d"]);
        expect(w.hasMoreBefore).toBe(true);
        expect(w.hasMoreAfter).toBe(true);
      });

      it("empty slices report flags relative to the requested bounds", async () => {
        const store = await seeded();
        const beforeAll = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 3,
          anchor: { kind: "before", before: at(0) },
        });
        expect(beforeAll).toEqual({ messages: [], hasMoreBefore: false, hasMoreAfter: true });
        const afterAll = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 3,
          anchor: { kind: "after", after: at(20) },
        });
        expect(afterAll).toEqual({ messages: [], hasMoreBefore: true, hasMoreAfter: false });
        const gap = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 3,
          anchor: { kind: "after", after: new Date(T0 + 2 * MIN + 1), before: new Date(T0 + 2 * MIN + 2) },
        });
        expect(gap).toEqual({ messages: [], hasMoreBefore: true, hasMoreAfter: true });
      });

      it("unknown thread: empty, no flags", async () => {
        const store = await seeded();
        for (const anchor of [
          { kind: "latest" as const },
          { kind: "aroundTime" as const, at: at(3) },
        ]) {
          expect(
            await store.getThreadWindow({ threadId: "nope", anchor }),
          ).toEqual({ messages: [], hasMoreBefore: false, hasMoreAfter: false });
        }
      });

      it("ignores rows of other threads and stub rows without thread_id", async () => {
        const store = await seeded([
          msg({ id: "teams:a@example.test:x", threadId: "chat-other", sentAt: at(4), body: "x" }),
          mail("stub", { sentAt: at(4) }),
        ]);
        const w = await store.getThreadWindow({
          threadId: "chat-w",
          limit: 2,
          anchor: { kind: "aroundTime", at: at(5) },
        });
        expect(bodies(w.messages)).toEqual(["m4", "m5"]);
      });

      it("defaults limit to DEFAULT_GET_THREAD_LIMIT", async () => {
        const store = await seeded();
        const w = await store.getThreadWindow({ threadId: "chat-w", anchor: { kind: "first" } });
        expect(w.messages).toHaveLength(10);
      });
    });

    describe("getThreadStats", () => {
      it("returns count and bounds over all rows of the thread, null when unknown", async () => {
        const store = await seeded();
        expect(await store.getThreadStats("chat-w")).toEqual({
          messageCount: 10,
          oldestSentAt: at(0),
          newestSentAt: at(9),
        });
        expect(await store.getThreadStats("nope")).toBeNull();
      });
    });

    describe("findRelatedThreads", () => {
      const anchorAt = new Date(T0 + 10 * DAY);
      const base = {
        account: "a@example.test",
        subjectKey: "quarterly planning review",
        from: new Date(anchorAt.getTime() - 30 * DAY),
        to: new Date(anchorAt.getTime() + 30 * DAY),
        anchorAt,
        limit: 10,
      };

      async function related(extra: Message[]) {
        const { store } = await factory();
        await store.upsertMessages(extra);
        return store;
      }

      it("returns other threads with the same subject key, with all-time stats and the nearest row", async () => {
        const raw = JSON.stringify({ conversationIndex: "AQID" });
        const store = await related([
          mail("anchor", { threadId: "conv-A", threadName: "Quarterly planning review", sentAt: anchorAt }),
          mail("r1", {
            threadId: "conv-B",
            threadName: "RE: Quarterly planning review",
            sentAt: new Date(anchorAt.getTime() + 2 * DAY),
            rawJson: raw,
          }),
          mail("r0", {
            threadId: "conv-B",
            threadName: "Something else entirely",
            sentAt: new Date(anchorAt.getTime() - 200 * DAY),
          }),
        ]);
        const out = await store.findRelatedThreads({ ...base, excludeThreadId: "conv-A" });
        expect(out).toEqual([
          {
            threadId: "conv-B",
            threadName: "RE: Quarterly planning review",
            source: "outlook",
            account: "a@example.test",
            messageCount: 2,
            oldestSentAt: new Date(anchorAt.getTime() - 200 * DAY),
            newestSentAt: new Date(anchorAt.getTime() + 2 * DAY),
            nearestMessageId: "outlook:a@example.test:r1",
            nearestSentAt: new Date(anchorAt.getTime() + 2 * DAY),
            byOwnerCount: 0,
            conversationIndex: "AQID",
          },
        ]);
      });

      it("excludes the anchor thread, rows outside the window, other accounts, other sources and stubs", async () => {
        const store = await related([
          mail("own", { threadId: "conv-A", threadName: "Quarterly planning review", sentAt: anchorAt }),
          mail("far", {
            threadId: "conv-far",
            threadName: "Quarterly planning review",
            sentAt: new Date(anchorAt.getTime() + 40 * DAY),
          }),
          msg({
            id: "outlook:b@example.test:x",
            source: "outlook",
            account: "b@example.test",
            threadId: "conv-other-acct",
            threadName: "Quarterly planning review",
            sentAt: anchorAt,
          }),
          msg({
            id: "teams:a@example.test:t",
            threadId: "19:chat",
            threadName: "Quarterly planning review",
            sentAt: anchorAt,
          }),
          mail("stub", { threadName: "Quarterly planning review", sentAt: anchorAt }),
        ]);
        expect(await store.findRelatedThreads({ ...base, excludeThreadId: "conv-A" })).toEqual([]);
      });

      it("orders by time distance to the anchor and honours limit", async () => {
        const store = await related([
          mail("x3", { threadId: "conv-3", threadName: "FW: Quarterly planning review", sentAt: new Date(anchorAt.getTime() - 3 * DAY) }),
          mail("x1", { threadId: "conv-1", threadName: "RE: Quarterly planning review", sentAt: new Date(anchorAt.getTime() + 1 * DAY) }),
          mail("x2", { threadId: "conv-2", threadName: "AW: Quarterly planning review", sentAt: new Date(anchorAt.getTime() - 2 * DAY) }),
        ]);
        const all = await store.findRelatedThreads(base);
        expect(all.map((r) => r.threadId)).toEqual(["conv-1", "conv-2", "conv-3"]);
        const two = await store.findRelatedThreads({ ...base, limit: 2 });
        expect(two.map((r) => r.threadId)).toEqual(["conv-1", "conv-2"]);
      });

      it("omits threadName when the nearest row of a matching thread has none", async () => {
        const store = await related([
          mail("s1", { threadId: "conv-S", threadName: "RE: Quarterly planning review", sentAt: new Date(anchorAt.getTime() + 5 * DAY) }),
          mail("s2", { threadId: "conv-S", sentAt: anchorAt }),
        ]);
        const [r] = await store.findRelatedThreads(base);
        expect(r?.nearestMessageId).toBe("outlook:a@example.test:s2");
        expect(r !== undefined && "threadName" in r).toBe(false);
      });

      it("counts rows by the owner (sent_by_owner = 1) per thread", async () => {
        const store = await related([
          mail("o1", { threadId: "conv-O", threadName: "RE: Quarterly planning review", sentAt: anchorAt, byOwner: true }),
          mail("o2", { threadId: "conv-O", threadName: "RE: Quarterly planning review", sentAt: new Date(anchorAt.getTime() + DAY), byOwner: false }),
          mail("o3", { threadId: "conv-O", threadName: "RE: Quarterly planning review", sentAt: new Date(anchorAt.getTime() + 2 * DAY), fromMe: true }),
          mail("u1", { threadId: "conv-U", threadName: "FW: Quarterly planning review", sentAt: new Date(anchorAt.getTime() + 3 * DAY) }),
        ]);
        const out = await store.findRelatedThreads(base);
        expect(out.map((r) => [r.threadId, r.byOwnerCount])).toEqual([
          ["conv-O", 2],
          ["conv-U", 0],
        ]);
      });

      it("omits conversationIndex when raw_json has none or is not JSON", async () => {
        const store = await related([
          mail("n1", { threadId: "conv-1", threadName: "RE: Quarterly planning review", sentAt: anchorAt, rawJson: "not json" }),
          mail("n2", { threadId: "conv-2", threadName: "RE: Quarterly planning review", sentAt: new Date(anchorAt.getTime() + DAY), rawJson: JSON.stringify({ id: "x" }) }),
        ]);
        const out = await store.findRelatedThreads(base);
        expect(out.map((r) => r.conversationIndex)).toEqual([undefined, undefined]);
        expect(out.every((r) => !("conversationIndex" in r))).toBe(true);
      });
    });
  });
}
