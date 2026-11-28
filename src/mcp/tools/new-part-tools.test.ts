// Jarvis E: newPart (only the new part of a mail) in get_thread and search.
// Synthetic fixtures only: invented names, example.test addresses, lorem text.
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../testing/fake-clock.js";
import { InMemoryMessageStore } from "../../testing/in-memory-message-store.js";
import type { Message } from "../../store/types.js";
import { handleSearch, SEARCH_TOOL } from "./search.js";
import { handleGetThread, GET_THREAD_TOOL } from "./get-thread.js";

const NOW = new Date("2026-04-13T12:00:00Z");
const clock = new FakeClock(NOW);
const ACC = "a@example.test";

const REPLY_HTML =
  '<html><body><div>Lorem budget reply.</div>' +
  '<div id="Signature"><p>Sender One</p><p>+00 000 00 00</p></div>' +
  '<div id="mail-editor-reference-message-container"><hr>' +
  "<div><b>From:</b> Sender Two</div><div>Ipsum budget quoted text.</div></div>" +
  "</body></html>";
const REPLY_BODY =
  "Lorem budget reply.\nSender One\n+00 000 00 00\nFrom: Sender Two\nIpsum budget quoted text.";

const mail = (id: string, o: Partial<Message> = {}): Message => ({
  id: `outlook:${ACC}:${id}`,
  source: "outlook",
  account: ACC,
  nativeId: id,
  threadId: "conv-1",
  threadName: "RE: Budget review",
  senderName: "Sender One",
  senderEmail: "one@example.test",
  sentAt: new Date("2026-04-13T10:00:00Z"),
  importedAt: new Date("2026-04-13T10:01:00Z"),
  body: REPLY_BODY,
  bodyHtml: REPLY_HTML,
  location: "inbox",
  ...o,
});

const storeWith = (messages: Message[]) =>
  new InMemoryMessageStore({ seed: { messages } });

type AnyMsg = Record<string, unknown>;

const OUTLOOK_DEFAULT_KEYS = [
  "account",
  "id",
  "location",
  "senderEmail",
  "senderName",
  "sentAt",
  "source",
  "threadId",
  "threadName",
];

describe("pinned existing shapes: get_thread and search without include_new_part (Jarvis E guard)", () => {
  it("get_thread default stays {count, messages} with the existing message keys and no newPart* key", async () => {
    const r = await handleGetThread(storeWith([mail("m1")]), clock, {
      thread_id: "conv-1",
    });
    expect(Object.keys(r).sort()).toEqual(["count", "messages"]);
    const m = r.messages[0] as unknown as AnyMsg;
    expect(Object.keys(m).sort()).toEqual(
      [...OUTLOOK_DEFAULT_KEYS, "snippet"].sort(),
    );
  });

  it("get_thread include_body: true still returns the full body (quotes included) and no newPart* key", async () => {
    const r = await handleGetThread(storeWith([mail("m1")]), clock, {
      thread_id: "conv-1",
      include_body: true,
    });
    const m = r.messages[0] as unknown as AnyMsg;
    expect(m.body).toBe(REPLY_BODY);
    expect(Object.keys(m).sort()).toEqual(
      [...OUTLOOK_DEFAULT_KEYS, "body", "snippet"].sort(),
    );
  });

  it("legacy search default stays {count, hits, muted_count} with hits {message, snippet, rank} and unchanged message keys", async () => {
    const r = await handleSearch(storeWith([mail("m1")]), clock, {
      query: "budget",
    });
    expect(Object.keys(r).sort()).toEqual(["count", "hits", "muted_count"]);
    const hit = r.hits[0] as unknown as AnyMsg;
    expect(Object.keys(hit).sort()).toEqual(["message", "rank", "snippet"]);
    expect(Object.keys(hit.message as AnyMsg).sort()).toEqual(
      OUTLOOK_DEFAULT_KEYS,
    );
  });

  it("unified search default keeps {kind, message, snippet, rank} hits and unchanged message keys", async () => {
    const r = await handleSearch(storeWith([mail("m1")]), clock, {
      query: "budget",
      kinds: ["message", "transcript"],
    });
    expect(Object.keys(r).sort()).toEqual(["count", "hits", "muted_count"]);
    const hit = r.hits[0] as unknown as AnyMsg;
    expect(Object.keys(hit).sort()).toEqual([
      "kind",
      "message",
      "rank",
      "snippet",
    ]);
    expect(Object.keys(hit.message as AnyMsg).sort()).toEqual(
      OUTLOOK_DEFAULT_KEYS,
    );
  });
});

const NEW_PART_KEYS = ["newPart", "newPartSignatureStripped", "newPartStatus", "newPartTruncated"];
const threadMsgs = async (store: InMemoryMessageStore, extra: AnyMsg = {}) =>
  (await handleGetThread(store, clock, { thread_id: "conv-1", ...extra }))
    .messages as unknown as AnyMsg[];
