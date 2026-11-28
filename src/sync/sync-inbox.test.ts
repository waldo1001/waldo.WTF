import { describe, it, expect } from "vitest";
import { syncInbox, DEFAULT_INBOX_DELTA_ENDPOINT } from "./sync-inbox.js";
import { FakeAuthClient } from "../testing/fake-auth-client.js";
import { FakeGraphClient } from "../testing/fake-graph-client.js";
import { InMemoryMessageStore } from "../testing/in-memory-message-store.js";
import { FakeClock } from "../testing/fake-clock.js";
import type { Account, AccessToken } from "../auth/types.js";
import type { GraphMessage, GraphDeltaResponse } from "../sources/graph.js";
import {
  TokenExpiredError,
  DeltaTokenInvalidError,
} from "../sources/graph.js";

const account: Account = {
  username: "alice@example.invalid",
  homeAccountId: "home-alice",
  tenantId: "tenant-alice",
};

const accessToken: AccessToken = {
  token: "graph-tok",
  expiresOn: new Date("2026-04-13T11:00:00Z"),
  account,
};

const authWithToken = () =>
  new FakeAuthClient({
    accounts: [account],
    tokens: new Map([[account.homeAccountId, accessToken]]),
  });

const makeGraphMessage = (overrides: Partial<GraphMessage> = {}): GraphMessage => ({
  id: "msg-1",
  receivedDateTime: "2026-04-13T10:00:00Z",
  subject: "hello",
  conversationId: "conv-1",
  from: { emailAddress: { name: "Alice", address: "alice@example.invalid" } },
  body: { contentType: "text", content: "body text" },
  ...overrides,
});

const okResponse = (r: Partial<GraphDeltaResponse>): GraphDeltaResponse => ({
  value: [],
  ...r,
});

