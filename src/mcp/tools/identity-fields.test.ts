// Jarvis facts, plan A: recipients, owner flag and Teams sender identity on
// search / get_thread / get_recent_activity. All fields are additive.
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../testing/fake-clock.js";
import { InMemoryMessageStore } from "../../testing/in-memory-message-store.js";
import type { Message } from "../../store/types.js";
import { handleSearch, SEARCH_TOOL } from "./search.js";
import { GET_THREAD_TOOL, handleGetThread } from "./get-thread.js";
import {
  GET_RECENT_ACTIVITY_TOOL,
  handleGetRecentActivity,
  InvalidParamsError,
} from "./get-recent-activity.js";

const NOW = new Date("2026-04-13T12:00:00Z");
const clock = () => new FakeClock(NOW);
const OWNER = "00000000-0000-0000-0000-00000000000a";
const OTHER = "00000000-0000-0000-0000-00000000000b";

const outlookRich: Message = {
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
  body: "identity body text",
  recipients: {
    to: [{ name: "Bob Example", email: "bob@example.test" }],
    cc: [{ email: "carol@example.test" }],
    bcc: [],
  },
  byOwner: false,
};

const teamsOwner: Message = {
  id: "teams:a@example.test:t2",
  source: "teams",
  account: "a@example.test",
  nativeId: "t2",
  threadId: "chat-1",
  senderName: "Owner Example",
  sentAt: new Date("2026-04-13T11:00:00Z"),
  importedAt: new Date("2026-04-13T11:01:00Z"),
  body: "identity owner reply",
  senderId: OWNER,
  senderType: "user",
  byOwner: true,
  fromMe: true,
};

const teamsOther: Message = {
  id: "teams:a@example.test:t1",
  source: "teams",
  account: "a@example.test",
  nativeId: "t1",
  threadId: "chat-1",
  senderName: "Bob Example",
  sentAt: new Date("2026-04-13T09:00:00Z"),
  importedAt: new Date("2026-04-13T09:01:00Z"),
  body: "identity teams question",
  senderId: OTHER,
  senderType: "user",
  byOwner: false,
};

const NEW_KEYS = [
  "toRecipients",
  "ccRecipients",
  "bccRecipients",
  "recipientsTruncated",
  "byOwner",
  "senderId",
  "senderType",
];

const withoutNewKeys = (o: object): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !NEW_KEYS.includes(k)));

const strip = (m: Message): Message => {
  const { recipients: _r, byOwner: _b, senderId: _i, senderType: _t, ...rest } = m;
  return rest;
};

const storeWith = (messages: Message[]) => new InMemoryMessageStore({ seed: { messages } });

describe("new fields are purely additive", () => {
  it("search: with all new data present, the object minus the new keys equals the legacy projection", async () => {
    const rich = await handleSearch(storeWith([outlookRich]), clock(), { query: "identity" });
    const legacy = await handleSearch(storeWith([strip(outlookRich)]), clock(), { query: "identity" });
    expect(withoutNewKeys(rich.hits[0]!.message)).toStrictEqual(legacy.hits[0]!.message);
  });

  it("get_thread: the object minus the new keys equals the legacy projection", async () => {
    const rich = await handleGetThread(storeWith([outlookRich]), clock(), { thread_id: "conv-1" });
    const legacy = await handleGetThread(storeWith([strip(outlookRich)]), clock(), {
      thread_id: "conv-1",
    });
    expect(withoutNewKeys(rich.messages[0]!)).toStrictEqual(legacy.messages[0]);
  });

  it("get_recent_activity: the object minus the new keys equals the legacy projection", async () => {
    const rich = await handleGetRecentActivity(storeWith([outlookRich]), clock(), {
      hours: 24,
      kinds: ["message"],
    });
    const legacy = await handleGetRecentActivity(storeWith([strip(outlookRich)]), clock(), {
      hours: 24,
      kinds: ["message"],
    });
    const r = (rich as { messages: object[] }).messages[0]!;
    const l = (legacy as { messages: object[] }).messages[0]!;
    expect(withoutNewKeys(r)).toStrictEqual(l);
  });
});

