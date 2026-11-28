import { describe, expect, it } from "vitest";
import { composeRecentItems, type MessageStore } from "./message-store.js";
import type { Message } from "./types.js";

// Jarvis D store contract: Outlook mail state, partial-payload merge,
// tombstones (retention option C) and the removal filters. Kept apart from
// message-store-contract.ts so parallel items do not collide.
// Fixtures are synthetic only.

export type MailStateStoreFactory = () =>
  | { store: MessageStore }
  | Promise<{ store: MessageStore }>;

const ACC = "a@example.test";
const T0 = Date.UTC(2026, 3, 1, 9, 0, 0);
const MIN = 60_000;
const at = (i: number): Date => new Date(T0 + i * MIN);

const fullRaw = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    id: "g",
    receivedDateTime: "2026-04-01T09:00:00Z",
    subject: "Planning",
    conversationIndex: "AQHZ",
    toRecipients: [{ emailAddress: { address: "b@example.test" } }],
    body: { contentType: "html", content: "<p>hello there</p>" },
    uniqueBody: { contentType: "html", content: "<p>hello</p>" },
    ...extra,
  });

function mail(id: string, overrides: Partial<Message> = {}): Message {
  return {
    id: `outlook:${ACC}:${id}`,
    source: "outlook",
    account: ACC,
    nativeId: id,
    threadId: "conv-1",
    threadName: "Planning",
    senderName: "Sender One",
    senderEmail: "one@example.test",
    sentAt: at(0),
    importedAt: at(0),
    body: "hello there",
    bodyHtml: "<p>hello there</p>",
    rawJson: fullRaw(),
    recipients: { to: [{ email: "b@example.test" }], cc: [], bcc: [] },
    byOwner: false,
    location: "inbox",
    isRead: false,
    flagStatus: "notFlagged",
    importance: "normal",
    categories: [],
    internetMessageId: `<${id}@example.test>`,
    ...overrides,
  };
}

function teams(id: string, overrides: Partial<Message> = {}): Message {
  return {
    id: `teams:${ACC}:${id}`,
    source: "teams",
    account: ACC,
    nativeId: id,
    threadId: "chat-1",
    sentAt: at(0),
    importedAt: at(0),
    body: "teams text",
    ...overrides,
  };
}

const ids = (ms: readonly { id: string }[]): string[] => ms.map((m) => m.id);