describe("syncInbox", () => {
  it("on first run, starts at default endpoint, upserts one message, stores deltaLink, returns {added:1, removed:0}", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [makeGraphMessage({ id: "msg-1" })],
            "@odata.deltaLink": "https://graph/delta?token=d1",
          }),
        },
      ],
    });
    const auth = authWithToken();

    const result = await syncInbox({ account, auth, graph, store, clock });

    expect(result).toEqual({ added: 1, removed: 0 });
    expect(graph.calls[0]?.url).toBe(DEFAULT_INBOX_DELTA_ENDPOINT);
    expect(graph.calls[0]?.token).toBe("graph-tok");
    const state = await store.getSyncState(account.username, "outlook");
    expect(state?.deltaToken).toBe("https://graph/delta?token=d1");
    expect(state?.lastSyncAt?.toISOString()).toBe("2026-04-13T12:00:00.000Z");
  });

  it("on subsequent run, starts from stored deltaToken instead of default endpoint", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        syncState: [
          {
            account: account.username,
            source: "outlook",
            deltaToken: "https://graph/delta?token=prev",
            lastSyncAt: new Date("2026-04-13T11:00:00Z"),
          },
        ],
      },
    });
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [],
            "@odata.deltaLink": "https://graph/delta?token=next",
          }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock });

    expect(graph.calls[0]?.url).toBe("https://graph/delta?token=prev");
  });

  it("follows @odata.nextLink across pages and stores final deltaLink", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [makeGraphMessage({ id: "msg-1" })],
            "@odata.nextLink": "https://graph/delta?skiptoken=abc",
          }),
        },
        {
          kind: "ok",
          response: okResponse({
            value: [makeGraphMessage({ id: "msg-2" })],
            "@odata.deltaLink": "https://graph/delta?token=final",
          }),
        },
      ],
    });
    const auth = authWithToken();

    const result = await syncInbox({ account, auth, graph, store, clock });

    expect(result.added).toBe(2);
    expect(graph.calls).toHaveLength(2);
    expect(graph.calls[1]?.url).toBe("https://graph/delta?skiptoken=abc");
    const state = await store.getSyncState(account.username, "outlook");
    expect(state?.deltaToken).toBe("https://graph/delta?token=final");
  });

  it("routes @removed messages to the removal path (tombstone), not upsertMessages (Jarvis D: was deleteMessages)", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        messages: [
          {
            id: `outlook:${account.username}:to-remove`,
            source: "outlook",
            account: account.username,
            nativeId: "to-remove",
            sentAt: new Date("2026-04-12T09:00:00Z"),
            importedAt: new Date("2026-04-12T10:00:00Z"),
          },
        ],
      },
    });
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [
              {
                id: "to-remove",
                receivedDateTime: "2026-04-12T09:00:00Z",
                subject: null,
                "@removed": { reason: "deleted" },
              },
            ],
            "@odata.deltaLink": "https://graph/delta?token=d1",
          }),
        },
      ],
    });
    const auth = authWithToken();

    const result = await syncInbox({ account, auth, graph, store, clock });

    expect(result).toEqual({ added: 0, removed: 1 });
    const tombstoneCalls = store.calls.filter((c) => c.method === "tombstoneMessage");
    const upsertCalls = store.calls.filter(
      (c) => c.method === "upsertMessages" && c.messages.length > 0,
    );
    expect(tombstoneCalls).toHaveLength(1);
    expect(store.calls.filter((c) => c.method === "deleteMessages")).toHaveLength(0);
    expect(upsertCalls).toHaveLength(0);
  });

  it("parses receivedDateTime into sentAt and stamps importedAt from clock", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:34:56Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [
              makeGraphMessage({
                id: "msg-ts",
                receivedDateTime: "2026-04-10T07:08:09Z",
              }),
            ],
            "@odata.deltaLink": "d",
          }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock });

    const upserted = store.calls
      .flatMap((c) => (c.method === "upsertMessages" ? c.messages : []))
      .find((m) => m.nativeId === "msg-ts");
    expect(upserted?.sentAt.toISOString()).toBe("2026-04-10T07:08:09.000Z");
    expect(upserted?.importedAt.toISOString()).toBe("2026-04-13T12:34:56.000Z");
  });

  it("propagates TokenExpiredError without updating syncState", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [{ kind: "error", error: new TokenExpiredError("401") }],
    });
    const auth = authWithToken();

    await expect(
      syncInbox({ account, auth, graph, store, clock }),
    ).rejects.toBeInstanceOf(TokenExpiredError);

    expect(
      store.calls.some((c) => c.method === "setSyncState"),
    ).toBe(false);
  });

  it("propagates DeltaTokenInvalidError without updating syncState", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        syncState: [
          {
            account: account.username,
            source: "outlook",
            deltaToken: "https://graph/delta?token=stale",
          },
        ],
      },
    });
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [{ kind: "error", error: new DeltaTokenInvalidError("410") }],
    });
    const auth = authWithToken();

    await expect(
      syncInbox({ account, auth, graph, store, clock }),
    ).rejects.toBeInstanceOf(DeltaTokenInvalidError);

    const state = await store.getSyncState(account.username, "outlook");
    expect(state?.deltaToken).toBe("https://graph/delta?token=stale");
  });

  it("maps Graph from/body onto senderName, senderEmail, body, bodyHtml", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [
              makeGraphMessage({
                id: "msg-text",
                from: {
                  emailAddress: { name: "Bob", address: "bob@example.invalid" },
                },
                body: { contentType: "text", content: "plain content" },
              }),
              makeGraphMessage({
                id: "msg-html",
                from: {
                  emailAddress: { name: "Carol", address: "carol@example.invalid" },
                },
                body: { contentType: "html", content: "<p>rich</p>" },
              }),
            ],
            "@odata.deltaLink": "d",
          }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock });

    const upserted = store.calls
      .flatMap((c) => (c.method === "upsertMessages" ? c.messages : []));
    const text = upserted.find((m) => m.nativeId === "msg-text");
    const html = upserted.find((m) => m.nativeId === "msg-html");
    expect(text?.senderName).toBe("Bob");
    expect(text?.senderEmail).toBe("bob@example.invalid");
    expect(text?.body).toBe("plain content");
    expect(text?.bodyHtml).toBeUndefined();
    expect(html?.senderName).toBe("Carol");
    expect(html?.bodyHtml).toBe("<p>rich</p>");
    expect(html?.body).toBe("rich");
  });

  it("maps html-body messages to both bodyHtml and stripped body", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [
              makeGraphMessage({
                id: "msg-rich",
                from: {
                  emailAddress: { name: "Dave", address: "dave@example.invalid" },
                },
                body: {
                  contentType: "html",
                  content:
                    "<html><head><style>p{}</style></head><body><p>Hi Waldo,</p><p>Sponsor list?</p></body></html>",
                },
              }),
            ],
            "@odata.deltaLink": "d",
          }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock });

    const upserted = store.calls.flatMap((c) =>
      c.method === "upsertMessages" ? c.messages : [],
    );
    const rich = upserted.find((m) => m.nativeId === "msg-rich");
    expect(rich?.bodyHtml).toContain("<p>Hi Waldo");
    expect(rich?.body).toBe("Hi Waldo,\n\nSponsor list?");
    expect(rich?.body).not.toContain("<");
    expect(rich?.body).not.toContain("{");
  });

  it("persists rawJson as stringified Graph DTO on upsert", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const dto = makeGraphMessage({ id: "msg-raw" });
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [dto],
            "@odata.deltaLink": "d",
          }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock });

    const upserted = store.calls
      .flatMap((c) => (c.method === "upsertMessages" ? c.messages : []))
      .find((m) => m.nativeId === "msg-raw");
    expect(upserted?.rawJson).toBe(JSON.stringify(dto));
  });

  it("persists rawJson even when Graph message lacks from", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const dto: GraphMessage = {
      id: "msg-nofrom",
      receivedDateTime: "2026-04-13T09:00:00Z",
      subject: "no sender",
    };
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [dto],
            "@odata.deltaLink": "d",
          }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock });

    const upserted = store.calls
      .flatMap((c) => (c.method === "upsertMessages" ? c.messages : []))
      .find((m) => m.nativeId === "msg-nofrom");
    expect(upserted?.rawJson).toBe(JSON.stringify(dto));
  });

  it("first delta call with backfillDays composes a receivedDateTime filter from clock.now() minus N days", async () => {
    const store = new InMemoryMessageStore();
    const now = new Date("2026-04-13T12:00:00Z");
    const clock = new FakeClock(now);
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({ value: [], "@odata.deltaLink": "d" }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock, backfillDays: 30 });

    const expectedIso = new Date(
      now.getTime() - 30 * 86_400_000,
    ).toISOString();
    const expectedUrl =
      `${DEFAULT_INBOX_DELTA_ENDPOINT}?$filter=` +
      encodeURIComponent(`receivedDateTime ge ${expectedIso}`);
    expect(graph.calls[0]?.url).toBe(expectedUrl);
    // Sanity: encoded colons and no raw spaces in the query
    expect(graph.calls[0]?.url).toContain("%3A");
    expect(graph.calls[0]?.url).not.toContain(" ");
  });

  it("first delta call without backfillDays uses the unfiltered default endpoint", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({ value: [], "@odata.deltaLink": "d" }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock });

    expect(graph.calls[0]?.url).toBe(DEFAULT_INBOX_DELTA_ENDPOINT);
  });

  it("subsequent delta call uses stored deltaLink and ignores backfillDays", async () => {
    const store = new InMemoryMessageStore({
      seed: {
        syncState: [
          {
            account: account.username,
            source: "outlook",
            deltaToken: "https://graph/delta?token=prev",
            lastSyncAt: new Date("2026-04-13T11:00:00Z"),
          },
        ],
      },
    });
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({ value: [], "@odata.deltaLink": "d" }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock, backfillDays: 30 });

    expect(graph.calls[0]?.url).toBe("https://graph/delta?token=prev");
    expect(graph.calls[0]?.url).not.toContain("$filter");
  });

  it("populates threadId/threadName from conversationId+subject", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [
              makeGraphMessage({
                id: "msg-thread",
                subject: "Weekend planning",
                conversationId: "AAQkAD-conv-abc",
              }),
            ],
            "@odata.deltaLink": "d",
          }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock });

    const upserted = store.calls
      .flatMap((c) => (c.method === "upsertMessages" ? c.messages : []))
      .find((m) => m.nativeId === "msg-thread");
    expect(upserted?.threadId).toBe("AAQkAD-conv-abc");
    expect(upserted?.threadName).toBe("Weekend planning");
  });

  it("omits threadId when conversationId is missing", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [
              makeGraphMessage({
                id: "msg-no-conv",
                conversationId: undefined,
              }),
            ],
            "@odata.deltaLink": "d",
          }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock });

    const upserted = store.calls
      .flatMap((c) => (c.method === "upsertMessages" ? c.messages : []))
      .find((m) => m.nativeId === "msg-no-conv");
    expect(upserted).toBeDefined();
    expect(upserted?.threadId).toBeUndefined();
    expect("threadId" in (upserted as object)).toBe(false);
  });

  it("omits threadName when subject is null", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [
              makeGraphMessage({
                id: "msg-null-subject",
                subject: null,
                conversationId: "conv-x",
              }),
            ],
            "@odata.deltaLink": "d",
          }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock });

    const upserted = store.calls
      .flatMap((c) => (c.method === "upsertMessages" ? c.messages : []))
      .find((m) => m.nativeId === "msg-null-subject");
    expect(upserted?.threadId).toBe("conv-x");
    expect(upserted?.threadName).toBeUndefined();
    expect("threadName" in (upserted as object)).toBe(false);
  });

  it("two synced messages with same conversationId are retrievable as a thread", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [
              makeGraphMessage({
                id: "msg-a",
                receivedDateTime: "2026-04-13T09:00:00Z",
                conversationId: "conv-shared",
                subject: "Topic",
              }),
              makeGraphMessage({
                id: "msg-b",
                receivedDateTime: "2026-04-13T10:00:00Z",
                conversationId: "conv-shared",
                subject: "Re: Topic",
              }),
            ],
            "@odata.deltaLink": "d",
          }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock });

    const thread = await store.getThread({ threadId: "conv-shared" });
    expect(thread.map((m) => m.nativeId)).toEqual(["msg-a", "msg-b"]);
    expect(thread[0]?.threadName).toBe("Topic");
  });

  it("does not upsert rawJson for @removed entries", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [
              {
                id: "gone",
                receivedDateTime: "2026-04-12T09:00:00Z",
                subject: null,
                "@removed": { reason: "deleted" },
              },
            ],
            "@odata.deltaLink": "d",
          }),
        },
      ],
    });
    const auth = authWithToken();

    await syncInbox({ account, auth, graph, store, clock });

    const upsertedRows = store.calls.flatMap((c) =>
      c.method === "upsertMessages" ? c.messages : [],
    );
    expect(upsertedRows).toHaveLength(0);
  });

  it("a payload without receivedDateTime is a partial state change: no row is created for an unknown id (Jarvis D: was a stub with sentAt = importedAt)", async () => {
    const store = new InMemoryMessageStore();
    const clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));
    const graph = new FakeGraphClient({
      steps: [
        {
          kind: "ok",
          response: okResponse({
            value: [
              makeGraphMessage({
                id: "no-date",
                receivedDateTime: undefined as unknown as string,
              }),
            ],
            "@odata.deltaLink": "https://graph/delta?token=d1",
          }),
        },
      ],
    });
    const auth = authWithToken();

    const result = await syncInbox({ account, auth, graph, store, clock });

    expect(result.added).toBe(0);
    const upserted = store.calls.flatMap((c) =>
      c.method === "upsertMessages" ? c.messages : [],
    );
    expect(upserted).toHaveLength(0);
    expect(await store.getMessage(`outlook:${account.username}:no-date`)).toBeNull();
  });
});

