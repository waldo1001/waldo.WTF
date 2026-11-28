import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpHttpServer } from "./http-server.js";
import { SqliteMessageStore } from "../store/sqlite-message-store.js";
import { SqliteSteeringStore } from "../store/steering-store.js";
import { FakeClock } from "../testing/fake-clock.js";
import type { Message } from "../store/types.js";

const BEARER = "e2e-bearer-token";

const mkMessage = (
  overrides: Partial<Message> & Pick<Message, "id">,
): Message => ({
  source: "outlook",
  account: "alice@example.test",
  nativeId: `native-${overrides.id}`,
  sentAt: new Date("2026-04-13T11:00:00Z"),
  importedAt: new Date("2026-04-13T11:05:00Z"),
  ...overrides,
});

describe("MCP HTTP server end-to-end (SQLite + SDK client over HTTP)", () => {
  let db: Database.Database;
  let store: SqliteMessageStore;
  let clock: FakeClock;
  let server: Server;
  let baseUrl: string;
  let client: Client;
  let transport: StreamableHTTPClientTransport;

  beforeEach(async () => {
    db = new Database(":memory:");
    const steering = new SqliteSteeringStore(db);
    store = new SqliteMessageStore(db, steering);
    clock = new FakeClock(new Date("2026-04-13T12:00:00Z"));

    await store.upsertMessages([
      mkMessage({
        id: "in-1",
        body: "Quarterly board meeting recap — numbers look great",
        threadName: "Board",
        threadId: "conv-board",
        senderName: "Alice",
        senderEmail: "alice@example.test",
        sentAt: new Date("2026-04-13T10:00:00Z"),
      }),
      mkMessage({
        id: "in-2",
        body: "Lunch plans tomorrow? Pizza at noon.",
        threadName: "Lunch",
        senderName: "Bob",
        senderEmail: "bob@example.test",
        sentAt: new Date("2026-04-13T08:00:00Z"),
      }),
      mkMessage({
        id: "out-of-window",
        body: "ancient message",
        sentAt: new Date("2026-04-11T00:00:00Z"),
      }),
    ]);

    await store.appendSyncLog({
      ts: new Date("2026-04-13T11:55:00Z"),
      account: "alice@example.test",
      source: "outlook",
      status: "ok",
      messagesAdded: 3,
    });
    await store.setSyncState({
      account: "alice@example.test",
      source: "outlook",
      deltaToken: "delta-abc",
      lastSyncAt: new Date("2026-04-13T11:55:00Z"),
    });

    server = createMcpHttpServer({
      bearerToken: BEARER,
      store,
      steering,
      clock,
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/`), {
      requestInit: {
        headers: { Authorization: `Bearer ${BEARER}` },
      },
    });
    client = new Client(
      { name: "waldo-e2e", version: "0.0.0" },
      { capabilities: {} },
    );
    await client.connect(transport);
  });

  afterEach(async () => {
    await client.close();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    db.close();
  });

  const parse = <T>(text: string): T => JSON.parse(text) as T;

  it("lists the v1 MCP tools via SDK transport", async () => {
    const res = await client.listTools();
    const names = res.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "add_steering_rule",
      "diagnose_sync_health",
      "find_events",
      "find_related",
      "get_event",
      "get_event_transcript",
      "get_recent_activity",
      "get_steering",
      "get_sync_status",
      "get_thread",
      "list_accounts",
      "list_threads",
      "remove_steering_rule",
      "search",
      "set_steering_enabled",
    ]);
  });

  it("list_accounts over HTTP returns seeded accounts ordered by addedAt", async () => {
    await store.upsertAccount({
      username: "alice@example.test",
      displayName: "Alice",
      tenantId: "tenant-1",
      addedAt: new Date("2026-04-13T08:00:00Z"),
    });
    await store.upsertAccount({
      username: "bob@example.test",
      addedAt: new Date("2026-04-13T09:00:00Z"),
    });
    const res = await client.callTool({
      name: "list_accounts",
      arguments: {},
    });
    const content = res.content as Array<{ type: string; text: string }>;
    const parsed = parse<{
      count: number;
      accounts: Array<{
        username: string;
        displayName?: string;
        addedAt: string;
        tenantId?: string;
      }>;
    }>(content[0]!.text);
    expect(parsed.count).toBe(2);
    expect(parsed.accounts.map((a) => a.username)).toEqual([
      "alice@example.test",
      "bob@example.test",
    ]);
    expect(parsed.accounts[0]?.displayName).toBe("Alice");
    expect(parsed.accounts[0]?.addedAt).toBe("2026-04-13T08:00:00.000Z");
    expect(parsed.accounts[0]?.tenantId).toBeUndefined();
  });

  it("rejects unauthenticated initialize at the transport boundary", async () => {
    const badTransport = new StreamableHTTPClientTransport(
      new URL(`${baseUrl}/`),
    );
    const badClient = new Client(
      { name: "bad", version: "0.0.0" },
      { capabilities: {} },
    );
    await expect(badClient.connect(badTransport)).rejects.toThrow();
  });

  it("get_recent_activity over HTTP returns in-window messages with no body/rawJson", async () => {
    const res = await client.callTool({
      name: "get_recent_activity",
      arguments: { hours: 24, kinds: ["message"] },
    });
    const content = res.content as Array<{ type: string; text: string }>;
    const parsed = parse<{
      count: number;
      messages: Array<{
        id: string;
        snippet?: string;
        body?: string;
        rawJson?: string;
      }>;
    }>(content[0]!.text);
    const ids = parsed.messages.map((m) => m.id).sort();
    expect(parsed.count).toBe(2);
    expect(ids).toEqual(["in-1", "in-2"]);
    const boardMsg = parsed.messages.find((m) => m.id === "in-1");
    expect(boardMsg?.snippet).toContain("Quarterly board meeting");
    expect(boardMsg?.body).toBeUndefined();
    expect(boardMsg?.rawJson).toBeUndefined();
  });

  it("search over HTTP returns FTS5 hits with snippet, rank, and threadId", async () => {
    const res = await client.callTool({
      name: "search",
      arguments: { query: "board" },
    });
    const content = res.content as Array<{ type: string; text: string }>;
    const parsed = parse<{
      count: number;
      hits: Array<{
        message: { id: string; threadId?: string };
        snippet: string;
        rank: number;
      }>;
    }>(content[0]!.text);
    expect(parsed.count).toBe(1);
    const first = parsed.hits[0];
    expect(first?.message.id).toBe("in-1");
    expect(first?.message.threadId).toBe("conv-board");
    expect(first?.snippet.length).toBeGreaterThan(0);
    expect(typeof first?.rank).toBe("number");
  });

  it("get_thread over HTTP returns a Teams chat ordered oldest→newest", async () => {
    await store.upsertMessages([
      mkMessage({
        id: "teams:alice@example.test:m1",
        source: "teams",
        threadId: "chat-xyz",
        chatType: "group",
        senderName: "Carol",
        body: "first",
        sentAt: new Date("2026-04-13T09:00:00Z"),
      }),
      mkMessage({
        id: "teams:alice@example.test:m2",
        source: "teams",
        threadId: "chat-xyz",
        chatType: "group",
        senderName: "Dave",
        body: "second",
        sentAt: new Date("2026-04-13T09:05:00Z"),
      }),
      mkMessage({
        id: "teams:alice@example.test:other",
        source: "teams",
        threadId: "chat-other",
        body: "unrelated",
      }),
    ]);
    const res = await client.callTool({
      name: "get_thread",
      arguments: { thread_id: "chat-xyz" },
    });
    const content = res.content as Array<{ type: string; text: string }>;
    const parsed = parse<{
      count: number;
      messages: Array<{
        id: string;
        snippet?: string;
        body?: string;
        rawJson?: string;
        chatType?: string;
      }>;
    }>(content[0]!.text);
    expect(parsed.count).toBe(2);
    expect(parsed.messages.map((m) => m.id)).toEqual([
      "teams:alice@example.test:m1",
      "teams:alice@example.test:m2",
    ]);
    expect(parsed.messages[0]?.snippet).toBe("first");
    expect(parsed.messages[0]?.chatType).toBe("group");
    expect(parsed.messages[0]?.body).toBeUndefined();
    expect(parsed.messages[0]?.rawJson).toBeUndefined();
  });

  it("e2e: find_events returns events from a real SQLite lake", async () => {
    await store.upsertEvents([
      {
        account: "alice@example.test",
        eventId: "evt-budget",
        subject: "Q3 Budget Review",
        startAt: new Date("2026-04-13T14:00:00Z"),
        endAt: new Date("2026-04-13T15:00:00Z"),
        isAllDay: false,
        isCancelled: false,
        attendees: [],
      },
      {
        account: "alice@example.test",
        eventId: "evt-far-history",
        subject: "Budget kickoff",
        startAt: new Date("2025-08-01T09:00:00Z"),
        endAt: new Date("2025-08-01T10:00:00Z"),
        isAllDay: false,
        isCancelled: false,
        attendees: [],
      },
    ]);

    const unfiltered = await client.callTool({
      name: "find_events",
      arguments: {
        from: "2026-04-13T00:00:00Z",
        to: "2026-04-14T00:00:00Z",
      },
    });
    const unfilteredContent = unfiltered.content as Array<{
      type: string;
      text: string;
    }>;
    const unfilteredParsed = parse<{
      events: Array<{ eventId: string; subject?: string }>;
      truncated: boolean;
    }>(unfilteredContent[0]!.text);
    expect(unfilteredParsed.events.map((e) => e.eventId)).toEqual([
      "evt-budget",
    ]);
    expect(unfilteredParsed.truncated).toBe(false);

    // subject_contains reaches far outside the default window through the
    // full HTTP stack, not just the unfiltered path.
    const filtered = await client.callTool({
      name: "find_events",
      arguments: {
        from: "2025-01-01T00:00:00Z",
        to: "2026-12-31T00:00:00Z",
        subject_contains: "budget",
      },
    });
    const filteredContent = filtered.content as Array<{
      type: string;
      text: string;
    }>;
    const filteredParsed = parse<{
      events: Array<{ eventId: string }>;
    }>(filteredContent[0]!.text);
    expect(filteredParsed.events.map((e) => e.eventId).sort()).toEqual([
      "evt-budget",
      "evt-far-history",
    ]);
  });

  it("e2e: get_recent_activity returns mixed message+event items", async () => {
    await store.upsertEvents([
      {
        account: "alice@example.test",
        eventId: "evt-upcoming",
        subject: "Roadmap sync",
        startAt: new Date("2026-04-14T09:00:00Z"),
        endAt: new Date("2026-04-14T10:00:00Z"),
        isAllDay: false,
        isCancelled: false,
        attendees: [],
      },
    ]);

    const res = await client.callTool({
      name: "get_recent_activity",
      arguments: { hours: 24 },
    });
    const content = res.content as Array<{ type: string; text: string }>;
    const parsed = parse<{
      items: Array<
        | { kind: "message"; at: string; message: { id: string } }
        | { kind: "event"; at: string; event: { eventId: string } }
      >;
    }>(content[0]!.text);
    expect(parsed.items.map((i) => i.kind)).toEqual([
      "message",
      "message",
      "event",
    ]);
    const eventItem = parsed.items.find((i) => i.kind === "event");
    expect(eventItem && eventItem.kind === "event" && eventItem.event.eventId).toBe(
      "evt-upcoming",
    );
  });

  it("get_thread returns empty for an unknown thread id", async () => {
    const res = await client.callTool({
      name: "get_thread",
      arguments: { thread_id: "no-such-chat" },
    });
    const content = res.content as Array<{ type: string; text: string }>;
    const parsed = parse<{ count: number; messages: unknown[] }>(
      content[0]!.text,
    );
    expect(parsed.count).toBe(0);
    expect(parsed.messages).toEqual([]);
  });

  it("get_sync_status over HTTP surfaces the seeded sync_log row", async () => {
    const res = await client.callTool({
      name: "get_sync_status",
      arguments: {},
    });
    const content = res.content as Array<{ type: string; text: string }>;
    const parsed = parse<{
      generatedAt: string;
      accountsTracked: number;
      staleCount: number;
      rows: Array<{
        account: string;
        source: string;
        lastStatus?: string;
        messagesAddedLast24h: number;
        stale: boolean;
      }>;
    }>(content[0]!.text);
    expect(parsed.generatedAt).toBe("2026-04-13T12:00:00.000Z");
    expect(parsed.accountsTracked).toBe(1);
    const row = parsed.rows[0];
    expect(row?.account).toBe("alice@example.test");
    expect(row?.source).toBe("outlook");
    expect(row?.lastStatus).toBe("ok");
    expect(row?.messagesAddedLast24h).toBe(3);
    expect(row?.stale).toBe(false);
    expect(parsed.staleCount).toBe(0);
  });

  it("projects a WhatsApp row through get_recent_activity, search, and get_thread", async () => {
    await store.upsertMessages([
      mkMessage({
        id: "whatsapp:abc",
        source: "whatsapp",
        account: "whatsapp-local",
        nativeId: "whatsapp:abc",
        threadId: "Mom",
        threadName: "Mom",
        senderName: "waldo",
        body: "lunch at 1 pm",
        sentAt: new Date("2026-04-13T09:30:00Z"),
        rawJson: "[13/04/2026, 11:30:00] waldo: lunch at 1 pm",
      }),
    ]);

    const recent = await client.callTool({
      name: "get_recent_activity",
      arguments: { hours: 24, sources: ["whatsapp"], kinds: ["message"] },
    });
    const r = parse<{
      count: number;
      messages: Array<{
        id: string;
        source: string;
        account: string;
        threadName?: string;
        senderName?: string;
        snippet?: string;
      }>;
    }>((recent.content as Array<{ text: string }>)[0]!.text);
    expect(r.count).toBe(1);
    expect(r.messages[0]?.source).toBe("whatsapp");
    expect(r.messages[0]?.threadName).toBe("Mom");
    expect(r.messages[0]?.senderName).toBe("waldo");
    expect(r.messages[0]?.snippet).toBe("lunch at 1 pm");

    const searchRes = await client.callTool({
      name: "search",
      arguments: { query: "lunch" },
    });
    const s = parse<{
      count: number;
      hits: Array<{ message: { id: string; source: string } }>;
    }>((searchRes.content as Array<{ text: string }>)[0]!.text);
    expect(
      s.hits.some(
        (h) =>
          h.message.id === "whatsapp:abc" && h.message.source === "whatsapp",
      ),
    ).toBe(true);

    const thread = await client.callTool({
      name: "get_thread",
      arguments: { thread_id: "Mom" },
    });
    const t = parse<{
      count: number;
      messages: Array<{ id: string; source: string }>;
    }>((thread.content as Array<{ text: string }>)[0]!.text);
    expect(t.count).toBe(1);
    expect(t.messages[0]?.source).toBe("whatsapp");
  });

  it("returns readable message bodies when include_body=true", async () => {
    await store.upsertMessages([
      mkMessage({
        id: "teams:alice@example.test:body-1",
        source: "teams",
        threadId: "chat-body",
        senderName: "Carol",
        body: "Full body content we want Claude to quote verbatim.",
        sentAt: new Date("2026-04-13T09:00:00Z"),
      }),
      mkMessage({
        id: "teams:alice@example.test:body-2",
        source: "teams",
        threadId: "chat-body",
        senderName: "Dave",
        body: "Second body, also readable end-to-end.",
        sentAt: new Date("2026-04-13T09:05:00Z"),
      }),
    ]);
    const res = await client.callTool({
      name: "get_thread",
      arguments: { thread_id: "chat-body", include_body: true },
    });
    const parsed = parse<{
      count: number;
      messages: Array<{ id: string; body?: string; bodyTruncated?: boolean }>;
      bodyBudgetExhausted?: boolean;
    }>((res.content as Array<{ text: string }>)[0]!.text);
    expect(parsed.count).toBe(2);
    expect(parsed.messages[0]?.body).toBe(
      "Full body content we want Claude to quote verbatim.",
    );
    expect(parsed.messages[1]?.body).toBe(
      "Second body, also readable end-to-end.",
    );
    expect(parsed.messages.every((m) => m.bodyTruncated === undefined)).toBe(
      true,
    );
    expect(parsed.bodyBudgetExhausted).toBeUndefined();
  });
});
