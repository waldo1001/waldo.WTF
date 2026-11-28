// Jarvis E: newPart (only the new part of a mail) in get_thread and search.
// Synthetic fixtures only: invented names, example.test addresses, lorem text.
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../testing/fake-clock.js";
import { InMemoryMessageStore } from "../../testing/in-memory-message-store.js";
import type { Message } from "../../store/types.js";
import { handleSearch } from "./search.js";
import { handleGetThread } from "./get-thread.js";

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