describe("syncInbox recipients + owner flag (Jarvis A)", () => {
  const runOne = async (g: GraphMessage) => {
    const store = new InMemoryMessageStore();
    const graph = new FakeGraphClient({
      steps: [{ kind: "ok", response: okResponse({ value: [g], "@odata.deltaLink": "d" }) }],
    });
    await syncInbox({
      account,
      auth: authWithToken(),
      graph,
      store,
      clock: new FakeClock(new Date("2026-04-13T12:00:00Z")),
    });
    const [m] = (
      await store.getRecentMessages({ since: new Date(0), limit: 5, includeMuted: true })
    ).messages;
    return m;
  };

  it("sync-inbox maps to/cc/bcc recipients", async () => {
    const m = await runOne(
      makeGraphMessage({
        from: { emailAddress: { name: "Bob Example", address: "bob@example.invalid" } },
        toRecipients: [{ emailAddress: { name: "Alice", address: "alice@example.invalid" } }],
        ccRecipients: [{ emailAddress: { name: "", address: "carol@example.invalid" } }],
        bccRecipients: [],
      }),
    );
    expect(m?.recipients).toEqual({
      to: [{ name: "Alice", email: "alice@example.invalid" }],
      cc: [{ email: "carol@example.invalid" }],
      bcc: [],
    });
  });

  it("sync-inbox byOwner is false for another sender and true when the sender is the account username", async () => {
    const other = await runOne(
      makeGraphMessage({ from: { emailAddress: { name: "Bob", address: "bob@example.invalid" } } }),
    );
    expect(other?.byOwner).toBe(false);
    expect(other?.fromMe).toBeUndefined();
    const self = await runOne(
      makeGraphMessage({ from: { emailAddress: { name: "Alice", address: "ALICE@example.invalid" } } }),
    );
    expect(self).toMatchObject({ byOwner: true, fromMe: true });
  });

  it("sync-inbox creates no row for a minimal state-change payload of an unknown mail (Jarvis D: was a stub without recipients/byOwner)", async () => {
    const minimal = { id: "msg-min", receivedDateTime: undefined, subject: null } as unknown as GraphMessage;
    const m = await runOne(minimal);
    expect(m).toBeUndefined();
  });
});