const searchMsgs = async (store: InMemoryMessageStore, extra: AnyMsg = {}) =>
  (await handleSearch(store, clock, { query: "budget", ...extra })).hits.map(
    (h) => (h as unknown as { message: AnyMsg }).message,
  );

const teams = (o: Partial<Message> = {}): Message => ({
  id: `teams:${ACC}:t1`,
  source: "teams",
  account: ACC,
  nativeId: "t1",
  threadId: "conv-1",
  sentAt: new Date("2026-04-13T09:00:00Z"),
  importedAt: new Date("2026-04-13T09:01:00Z"),
  body: "budget teams text",
  bodyHtml: "<p>budget teams text</p>",
  ...o,
});

const TOMBSTONE_BODY =
  "Lorem budget tombstone answer.\n\nVan: Sender Two <two@example.test>\nVerzonden: maandag 1 januari 2026 10:00\nAan: Sender One\nIpsum quoted.";
const tomb = (id: string, o: Partial<Message> = {}): Message =>
  mail(id, {
    body: TOMBSTONE_BODY,
    bodyHtml: undefined,
    location: "archive",
    locationChangedAt: new Date("2026-04-13T11:30:00Z"),
    ...o,
  });

describe.each([
  ["get_thread", threadMsgs],
  ["search", searchMsgs],
] as const)("%s include_new_part", (_name, read) => {
  it("rejects a non-boolean include_new_part", async () => {
    await expect(read(storeWith([mail("m1")]), { include_new_part: "yes" })).rejects.toThrow(
      "include_new_part must be a boolean",
    );
  });

  it("adds newPart, newPartStatus and newPartSignatureStripped on an outlook message", async () => {
    const [m] = await read(storeWith([mail("m1")]), { include_new_part: true });
    expect(m).toMatchObject({
      newPart: "Lorem budget reply.",
      newPartStatus: "stripped",
      newPartSignatureStripped: true,
    });
    expect(m).not.toHaveProperty("newPartTruncated");
  });

  it("without include_body returns newPart but no body", async () => {
    const [m] = await read(storeWith([mail("m1")]), { include_new_part: true });
    expect(m).not.toHaveProperty("body");
    expect(m).not.toHaveProperty("bodyTruncated");
  });

  it("with include_body returns the full body unchanged plus newPart", async () => {
    const [m] = await read(storeWith([mail("m1")]), { include_new_part: true, include_body: true });
    expect(m).toMatchObject({ body: REPLY_BODY, newPart: "Lorem budget reply." });
  });

  it("include_new_part: false behaves like the default", async () => {
    const [m] = await read(storeWith([mail("m1")]), { include_new_part: false });
    for (const k of NEW_PART_KEYS) expect(m).not.toHaveProperty(k);
  });

  it("never emits newPart fields on a non-outlook message", async () => {
    const msgs = await read(storeWith([teams()]), { include_new_part: true, include_body: true });
    expect(msgs).toHaveLength(1);
    for (const k of NEW_PART_KEYS) expect(msgs[0]).not.toHaveProperty(k);
    expect(msgs[0]).toHaveProperty("body");
  });

  it("omits newPartSignatureStripped and newPartTruncated when false", async () => {
    const [m] = await read(
      storeWith([mail("m1", { body: "budget original text", bodyHtml: "<div>budget original text</div>" })]),
      { include_new_part: true },
    );
    expect(m).toMatchObject({ newPart: "budget original text", newPartStatus: "no_quote_found" });
    expect(m).not.toHaveProperty("newPartSignatureStripped");
    expect(m).not.toHaveProperty("newPartTruncated");
  });

  it("include_body + include_new_part share one budget; overflow sets bodyBudgetExhausted", async () => {
    const big = "budget " + "z".repeat(49_000);
    const rows = Array.from({ length: 6 }, (_, i) =>
      mail(`m${i}`, { body: big, bodyHtml: undefined, sentAt: new Date(Date.UTC(2026, 3, 13, 10, i)) }),
    );
    const store = storeWith(rows);
    const run = async (extra: AnyMsg) => {
      const r =
        read === threadMsgs
          ? await handleGetThread(store, clock, { thread_id: "conv-1", ...extra })
          : await handleSearch(store, clock, { query: "budget", ...extra });
      return r as unknown as AnyMsg;
    };
    // body only: 6 x 49k fits in 400k
    expect(await run({ include_body: true })).not.toHaveProperty("bodyBudgetExhausted");
    // body + newPart: 12 x 49k does not
    const both = await run({ include_body: true, include_new_part: true });
    expect(both).toHaveProperty("bodyBudgetExhausted", true);
    const msgs = (read === threadMsgs ? both.messages : (both.hits as AnyMsg[]).map((h) => h.message)) as AnyMsg[];
    const projected = msgs.filter((m) => "body" in m).length + msgs.filter((m) => "newPart" in m).length;
    expect(projected).toBe(8);
  });

  it("newPart alone exhausting the budget sets bodyBudgetExhausted", async () => {
    const big = "budget " + "z".repeat(60_000);
    const rows = Array.from({ length: 9 }, (_, i) =>
      mail(`m${i}`, { body: big, bodyHtml: undefined, sentAt: new Date(Date.UTC(2026, 3, 13, 10, i)) }),
    );
    const store = storeWith(rows);
    const r = (read === threadMsgs
      ? await handleGetThread(store, clock, { thread_id: "conv-1", include_new_part: true })
      : await handleSearch(store, clock, { query: "budget", include_new_part: true })) as unknown as AnyMsg;
    expect(r).toHaveProperty("bodyBudgetExhausted", true);
  });
});

