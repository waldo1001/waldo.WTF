import { describe, expect, it } from "vitest";
import { InMemoryMessageStore } from "../../testing/in-memory-message-store.js";
import type { Message } from "../../store/types.js";
import { teamsSenderFrom } from "../../sync/owner-identity.js";
import {
  EXCLUDE_SYSTEM_EVENTS_DESCRIPTION,
  TEAMS_CONTENT_FIELDS_DESCRIPTION,
  loadTeamsContentContext,
  projectTeamsContent,
} from "./teams-content-projection.js";

// Synthetic ids and names only.
const OWNER = "00000000-0000-0000-0000-00000000000a";
const OTHER = "00000000-0000-0000-0000-00000000000b";
const STRANGER = "00000000-0000-0000-0000-00000000000c";

const reaction = (userId: string, type = "👍") => ({
  reactionType: type,
  displayName: "Like",
  createdDateTime: "2026-04-13T10:30:00Z",
  user: { user: { id: userId, displayName: null } },
});

const teams = (id: string, payload: Record<string, unknown>, over: Partial<Message> = {}): Message => ({
  id,
  source: "teams",
  account: "a@example.test",
  nativeId: id,
  threadId: "chat-1",
  sentAt: new Date("2026-04-13T10:00:00Z"),
  importedAt: new Date("2026-04-13T10:01:00Z"),
  rawJson: JSON.stringify({ id, ...payload }),
  ...over,
});

const seededStore = async (messages: Message[], ownerKnown = true) => {
  const store = new InMemoryMessageStore({ seed: { messages } });
  await store.upsertAccount({ username: "a@example.test", addedAt: new Date("2026-04-01T00:00:00Z") });
  if (ownerKnown) await store.setAccountOwnerObjectId("a@example.test", OWNER);
  return store;
};