describe("syncInbox mail state (Jarvis D)", () => {
  const NOW = new Date("2026-04-13T12:00:00Z");
  const ID = (n: string) => `outlook:${account.username}:${n}`;
  const folders = {
    inbox: "f-in",
    sentitems: "f-sent",
    archive: "f-arch",
    deleteditems: "f-del",
    junkemail: "f-junk",
  };

  const full = (id: string, extra: Partial<GraphMessage> = {}): GraphMessage =>
    makeGraphMessage({
      id,
      parentFolderId: "f-in",
      isRead: false,
      flag: { flagStatus: "notFlagged" },
      importance: "normal",
      categories: [],
      internetMessageId: `<${id}@example.invalid>`,
      toRecipients: [{ emailAddress: { name: "Owner", address: "alice@example.invalid" } }],
      from: { emailAddress: { name: "Bob", address: "bob@example.invalid" } },
      body: { contentType: "html", content: "<p>hello world</p>" },
      ...extra,
    });

  const removed = (id: string): GraphMessage =>
    ({ id, "@removed": { reason: "deleted" } }) as unknown as GraphMessage;

  const partial = (id: string, extra: Record<string, unknown>): GraphMessage =>
    ({ "@odata.type": "#microsoft.graph.message", id, parentFolderId: "f-in", ...extra }) as unknown as GraphMessage;

  interface Run {
    store?: InMemoryMessageStore;
    pages: GraphMessage[][];
    graph?: Partial<ConstructorParameters<typeof FakeGraphClient>[0]>;
    deps?: Partial<Parameters<typeof syncInbox>[0]>;
  }

  const run = async ({ store = new InMemoryMessageStore(), pages, graph = {}, deps = {} }: Run) => {
    const g = new FakeGraphClient({
      steps: pages.map((value, i) => ({
        kind: "ok" as const,
        response: okResponse({ value, "@odata.deltaLink": `d${i}` }),
      })),
      wellKnownFolders: folders,
      ...graph,
    });
    const logs: string[] = [];
    const logger = { info: (m: string) => logs.push(m), error: (m: string) => logs.push(m) };
    const results = [];
    for (let i = 0; i < pages.length; i++) {
      results.push(
        await syncInbox({
          account,
          auth: authWithToken(),
          graph: g,
          store,
          clock: new FakeClock(NOW),
          logger,
          ...deps,
        }),
      );
    }
    return { store, graph: g, logs, results };
  };

  it("a full payload stores isRead, flagStatus, importance, categories and location inbox", async () => {
    const { store } = await run({
      pages: [[full("m1", { isRead: true, flag: { flagStatus: "flagged" }, importance: "high", categories: ["Blue category"] })]],
    });
    expect(await store.getMessage(ID("m1"))).toMatchObject({
      isRead: true,
      flagStatus: "flagged",
      importance: "high",
      categories: ["Blue category"],
      location: "inbox",
    });
  });

  it("a later full payload updates the state (kept current) and counts as one changed row", async () => {
    const { store, results } = await run({
      pages: [[full("m1")], [full("m1", { isRead: true, flag: { flagStatus: "complete" } })]],
    });
    expect(await store.getMessage(ID("m1"))).toMatchObject({ isRead: true, flagStatus: "complete" });
    expect(results[1]).toEqual({ added: 1, removed: 0 });
    expect(store.calls.some((c) => c.method === "patchMessageState")).toBe(false);
  });

  it("a partial {id, parentFolderId, isRead} keeps body, sender, thread, sentAt, recipients, byOwner and sets isRead", async () => {
    const { store, results } = await run({
      pages: [[full("m1")], [partial("m1", { isRead: true })]],
    });
    const m = await store.getMessage(ID("m1"));
    expect(m).toMatchObject({
      isRead: true,
      flagStatus: "notFlagged",
      body: "hello world",
      bodyHtml: "<p>hello world</p>",
      senderName: "Bob",
      senderEmail: "bob@example.invalid",
      threadId: "conv-1",
      threadName: "hello",
      recipients: { to: [{ name: "Owner", email: "alice@example.invalid" }], cc: [], bcc: [] },
      byOwner: false,
      location: "inbox",
    });
    expect(m?.sentAt.toISOString()).toBe("2026-04-13T10:00:00.000Z");
    expect(results[1]).toEqual({ added: 1, removed: 0 });
  });

  it("a partial with only a flag updates flagStatus and leaves isRead", async () => {
    const { store } = await run({
      pages: [[full("m1", { isRead: true })], [partial("m1", { flag: { flagStatus: "flagged" } })]],
    });
    expect(await store.getMessage(ID("m1"))).toMatchObject({ isRead: true, flagStatus: "flagged" });
  });

  it("a partial for an unknown id inserts nothing", async () => {
    const { store, results } = await run({ pages: [[partial("ghost", { isRead: true })]] });
    expect(await store.getMessage(ID("ghost"))).toBeNull();
    expect(results[0]).toEqual({ added: 0, removed: 0 });
  });

  it("removal with a hit in the archive folder -> slim tombstone: location archive, locationChangedAt, plain body kept, bodyHtml dropped, state from the lookup", async () => {
    const { store, results } = await run({
      pages: [[full("m1")], [removed("m1")]],
      graph: {
        byInternetMessageId: {
          "<m1@example.invalid>": [
            { id: "new-id", parentFolderId: "f-arch", isRead: true, flag: { flagStatus: "complete" } },
          ],
        },
      },
    });
    const m = await store.getMessage(ID("m1"));
    expect(m).toMatchObject({
      location: "archive",
      locationChangedAt: NOW,
      body: "hello world",
      threadId: "conv-1",
      isRead: true,
      flagStatus: "complete",
      recipients: { to: [{ name: "Owner", email: "alice@example.invalid" }], cc: [], bcc: [] },
    });
    expect(m?.bodyHtml).toBeUndefined();
    expect(JSON.parse(m!.rawJson!).body).toBeUndefined();
    expect(results[1]).toEqual({ added: 0, removed: 1 });
  });

  it("removal: no hit -> deleted; deleteditems -> deletedItems; junkemail -> junk; custom folder -> otherFolder", async () => {
    const { store } = await run({
      pages: [[full("a"), full("b"), full("c"), full("d")], [removed("a"), removed("b"), removed("c"), removed("d")]],
      graph: {
        byInternetMessageId: {
          "<b@example.invalid>": [{ id: "x", parentFolderId: "f-del" }],
          "<c@example.invalid>": [{ id: "y", parentFolderId: "f-junk" }],
          "<d@example.invalid>": [{ id: "z", parentFolderId: "f-custom" }],
        },
      },
    });
    const loc = async (n: string) => (await store.getMessage(ID(n)))?.location;
    expect(await loc("a")).toBe("deleted");
    expect(await loc("b")).toBe("deletedItems");
    expect(await loc("c")).toBe("junk");
    expect(await loc("d")).toBe("otherFolder");
  });

  it("removal: a hit in the other synced folder is another copy, so the inbox mail counts as deleted", async () => {
    const { store } = await run({
      pages: [[full("m1")], [removed("m1")]],
      graph: { byInternetMessageId: { "<m1@example.invalid>": [{ id: "s", parentFolderId: "f-sent" }] } },
    });
    expect((await store.getMessage(ID("m1")))?.location).toBe("deleted");
  });

  it("removal: a hit back in the Inbox (moved out and in) deletes the old-id row; the new id arrives in the delta", async () => {
    const { store, results, logs } = await run({
      pages: [[full("m1")], [removed("m1")]],
      graph: { byInternetMessageId: { "<m1@example.invalid>": [{ id: "new", parentFolderId: "f-in" }] } },
    });
    expect(await store.getMessage(ID("m1"))).toBeNull();
    expect(results[1]?.removed).toBe(1);
    expect(logs).toEqual(["outlook sync removals: folder=inbox removed=1 resolved=1 unresolved=0"]);
  });

  it("removal: a lookup error or a row without internetMessageId -> removed, and the tick succeeds", async () => {
    const { store, results } = await run({
      pages: [[full("m1"), full("m2", { internetMessageId: undefined })], [removed("m1"), removed("m2")]],
      graph: { byInternetMessageId: { "<m1@example.invalid>": new Error("graph down") } },
    });
    expect((await store.getMessage(ID("m1")))?.location).toBe("removed");
    expect((await store.getMessage(ID("m2")))?.location).toBe("removed");
    expect(results[1]?.removed).toBe(2);
  });

  it("removal of an id the lake never stored does nothing", async () => {
    const { graph, results } = await run({ pages: [[removed("ghost")]] });
    expect(graph.lookups).toEqual([]);
    expect(results[0]).toEqual({ added: 0, removed: 0 });
  });

  it("caps the location lookups per tick; the rest become removed", async () => {
    const { store, graph } = await run({
      pages: [[full("a"), full("b"), full("c")], [removed("a"), removed("b"), removed("c")]],
      graph: {
        byInternetMessageId: {
          "<a@example.invalid>": [{ id: "1", parentFolderId: "f-arch" }],
          "<b@example.invalid>": [{ id: "2", parentFolderId: "f-arch" }],
          "<c@example.invalid>": [{ id: "3", parentFolderId: "f-arch" }],
        },
      },
      deps: { maxLocationLookups: 2 },
    });
    expect(graph.lookups.filter((l) => l.method === "findMessagesByInternetMessageId")).toHaveLength(2);
    const locs = await Promise.all(["a", "b", "c"].map(async (n) => (await store.getMessage(ID(n)))?.location));
    expect(locs).toEqual(["archive", "archive", "removed"]);
  });

  it("the default lookup cap is 100", async () => {
    const { MAX_LOCATION_LOOKUPS_PER_TICK } = await import("./outlook-mail-state.js");
    expect(MAX_LOCATION_LOOKUPS_PER_TICK).toBe(100);
  });

  it("logs one removed-count line per tick when removed > 0: counts only, no ids or subjects", async () => {
    const { logs } = await run({
      pages: [[full("m1"), full("m2")], [removed("m1"), removed("m2")]],
      graph: { byInternetMessageId: { "<m1@example.invalid>": [{ id: "x", parentFolderId: "f-arch" }] } },
    });
    expect(logs).toEqual(["outlook sync removals: folder=inbox removed=2 resolved=2 unresolved=0"]);
    expect(logs.join("\n")).not.toMatch(/m1|m2|hello|example/);
  });

  it("logs unresolved removals separately", async () => {
    const { logs } = await run({
      pages: [[full("m1")], [removed("m1")]],
      graph: { byInternetMessageId: { "<m1@example.invalid>": new Error("x") } },
    });
    expect(logs).toEqual(["outlook sync removals: folder=inbox removed=1 resolved=0 unresolved=1"]);
  });

  it("logs nothing when nothing was removed", async () => {
    const { logs } = await run({ pages: [[full("m1")]] });
    expect(logs).toEqual([]);
  });

  describe("stub heal", () => {
    const stubRaw = JSON.stringify({ "@odata.type": "#microsoft.graph.message", id: "s1", parentFolderId: "f-in", isRead: true });
    const stub = (n: string) => ({
      id: ID(n),
      source: "outlook" as const,
      account: account.username,
      nativeId: n,
      sentAt: NOW,
      importedAt: new Date(NOW.getTime() - Number(n.replace(/\D/g, "") || 0)),
      rawJson: stubRaw,
      isRead: true,
      location: "inbox" as const,
    });

    it("refetches a stub by id and restores body, sender, thread, sentAt, recipients and the owner flag", async () => {
      const store = new InMemoryMessageStore({ seed: { messages: [stub("s1")] } });
      const { graph, logs } = await run({
        store,
        pages: [[]],
        graph: { messages: { s1: full("s1", { isRead: true }) } },
      });
      expect(graph.lookups).toContainEqual({ method: "getMessage", arg: "s1", token: "graph-tok" });
      const m = await store.getMessage(ID("s1"));
      expect(m).toMatchObject({
        body: "hello world",
        senderEmail: "bob@example.invalid",
        threadId: "conv-1",
        threadName: "hello",
        byOwner: false,
        isRead: true,
        location: "inbox",
        recipients: { to: [{ name: "Owner", email: "alice@example.invalid" }], cc: [], bcc: [] },
      });
      expect(m?.sentAt.toISOString()).toBe("2026-04-13T10:00:00.000Z");
      expect(logs).toEqual(["outlook stub heal: healed=1 gone=0 failed=0"]);
    });

    it("refetches at most stubHealPerTick stubs per tick (default 20)", async () => {
      const { STUB_HEAL_PER_TICK } = await import("./outlook-mail-state.js");
      expect(STUB_HEAL_PER_TICK).toBe(20);
      const store = new InMemoryMessageStore({ seed: { messages: [stub("s1"), stub("s2"), stub("s3")] } });
      const { graph } = await run({ store, pages: [[]], deps: { stubHealPerTick: 2 } });
      expect(graph.lookups.filter((l) => l.method === "getMessage")).toHaveLength(2);
    });

    it("a stub Graph no longer knows (404) becomes a removed tombstone and is not retried", async () => {
      const store = new InMemoryMessageStore({ seed: { messages: [stub("s1")] } });
      const { graph, logs } = await run({ store, pages: [[], []] });
      expect((await store.getMessage(ID("s1")))?.location).toBe("removed");
      expect(graph.lookups.filter((l) => l.method === "getMessage")).toHaveLength(1);
      expect(logs).toEqual(["outlook stub heal: healed=0 gone=1 failed=0"]);
    });

    it("a transient error leaves the stub for the next tick and does not fail the sync", async () => {
      const store = new InMemoryMessageStore({ seed: { messages: [stub("s1")] } });
      const { results, logs } = await run({
        store,
        pages: [[]],
        graph: { messages: { s1: new Error("throttled") } },
      });
      expect(results[0]).toEqual({ added: 0, removed: 0 });
      expect((await store.getMessage(ID("s1")))?.location).toBe("inbox");
      expect(await store.listOutlookStubs(account.username, 5)).toHaveLength(1);
      expect(logs).toEqual(["outlook stub heal: healed=0 gone=0 failed=1"]);
    });

    it("heals without a logger (logging is optional)", async () => {
      const store = new InMemoryMessageStore({ seed: { messages: [stub("s1")] } });
      const graph = new FakeGraphClient({
        steps: [{ kind: "ok", response: okResponse({ value: [], "@odata.deltaLink": "d" }) }],
        messages: { s1: full("s1") },
      });
      await syncInbox({ account, auth: authWithToken(), graph, store, clock: new FakeClock(NOW) });
      expect((await store.getMessage(ID("s1")))?.body).toBe("hello world");
    });

    it("a refetch that still has no full payload counts as failed and stays a stub", async () => {
      const store = new InMemoryMessageStore({ seed: { messages: [stub("s1")] } });
      const { logs } = await run({
        store,
        pages: [[]],
        graph: { messages: { s1: partial("s1", { isRead: true }) } },
      });
      expect(logs).toEqual(["outlook stub heal: healed=0 gone=0 failed=1"]);
    });
  });
});