describe("tombstones (D retention option C): body without body_html uses the text path", () => {
  it("get_thread (include_removed default true) strips a Dutch header block on an archived tombstone", async () => {
    const [m] = await threadMsgs(storeWith([tomb("g1")]), { include_new_part: true });
    expect(m).toMatchObject({
      location: "archive",
      newPart: "Lorem budget tombstone answer.",
      newPartStatus: "stripped",
    });
  });

  it("search with include_removed: true strips an English header block on a tombstone", async () => {
    const body = "Lorem budget tombstone answer.\n\nFrom: Sender Two\nSent: Monday 1 January 2026\nIpsum quoted.";
    const [m] = await searchMsgs(storeWith([tomb("g2", { body })]), {
      include_new_part: true,
      include_removed: true,
    });
    expect(m).toMatchObject({ newPart: "Lorem budget tombstone answer.", newPartStatus: "stripped" });
  });
});

describe("search include_new_part only touches message hits", () => {
  it("unified search keeps hit keys and puts newPart under hits[].message", async () => {
    const r = await handleSearch(storeWith([mail("m1")]), clock, {
      query: "budget",
      kinds: ["message", "transcript"],
      include_new_part: true,
    });
    const hit = r.hits[0] as unknown as AnyMsg;
    expect(Object.keys(hit).sort()).toEqual(["kind", "message", "rank", "snippet"]);
    expect(hit.message).toHaveProperty("newPart", "Lorem budget reply.");
  });

  it("transcript-only search ignores include_new_part", async () => {
    const r = await handleSearch(storeWith([mail("m1")]), clock, {
      query: "budget",
      kinds: ["transcript"],
      include_new_part: true,
    });
    expect(r.count).toBe(0);
  });

  it("snippet is unchanged when include_new_part is true", async () => {
    const store = storeWith([mail("m1")]);
    const plain = await handleSearch(store, clock, { query: "budget" });
    const withNew = await handleSearch(store, clock, { query: "budget", include_new_part: true });
    expect(withNew.hits[0]!.snippet).toBe(plain.hits[0]!.snippet);
    const t1 = await threadMsgs(store);
    const t2 = await threadMsgs(store, { include_new_part: true });
    expect(t2[0]!.snippet).toBe(t1[0]!.snippet);
  });
});

describe("tool schemas and descriptions document include_new_part", () => {
  it.each([
    ["get_thread", GET_THREAD_TOOL],
    ["search", SEARCH_TOOL],
  ] as const)("%s has a boolean include_new_part and the newPart field description", (_n, tool) => {
    const props = tool.inputSchema.properties as Record<string, { type: string; description: string }>;
    expect(props.include_new_part?.type).toBe("boolean");
    expect(props.include_new_part?.description).toMatch(/Default false/);
    for (const s of ["`newPart`", "`newPartStatus`", "no_quote_found", "undetermined", "not computed"]) {
      expect(tool.description).toContain(s);
    }
  });
});

describe.each([
  ["get_thread", threadMsgs, (s: InMemoryMessageStore, x: AnyMsg) => handleGetThread(s, clock, { thread_id: "conv-1", ...x })],
  ["search", searchMsgs, (s: InMemoryMessageStore, x: AnyMsg) => handleSearch(s, clock, { query: "budget", ...x })],
] as const)("%s budget flags and truncation", (_name, read, call) => {
  const noText = mail("empty", { body: undefined, bodyHtml: undefined, threadName: "RE: Budget review" });

  it("a message without any text does not set bodyBudgetExhausted (include_body or include_new_part)", async () => {
    const store = storeWith([noText, mail("m1")]);
    for (const extra of [{ include_body: true }, { include_new_part: true }, { include_body: true, include_new_part: true }]) {
      const r = (await call(store, extra)) as unknown as AnyMsg;
      expect(r).not.toHaveProperty("bodyBudgetExhausted");
    }
  });

  it("a long body carries bodyTruncated, a short one does not", async () => {
    const long = mail("long", { body: "budget " + "w".repeat(60_000), bodyHtml: undefined });
    const msgs = await read(storeWith([long, mail("m1")]), { include_body: true });
    const byId = Object.fromEntries(msgs.map((m) => [m.id, m]));
    expect(byId[long.id]).toHaveProperty("bodyTruncated", true);
    expect(byId[mail("m1").id]).not.toHaveProperty("bodyTruncated");
  });
});