export function runMailStateContract(
  label: string,
  factory: MailStateStoreFactory,
): void {
  describe(`MessageStore mail-state contract (${label})`, () => {
    it("upsert stores and reads back isRead, flagStatus, importance, categories, location", async () => {
      const { store } = await factory();
      await store.upsertMessages([
        mail("m1", {
          isRead: true,
          flagStatus: "flagged",
          importance: "high",
          categories: ["Blue category"],
        }),
      ]);
      const m = await store.getMessage(`outlook:${ACC}:m1`);
      expect(m).toMatchObject({
        isRead: true,
        flagStatus: "flagged",
        importance: "high",
        categories: ["Blue category"],
        location: "inbox",
      });
      expect(m?.locationChangedAt).toBeUndefined();
    });

    it("patchMessageState updates isRead and keeps content, sender, thread, sentAt and A's columns", async () => {
      const { store } = await factory();
      await store.upsertMessages([mail("m1", { byOwner: true })]);
      const ok = await store.patchMessageState(`outlook:${ACC}:m1`, {
        isRead: true,
        rawJsonPatch: JSON.stringify({ id: "g", parentFolderId: "f-in", isRead: true }),
        importedAt: at(30),
      });
      expect(ok).toBe(true);
      const m = await store.getMessage(`outlook:${ACC}:m1`);
      expect(m).toMatchObject({
        isRead: true,
        flagStatus: "notFlagged",
        importance: "normal",
        body: "hello there",
        bodyHtml: "<p>hello there</p>",
        senderName: "Sender One",
        senderEmail: "one@example.test",
        threadId: "conv-1",
        threadName: "Planning",
        recipients: { to: [{ email: "b@example.test" }], cc: [], bcc: [] },
        byOwner: true,
        fromMe: true,
        location: "inbox",
      });
      expect(m?.sentAt).toEqual(at(0));
      expect(m?.importedAt).toEqual(at(30));
      const raw = JSON.parse(m!.rawJson!) as Record<string, unknown>;
      expect(raw).toMatchObject({
        subject: "Planning",
        receivedDateTime: "2026-04-01T09:00:00Z",
        parentFolderId: "f-in",
        isRead: true,
      });
    });

    it("patchMessageState with a flag only leaves isRead, importance and categories as they were", async () => {
      const { store } = await factory();
      await store.upsertMessages([
        mail("m1", { isRead: true, importance: "high", categories: ["Keep"] }),
      ]);
      await store.patchMessageState(`outlook:${ACC}:m1`, {
        flagStatus: "complete",
        rawJsonPatch: JSON.stringify({ flag: { flagStatus: "complete" } }),
        importedAt: at(30),
      });
      expect(await store.getMessage(`outlook:${ACC}:m1`)).toMatchObject({
        isRead: true,
        flagStatus: "complete",
        importance: "high",
        categories: ["Keep"],
      });
    });

    it("patchMessageState with categories only replaces them and keeps importance", async () => {
      const { store } = await factory();
      await store.upsertMessages([mail("m1", { importance: "low", categories: ["Old"] })]);
      await store.patchMessageState(`outlook:${ACC}:m1`, {
        categories: [],
        rawJsonPatch: JSON.stringify({ categories: [] }),
        importedAt: at(30),
      });
      expect(await store.getMessage(`outlook:${ACC}:m1`)).toMatchObject({
        importance: "low",
        categories: [],
      });
    });

    it("patchMessageState for an unknown id inserts nothing and returns false", async () => {
      const { store } = await factory();
      const ok = await store.patchMessageState(`outlook:${ACC}:nope`, {
        isRead: true,
        rawJsonPatch: "{}",
        importedAt: at(1),
      });
      expect(ok).toBe(false);
      expect(await store.getMessage(`outlook:${ACC}:nope`)).toBeNull();
    });

    it("a Teams row is fully replaced on upsert (item C keeps reactions current this way)", async () => {
      const { store } = await factory();
      await store.upsertMessages([
        teams("t1", {
          body: "first",
          bodyHtml: "<p>first</p>",
          rawJson: JSON.stringify({ reactions: [{ reactionType: "like" }] }),
          senderName: "Bob Example",
        }),
      ]);
      await store.upsertMessages([
        teams("t1", { body: "second", rawJson: JSON.stringify({ reactions: [] }) }),
      ]);
      const m = await store.getMessage(`teams:${ACC}:t1`);
      expect(m?.body).toBe("second");
      expect(m?.bodyHtml).toBeUndefined();
      expect(m?.senderName).toBeUndefined();
      expect(JSON.parse(m!.rawJson!)).toEqual({ reactions: [] });
      expect(m?.location).toBeUndefined();
      expect(m?.categories).toBeUndefined();
      expect(m?.isRead).toBeUndefined();
    });

    it("tombstoneMessage keeps plain body, recipients, thread, subject and the slim raw_json; drops body_html and the raw body", async () => {
      const { store } = await factory();
      await store.upsertMessages([mail("m1")]);
      const ok = await store.tombstoneMessage({
        id: `outlook:${ACC}:m1`,
        location: "archive",
        at: at(60),
        state: { isRead: true, flagStatus: "complete", categories: ["Done"] },
      });
      expect(ok).toBe(true);
      const m = await store.getMessage(`outlook:${ACC}:m1`);
      expect(m).toMatchObject({
        location: "archive",
        locationChangedAt: at(60),
        body: "hello there",
        threadId: "conv-1",
        threadName: "Planning",
        senderEmail: "one@example.test",
        recipients: { to: [{ email: "b@example.test" }], cc: [], bcc: [] },
        byOwner: false,
        isRead: true,
        flagStatus: "complete",
        importance: "normal",
        categories: ["Done"],
      });
      expect(m?.bodyHtml).toBeUndefined();
      expect(m?.sentAt).toEqual(at(0));
      const raw = JSON.parse(m!.rawJson!) as Record<string, unknown>;
      expect(raw.body).toBeUndefined();
      expect(raw.uniqueBody).toBeUndefined();
      expect(raw).toMatchObject({
        conversationIndex: "AQHZ",
        toRecipients: [{ emailAddress: { address: "b@example.test" } }],
      });
    });

    it("tombstoneMessage without state leaves the stored state; unknown id returns false", async () => {
      const { store } = await factory();
      await store.upsertMessages([mail("m1", { isRead: true })]);
      await store.tombstoneMessage({ id: `outlook:${ACC}:m1`, location: "deleted", at: at(5) });
      expect(await store.getMessage(`outlook:${ACC}:m1`)).toMatchObject({
        location: "deleted",
        isRead: true,
      });
      expect(
        await store.tombstoneMessage({ id: `outlook:${ACC}:x`, location: "removed", at: at(5) }),
      ).toBe(false);
    });

    it("a full upsert of the same id after a tombstone makes it live again without locationChangedAt", async () => {
      const { store } = await factory();
      await store.upsertMessages([mail("m1")]);
      await store.tombstoneMessage({ id: `outlook:${ACC}:m1`, location: "removed", at: at(5) });
      await store.upsertMessages([mail("m1")]);
      const m = await store.getMessage(`outlook:${ACC}:m1`);
      expect(m?.location).toBe("inbox");
      expect(m?.locationChangedAt).toBeUndefined();
      expect(m?.bodyHtml).toBe("<p>hello there</p>");
    });

    it("a live upsert with the same internetMessageId removes the tombstone, never a live row or another account's row", async () => {
      const { store } = await factory();
      await store.upsertMessages([
        mail("old", { internetMessageId: "<same@example.test>" }),
        mail("live-dup", { internetMessageId: "<same@example.test>" }),
        mail("other-acc", {
          id: "outlook:b@example.test:other-acc",
          account: "b@example.test",
          internetMessageId: "<same@example.test>",
        }),
      ]);
      await store.tombstoneMessage({ id: `outlook:${ACC}:old`, location: "archive", at: at(5) });
      await store.tombstoneMessage({
        id: "outlook:b@example.test:other-acc",
        location: "archive",
        at: at(5),
      });
      await store.upsertMessages([mail("new", { internetMessageId: "<same@example.test>" })]);
      expect(await store.getMessage(`outlook:${ACC}:old`)).toBeNull();
      expect(await store.getMessage(`outlook:${ACC}:live-dup`)).not.toBeNull();
      expect(await store.getMessage("outlook:b@example.test:other-acc")).not.toBeNull();
      expect(await store.getMessage(`outlook:${ACC}:new`)).not.toBeNull();
    });

    it("only a live upsert supersedes: upserting another tombstone with the same internetMessageId keeps both", async () => {
      const { store } = await factory();
      await store.upsertMessages([mail("t1", { internetMessageId: "<same@example.test>" })]);
      await store.tombstoneMessage({ id: `outlook:${ACC}:t1`, location: "archive", at: at(5) });
      await store.upsertMessages([
        mail("t2", {
          internetMessageId: "<same@example.test>",
          location: "archive",
          locationChangedAt: at(6),
        }),
      ]);
      expect(await store.getMessage(`outlook:${ACC}:t1`)).not.toBeNull();
      expect((await store.getMessage(`outlook:${ACC}:t2`))?.locationChangedAt).toEqual(at(6));
    });

    it("a live Sent Items upsert also supersedes the tombstone", async () => {
      const { store } = await factory();
      await store.upsertMessages([mail("t1", { internetMessageId: "<s@example.test>" })]);
      await store.tombstoneMessage({ id: `outlook:${ACC}:t1`, location: "deletedItems", at: at(5) });
      await store.upsertMessages([
        mail("t2", { internetMessageId: "<s@example.test>", location: "sentItems" }),
      ]);
      expect(await store.getMessage(`outlook:${ACC}:t1`)).toBeNull();
    });

    it("patchMessageState writes a given importance", async () => {
      const { store } = await factory();
      await store.upsertMessages([mail("m1", { importance: "low" })]);
      await store.patchMessageState(`outlook:${ACC}:m1`, {
        importance: "high",
        rawJsonPatch: JSON.stringify({ importance: "high" }),
        importedAt: at(30),
      });
      expect((await store.getMessage(`outlook:${ACC}:m1`))?.importance).toBe("high");
    });

    it("searchMessages hides tombstones by default and shows them with includeRemoved; non-Outlook rows always count", async () => {
      const { store } = await factory();
      await store.upsertMessages([
        mail("live", { body: "budget live" }),
        mail("gone", { body: "budget gone" }),
        teams("t1", { body: "budget teams" }),
      ]);
      await store.tombstoneMessage({ id: `outlook:${ACC}:gone`, location: "archive", at: at(5) });
      const def = await store.searchMessages("budget", 10);
      expect(ids(def.hits.map((h) => h.message)).sort()).toEqual([
        `outlook:${ACC}:live`,
        `teams:${ACC}:t1`,
      ]);
      const all = await store.searchMessages("budget", 10, { includeRemoved: true });
      expect(all.hits).toHaveLength(3);
    });

    it("getRecentMessages and composeRecentItems hide tombstones by default and show them with includeRemoved", async () => {
      const { store } = await factory();
      await store.upsertMessages([mail("live"), mail("gone", { sentAt: at(1) })]);
      await store.tombstoneMessage({ id: `outlook:${ACC}:gone`, location: "deleted", at: at(5) });
      const def = await store.getRecentMessages({ since: new Date(0), limit: 10 });
      expect(ids(def.messages)).toEqual([`outlook:${ACC}:live`]);
      const all = await store.getRecentMessages({
        since: new Date(0),
        limit: 10,
        includeRemoved: true,
      });
      expect(ids(all.messages)).toEqual([`outlook:${ACC}:gone`, `outlook:${ACC}:live`]);
      const items = await composeRecentItems(store, {
        from: new Date(0),
        to: at(100),
        kinds: ["message"],
      });
      expect(items.items).toHaveLength(1);
      const itemsAll = await composeRecentItems(store, {
        from: new Date(0),
        to: at(100),
        kinds: ["message"],
        includeRemoved: true,
      });
      expect(itemsAll.items).toHaveLength(2);
    });

    describe("getThreadWindow with tombstones", () => {
      // m0..m5 one minute apart; m1 and m4 are tombstones.
      const seed = async (store: MessageStore) => {
        await store.upsertMessages(
          Array.from({ length: 6 }, (_, i) => mail(`m${i}`, { sentAt: at(i), body: `m${i}` })),
        );
        for (const i of [1, 4]) {
          await store.tombstoneMessage({ id: `outlook:${ACC}:m${i}`, location: "archive", at: at(10) });
        }
      };
      const bodies = (ms: readonly Message[]) => ms.map((m) => m.body);

      it("includes tombstones by default (latest)", async () => {
        const { store } = await factory();
        await seed(store);
        const w = await store.getThreadWindow({ threadId: "conv-1", anchor: { kind: "latest" } });
        expect(bodies(w.messages)).toEqual(["m0", "m1", "m2", "m3", "m4", "m5"]);
      });

      it("excludeRemoved drops them from latest / first / before / after / aroundTime", async () => {
        const { store } = await factory();
        await seed(store);
        const win = (anchor: Parameters<MessageStore["getThreadWindow"]>[0]["anchor"], limit = 10) =>
          store.getThreadWindow({ threadId: "conv-1", anchor, limit, excludeRemoved: true });
        expect(bodies((await win({ kind: "latest" })).messages)).toEqual(["m0", "m2", "m3", "m5"]);
        expect(bodies((await win({ kind: "first" })).messages)).toEqual(["m0", "m2", "m3", "m5"]);
        expect(bodies((await win({ kind: "before", before: at(5) })).messages)).toEqual(["m0", "m2", "m3"]);
        expect(bodies((await win({ kind: "after", after: at(1) })).messages)).toEqual(["m2", "m3", "m5"]);
        expect(bodies((await win({ kind: "aroundTime", at: at(4) }, 2)).messages)).toEqual(["m3", "m5"]);
      });

      it("hasMore flags skip tombstones when excluded and count them when included", async () => {
        const { store } = await factory();
        await seed(store);
        // Slice m2..m3 by time; outside it only m0/m5 are live, m1/m4 are tombstones.
        const ex = await store.getThreadWindow({
          threadId: "conv-1",
          anchor: { kind: "after", after: at(2), before: at(4) },
          excludeRemoved: true,
        });
        expect(bodies(ex.messages)).toEqual(["m2", "m3"]);
        expect(ex).toMatchObject({ hasMoreBefore: true, hasMoreAfter: true });

        await store.tombstoneMessage({ id: `outlook:${ACC}:m0`, location: "archive", at: at(10) });
        await store.tombstoneMessage({ id: `outlook:${ACC}:m5`, location: "archive", at: at(10) });
        const ex2 = await store.getThreadWindow({
          threadId: "conv-1",
          anchor: { kind: "after", after: at(2), before: at(4) },
          excludeRemoved: true,
        });
        expect(ex2).toMatchObject({ hasMoreBefore: false, hasMoreAfter: false });
        const inc = await store.getThreadWindow({
          threadId: "conv-1",
          anchor: { kind: "after", after: at(2), before: at(4) },
        });
        expect(inc).toMatchObject({ hasMoreBefore: true, hasMoreAfter: true });
        // Empty slice: flags relative to the bounds also skip tombstones.
        const empty = await store.getThreadWindow({
          threadId: "conv-1",
          anchor: { kind: "after", after: at(4), before: at(5) },
          excludeRemoved: true,
        });
        expect(empty.messages).toEqual([]);
        expect(empty).toMatchObject({ hasMoreBefore: true, hasMoreAfter: false });
      });

      it("an aroundMessage anchor that is a tombstone is still returned with excludeRemoved", async () => {
        const { store } = await factory();
        await seed(store);
        const w = await store.getThreadWindow({
          threadId: "conv-1",
          anchor: { kind: "aroundMessage", id: `outlook:${ACC}:m4`, sentAt: at(4) },
          limit: 3,
          excludeRemoved: true,
        });
        expect(bodies(w.messages)).toEqual(["m3", "m4", "m5"]);
      });

      it("excludeRemoved combines with excludeSystemEvents", async () => {
        const { store } = await factory();
        await store.upsertMessages([
          teams("s1", { threadId: "mix", sentAt: at(0), senderType: "system", body: "sys" }),
          mail("g1", { threadId: "mix", sentAt: at(1), body: "gone" }),
          mail("l1", { threadId: "mix", sentAt: at(2), body: "live" }),
        ]);
        await store.tombstoneMessage({ id: `outlook:${ACC}:g1`, location: "archive", at: at(5) });
        const w = await store.getThreadWindow({
          threadId: "mix",
          anchor: { kind: "latest" },
          excludeRemoved: true,
          excludeSystemEvents: true,
        });
        expect(bodies(w.messages)).toEqual(["live"]);
        expect(w.hasMoreBefore).toBe(false);
      });
    });

    it("listThreadSummaries counts live rows by default, reports removedMessageCount, omits all-removed threads", async () => {
      const { store } = await factory();
      await store.upsertMessages([
        mail("a1", { threadId: "A", sentAt: at(0) }),
        mail("a2", { threadId: "A", sentAt: at(5) }),
        mail("b1", { threadId: "B", sentAt: at(1) }),
        mail("c1", { threadId: "C", sentAt: at(2) }),
      ]);
      await store.tombstoneMessage({ id: `outlook:${ACC}:a2`, location: "archive", at: at(9) });
      await store.tombstoneMessage({ id: `outlook:${ACC}:b1`, location: "deleted", at: at(9) });
      const def = await store.listThreadSummaries({ source: "outlook" });
      expect(def.map((t) => [t.threadId, t.messageCount, t.removedMessageCount])).toEqual([
        ["C", 1, undefined],
        ["A", 1, 1],
      ]);
      const a = def.find((t) => t.threadId === "A")!;
      expect(a.newestSentAt).toEqual(at(0));
      const all = await store.listThreadSummaries({ source: "outlook", includeRemoved: true });
      expect(all.map((t) => [t.threadId, t.messageCount, t.removedMessageCount])).toEqual([
        ["A", 2, 1],
        ["C", 1, undefined],
        ["B", 1, 1],
      ]);
    });

    it("findRelatedThreads and getThreadStats count tombstones and report removedMessageCount", async () => {
      const { store } = await factory();
      await store.upsertMessages([
        mail("x1", { threadId: "X", threadName: "RE: Budget review", sentAt: at(0) }),
        mail("x2", { threadId: "X", threadName: "RE: Budget review", sentAt: at(1) }),
        mail("y1", { threadId: "Y", threadName: "Budget review", sentAt: at(2) }),
      ]);
      await store.tombstoneMessage({ id: `outlook:${ACC}:x2`, location: "archive", at: at(9) });
      const rel = await store.findRelatedThreads({
        account: ACC,
        subjectKey: "budget review",
        excludeThreadId: "Y",
        from: at(-100),
        to: at(100),
        anchorAt: at(2),
        limit: 5,
      });
      expect(rel).toHaveLength(1);
      expect(rel[0]).toMatchObject({ threadId: "X", messageCount: 2, removedMessageCount: 1 });
      expect(await store.getThreadStats("X")).toMatchObject({
        messageCount: 2,
        removedMessageCount: 1,
      });
      expect((await store.getThreadStats("Y"))?.removedMessageCount).toBeUndefined();
    });

    it("getInternetMessageIds returns the id per existing row", async () => {
      const { store } = await factory();
      await store.upsertMessages([
        mail("m1", { internetMessageId: "<one@example.test>" }),
        (({ internetMessageId: _drop, ...rest }) => rest)(mail("m2")),
      ]);
      const map = await store.getInternetMessageIds([
        `outlook:${ACC}:m1`,
        `outlook:${ACC}:m2`,
        `outlook:${ACC}:none`,
      ]);
      expect(map.get(`outlook:${ACC}:m1`)).toBe("<one@example.test>");
      expect(map.has(`outlook:${ACC}:m2`)).toBe(true);
      expect(map.get(`outlook:${ACC}:m2`)).toBeUndefined();
      expect(map.has(`outlook:${ACC}:none`)).toBe(false);
    });

    it("listOutlookStubs returns live clobbered rows of the account only, up to limit", async () => {
      const { store } = await factory();
      const stubRaw = JSON.stringify({ id: "g", parentFolderId: "f", isRead: true });
      const stub = (id: string, extra: Partial<Message> = {}): Message => ({
        id: `outlook:${ACC}:${id}`,
        source: "outlook",
        account: ACC,
        nativeId: `native-${id}`,
        sentAt: at(0),
        importedAt: at(0),
        rawJson: stubRaw,
        ...extra,
      });
      await store.upsertMessages([
        stub("s1"),
        stub("s2"),
        stub("s3", { location: "inbox" }),
        stub("s-other", { id: "outlook:b@example.test:s-other", account: "b@example.test" }),
        mail("full"),
        // No thread and no sender but a full payload (e.g. a draft): not a stub.
        stub("draft", { rawJson: fullRaw() }),
      ]);
      await store.upsertMessages([stub("s4")]);
      await store.tombstoneMessage({ id: `outlook:${ACC}:s4`, location: "removed", at: at(1) });

      const all = await store.listOutlookStubs(ACC, 10);
      expect(all.map((s) => s.id).sort()).toEqual([
        `outlook:${ACC}:s1`,
        `outlook:${ACC}:s2`,
        `outlook:${ACC}:s3`,
      ]);
      expect(all.find((s) => s.id === `outlook:${ACC}:s1`)?.nativeId).toBe("native-s1");
      expect(await store.listOutlookStubs(ACC, 2)).toHaveLength(2);
    });
  });
}