describe("search identity fields", () => {
  it("search projects the new fields on legacy and unified message hits", async () => {
    const store = storeWith([outlookRich]);
    const legacy = await handleSearch(store, clock(), { query: "identity" });
    expect(legacy.hits[0]!.message).toMatchObject({
      toRecipients: [{ name: "Bob Example", email: "bob@example.test" }],
      ccRecipients: [{ email: "carol@example.test" }],
      byOwner: false,
    });
    expect("bccRecipients" in legacy.hits[0]!.message).toBe(false);
    const unified = await handleSearch(store, clock(), {
      query: "identity",
      kinds: ["message", "transcript"],
    });
    expect((unified.hits[0] as { message: object }).message).toMatchObject({
      toRecipients: [{ name: "Bob Example", email: "bob@example.test" }],
      byOwner: false,
    });
  });

  it("search accepts by_owner / recipient_email alone (no query) and rejects wrong types / empty string", async () => {
    const store = storeWith([outlookRich, teamsOwner, teamsOther]);
    const owner = await handleSearch(store, clock(), { by_owner: true });
    expect(owner.hits.map((h) => h.message.id)).toEqual([teamsOwner.id]);
    const notOwner = await handleSearch(store, clock(), { by_owner: false });
    expect(notOwner.hits.map((h) => h.message.id).sort()).toEqual(
      [outlookRich.id, teamsOther.id].sort(),
    );
    const rec = await handleSearch(store, clock(), { recipient_email: "BOB@example.test" });
    expect(rec.hits.map((h) => h.message.id)).toEqual([outlookRich.id]);
    await expect(
      handleSearch(store, clock(), { by_owner: "yes" as unknown as boolean }),
    ).rejects.toBeInstanceOf(InvalidParamsError);
    await expect(
      handleSearch(store, clock(), { recipient_email: "  " }),
    ).rejects.toBeInstanceOf(InvalidParamsError);
    await expect(
      handleSearch(store, clock(), { recipient_email: 3 as unknown as string }),
    ).rejects.toBeInstanceOf(InvalidParamsError);
  });

  it("search by_owner + recipient_email + after answers \"owner sent to X after T\"", async () => {
    const sentEarly: Message = {
      ...outlookRich,
      id: "outlook:a@example.test:early",
      nativeId: "early",
      sentAt: new Date("2026-04-10T10:00:00Z"),
      byOwner: true,
      fromMe: true,
    };
    const sentLate: Message = { ...sentEarly, id: "outlook:a@example.test:late", nativeId: "late", sentAt: new Date("2026-04-13T08:00:00Z") };
    const sentElse: Message = {
      ...sentLate,
      id: "outlook:a@example.test:else",
      nativeId: "else",
      recipients: { to: [{ email: "dan@example.test" }], cc: [], bcc: [] },
    };
    const store = storeWith([outlookRich, sentEarly, sentLate, sentElse]);
    const r = await handleSearch(store, clock(), {
      by_owner: true,
      recipient_email: "bob@example.test",
      after: "2026-04-12T00:00:00Z",
    });
    expect(r.hits.map((h) => h.message.id)).toEqual(["outlook:a@example.test:late"]);
  });

  it("search still rejects a call without any of query / sender / owner / recipient filters", async () => {
    await expect(handleSearch(storeWith([]), clock(), {})).rejects.toThrow(
      /query, sender_email, sender_name, by_owner, or recipient_email/,
    );
  });
});

describe("get_thread identity fields", () => {
  it("get_thread projects the new fields", async () => {
    const result = await handleGetThread(storeWith([teamsOther, teamsOwner]), clock(), {
      thread_id: "chat-1",
    });
    expect(result.messages[0]).toMatchObject({ senderId: OTHER, senderType: "user", byOwner: false });
    expect("fromMe" in result.messages[0]!).toBe(false);
    expect(result.messages[1]).toMatchObject({
      senderId: OWNER,
      senderType: "user",
      byOwner: true,
      fromMe: true,
    });
  });
});

describe("get_recent_activity identity fields", () => {
  it("get_recent_activity projects the new fields in legacy and unified shapes", async () => {
    const store = storeWith([outlookRich]);
    const legacy = await handleGetRecentActivity(store, clock(), { hours: 24, kinds: ["message"] });
    expect((legacy as { messages: object[] }).messages[0]).toMatchObject({
      toRecipients: [{ name: "Bob Example", email: "bob@example.test" }],
      ccRecipients: [{ email: "carol@example.test" }],
      byOwner: false,
    });
    const unified = await handleGetRecentActivity(store, clock(), { hours: 24 });
    expect(
      (unified as { items: { message: object }[] }).items[0]!.message,
    ).toMatchObject({ toRecipients: [{ name: "Bob Example", email: "bob@example.test" }], byOwner: false });
  });

  it("get_recent_activity replied becomes true for a Teams thread whose latest row is owner-sent", async () => {
    const result = await handleGetRecentActivity(storeWith([teamsOther, teamsOwner]), clock(), {
      hours: 24,
      kinds: ["message"],
    });
    const messages = (result as { messages: { id: string; replied?: boolean }[] }).messages;
    expect(messages.find((m) => m.id === teamsOther.id)?.replied).toBe(true);
  });
});

describe("tool descriptions", () => {
  it("tool descriptions state absence semantics for byOwner, recipients and senderType", () => {
    for (const tool of [SEARCH_TOOL, GET_THREAD_TOOL, GET_RECENT_ACTIVITY_TOOL]) {
      expect(tool.description).toMatch(/`byOwner`.*Absent = unknown/);
      expect(tool.description).toMatch(/`toRecipients`.*Absent = recipients unknown/);
      expect(tool.description).toMatch(/`senderType`.*Absent = not a Teams message/);
    }
  });

  it("search schema advertises by_owner and recipient_email", () => {
    const props = SEARCH_TOOL.inputSchema.properties as Record<string, { type: string }>;
    expect(props.by_owner?.type).toBe("boolean");
    expect(props.recipient_email?.type).toBe("string");
  });
});