describe("projectTeamsContent", () => {
  it("returns attachments, reactions (resolved userName, byOwner) and nothing else for a Teams message", async () => {
    const liked = teams("t1", {
      body: { contentType: "html", content: '<p>x</p><attachment id="f"></attachment>' },
      attachments: [{ id: "f", contentType: "reference", name: "Plan.docx" }],
      reactions: [reaction(OTHER), reaction(OWNER, "❤️"), reaction(STRANGER)],
    });
    const fromOther = teams("t0", { body: { contentType: "text", content: "hi" } }, {
      senderId: OTHER.toUpperCase(),
      senderName: "Bob Example",
      senderType: "user",
    });
    const store = await seededStore([liked, fromOther]);
    const ctx = await loadTeamsContentContext(store, [liked, fromOther]);
    expect(projectTeamsContent(liked, ctx)).toStrictEqual({
      attachments: [{ kind: "file", name: "Plan.docx", contentType: "reference" }],
      reactions: [
        { type: "👍", name: "Like", userId: OTHER, userName: "Bob Example", byOwner: false, at: "2026-04-13T10:30:00Z" },
        { type: "❤️", name: "Like", userId: OWNER, byOwner: true, at: "2026-04-13T10:30:00Z" },
        { type: "👍", name: "Like", userId: STRANGER, byOwner: false, at: "2026-04-13T10:30:00Z" },
      ],
    });
    expect(projectTeamsContent(fromOther, ctx)).toStrictEqual({});
  });

  it("omits byOwner on reactions when the account's owner id is unknown", async () => {
    const liked = teams("t1", { reactions: [reaction(OTHER)] });
    const store = await seededStore([liked], false);
    const ctx = await loadTeamsContentContext(store, [liked]);
    expect(projectTeamsContent(liked, ctx).reactions).toStrictEqual([
      { type: "👍", name: "Like", userId: OTHER, at: "2026-04-13T10:30:00Z" },
    ]);
  });

  it("returns systemEvent for a system event and no attachments", async () => {
    const sys = teams("s1", {
      eventDetail: { "@odata.type": "#microsoft.graph.membersAddedEventMessageDetail" },
      body: { contentType: "html", content: "<systemEventMessage/>" },
    });
    const ctx = await loadTeamsContentContext(await seededStore([sys]), [sys]);
    expect(projectTeamsContent(sys, ctx)).toStrictEqual({ systemEvent: "membersAdded" });
  });

  it("covers teams-channel rows too", async () => {
    const chan = teams("c1", { body: { contentType: "html", content: '<img src="x">' } }, { source: "teams-channel" });
    const ctx = await loadTeamsContentContext(await seededStore([chan]), [chan]);
    expect(projectTeamsContent(chan, ctx)).toStrictEqual({ attachments: [{ kind: "image" }] });
  });

  it("non-Teams messages and Teams rows without a parseable payload never carry the new fields", async () => {
    const mail: Message = {
      ...teams("m1", { attachments: [{ id: "f", contentType: "reference" }], reactions: [reaction(OTHER)] }),
      source: "outlook",
    };
    const noRaw: Message = { ...teams("t2", {}), rawJson: undefined } as Message;
    delete (noRaw as { rawJson?: string }).rawJson;
    const bad = { ...teams("t3", {}), rawJson: "{oops" };
    const store = await seededStore([mail, noRaw, bad]);
    const ctx = await loadTeamsContentContext(store, [mail, noRaw, bad]);
    expect(projectTeamsContent(mail, ctx)).toStrictEqual({});
    expect(projectTeamsContent(noRaw, ctx)).toStrictEqual({});
    expect(projectTeamsContent(bad, ctx)).toStrictEqual({});
  });

  it("only queries the store when a Teams message has reactions", async () => {
    const plain = teams("t1", { body: { contentType: "text", content: "x" } });
    const store = await seededStore([plain]);
    store.calls.length = 0;
    await loadTeamsContentContext(store, [plain, teams("t0", { reactions: [] })]);
    expect(store.calls).toEqual([]);
    const liked = teams("t2", { reactions: [reaction(OTHER)] }, { threadId: "chat-9" });
    const other = teams("t3", { reactions: [reaction(OTHER)] }, { threadId: undefined } as never);
    delete (other as { threadId?: string }).threadId;
    await loadTeamsContentContext(store, [plain, liked, other]);
    expect(store.calls.filter((c) => c.method === "getSenderNamesForThreads")).toEqual([
      { method: "getSenderNamesForThreads", threadIds: ["chat-9"] },
    ]);
  });

  it("a message missing from the context is projected without extras", async () => {
    const liked = teams("t1", { reactions: [reaction(OTHER)] });
    const ctx = await loadTeamsContentContext(await seededStore([]), []);
    expect(projectTeamsContent(liked, ctx)).toStrictEqual({});
  });
});

describe("systemEvent and A's senderType agree (shared rule)", () => {
  const payloads: Record<string, Record<string, unknown>> = {
    userMessage: { from: { user: { id: OTHER, displayName: "Bob Example" } }, eventDetail: null },
    appMessage: { from: { application: { id: "app-1", displayName: "Bot" } } },
    systemEvent: { from: null, eventDetail: { "@odata.type": "#microsoft.graph.callStartedEventMessageDetail" } },
    systemEventNoType: { from: null, eventDetail: {} },
    deletedNoEvent: { from: null, deletedDateTime: "2026-04-13T10:00:00Z" },
  };
  for (const [label, payload] of Object.entries(payloads)) {
    it(`systemEvent is present exactly when senderType is system (${label})`, async () => {
      const m = teams(label, payload);
      const ctx = await loadTeamsContentContext(await seededStore([m]), [m]);
      const isSystem = teamsSenderFrom(payload as never).senderType === "system";
      expect("systemEvent" in projectTeamsContent(m, ctx)).toBe(isSystem);
    });
  }
});

describe("descriptions", () => {
  it("state absence semantics for attachments, reactions, systemEvent and reaction byOwner", () => {
    const d = TEAMS_CONTENT_FIELDS_DESCRIPTION;
    for (const needle of ["`attachments`", "`reactions`", "`systemEvent`", "`byOwner`", "Absent", "not reported", "[image]"]) {
      expect(d).toContain(needle);
    }
    expect(EXCLUDE_SYSTEM_EVENTS_DESCRIPTION).toContain("Default false");
    expect(d.startsWith("Teams content (")).toBe(true);
    expect(d.split("\n")).toHaveLength(5);
  });
});
