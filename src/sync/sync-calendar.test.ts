import { describe, expect, it } from "vitest";
import type { Account } from "../auth/types.js";
import { FakeClock } from "../testing/fake-clock.js";
import { InMemoryMessageStore } from "../testing/in-memory-message-store.js";
import {
  DeltaTokenInvalidError,
  GraphRateLimitedError,
  TokenExpiredError,
  type CalendarClient,
  type CalendarViewDeltaInput,
  type CalendarViewDeltaPage,
} from "../sources/calendar.js";
import type { CalendarEvent } from "../store/types.js";
import {
  CALENDAR_WINDOW_BACK_DAYS,
  CALENDAR_WINDOW_FORWARD_DAYS,
  CALENDAR_WINDOW_REFRESH_DAYS,
  syncCalendarEvents,
} from "./sync-calendar.js";

const account: Account = {
  username: "a@example.test",
  homeAccountId: "home-1",
  tenantId: "tenant-1",
};

function event(overrides: Partial<CalendarEvent> & Pick<CalendarEvent, "eventId">): CalendarEvent {
  return {
    account: "a@example.test",
    startAt: new Date("2026-04-13T10:00:00Z"),
    endAt: new Date("2026-04-13T11:00:00Z"),
    isAllDay: false,
    isCancelled: false,
    attendees: [],
    ...overrides,
  };
}

class ScriptedCalendarClient implements CalendarClient {
  readonly calls: CalendarViewDeltaInput[] = [];
  private index = 0;
  constructor(private readonly steps: (CalendarViewDeltaPage | Error)[]) {}

  async listCalendarViewDelta(
    input: CalendarViewDeltaInput,
  ): Promise<CalendarViewDeltaPage> {
    this.calls.push(input);
    const step = this.steps[this.index++];
    if (step === undefined) {
      throw new Error(`ScriptedCalendarClient: no step #${this.index}`);
    }
    if (step instanceof Error) throw step;
    return step;
  }
}

describe("syncCalendarEvents", () => {
  it("first sync uses the rolling [now-365d, now+60d] window", async () => {
    const clock = new FakeClock(new Date("2026-08-12T12:00:00Z"));
    const store = new InMemoryMessageStore();
    const client = new ScriptedCalendarClient([
      { events: [], removedIds: [], deltaLink: "delta-1" },
    ]);
    await syncCalendarEvents({ account, store, calendar: client, clock });
    expect(client.calls).toHaveLength(1);
    const call = client.calls[0]!;
    expect(call.cursor).toBeUndefined();
    const expectedStart = new Date(
      clock.now().getTime() - CALENDAR_WINDOW_BACK_DAYS * 86_400_000,
    ).toISOString();
    const expectedEnd = new Date(
      clock.now().getTime() + CALENDAR_WINDOW_FORWARD_DAYS * 86_400_000,
    ).toISOString();
    expect(call.windowStartIso).toBe(expectedStart);
    expect(call.windowEndIso).toBe(expectedEnd);
  });

  it("subsequent sync resumes from the stored delta link", async () => {
    const clock = new FakeClock(new Date("2026-08-12T12:00:00Z"));
    const store = new InMemoryMessageStore();
    await store.setSyncState({
      account: account.username,
      source: "calendar",
      folder: "default",
      deltaToken: "stored-delta-link",
      windowStartAt: new Date("2026-08-11T12:00:00Z"),
    });
    const client = new ScriptedCalendarClient([
      { events: [], removedIds: [], deltaLink: "delta-2" },
    ]);
    await syncCalendarEvents({ account, store, calendar: client, clock });
    expect(client.calls[0]!.cursor).toBe("stored-delta-link");
    expect(client.calls[0]!.windowStartIso).toBeUndefined();
  });

  it("events are upserted page-by-page so a mid-walk crash leaves a usable lake", async () => {
    const clock = new FakeClock(new Date("2026-08-12T12:00:00Z"));
    const store = new InMemoryMessageStore();
    const client = new ScriptedCalendarClient([
      { events: [event({ eventId: "evt-p1" })], removedIds: [], nextLink: "page-2" },
      { events: [event({ eventId: "evt-p2" })], removedIds: [], nextLink: "page-3" },
      new GraphRateLimitedError(30),
    ]);
    const result = await syncCalendarEvents({ account, store, calendar: client, clock });
    expect(result.added).toBe(2);
    const events = await store.getEventsInRange(
      "a@example.test",
      new Date("2026-04-01T00:00:00Z"),
      new Date("2026-04-30T00:00:00Z"),
    );
    expect(events.map((e) => e.eventId).sort()).toEqual(["evt-p1", "evt-p2"]);
    const state = await store.getSyncState(account.username, "calendar", "default");
    expect(state?.deltaToken).toBe("page-3");
  });

  it("removedIds become deleteEvents on the store", async () => {
    const clock = new FakeClock(new Date("2026-08-12T12:00:00Z"));
    const store = new InMemoryMessageStore();
    await store.upsertEvents([event({ eventId: "evt-gone" })]);
    const client = new ScriptedCalendarClient([
      { events: [], removedIds: ["evt-gone"], deltaLink: "delta-3" },
    ]);
    const result = await syncCalendarEvents({ account, store, calendar: client, clock });
    expect(result.removed).toBe(1);
    const events = await store.getEventsInRange(
      "a@example.test",
      new Date("2026-04-01T00:00:00Z"),
      new Date("2026-04-30T00:00:00Z"),
    );
    expect(events).toEqual([]);
  });

  it("second TokenExpiredError (client already retried once internally) surfaces to the caller", async () => {
    const clock = new FakeClock(new Date("2026-08-12T12:00:00Z"));
    const store = new InMemoryMessageStore();
    const client = new ScriptedCalendarClient([new TokenExpiredError()]);
    await expect(
      syncCalendarEvents({ account, store, calendar: client, clock }),
    ).rejects.toBeInstanceOf(TokenExpiredError);
  });

  it("delta-invalid clears the stored cursor and restarts from the window on the next call", async () => {
    const clock = new FakeClock(new Date("2026-08-12T12:00:00Z"));
    const store = new InMemoryMessageStore();
    await store.setSyncState({
      account: account.username,
      source: "calendar",
      folder: "default",
      deltaToken: "stale-delta-link",
    });
    const logged: string[] = [];
    const logger = {
      info: (message: string) => {
        logged.push(message);
      },
      error: () => {},
    };
    const client = new ScriptedCalendarClient([new DeltaTokenInvalidError()]);
    const result = await syncCalendarEvents({
      account,
      store,
      calendar: client,
      clock,
      logger,
    });
    expect(result).toEqual({ added: 0, removed: 0 });
    expect(
      logged.some((l) => l.startsWith("calendar_delta_cursor_reset")),
    ).toBe(true);
    const state = await store.getSyncState(account.username, "calendar", "default");
    expect(state?.deltaToken).toBeUndefined();

    // Next call uses the window again, not the (now-cleared) stale cursor.
    const client2 = new ScriptedCalendarClient([
      { events: [], removedIds: [], deltaLink: "fresh-delta" },
    ]);
    await syncCalendarEvents({ account, store, calendar: client2, clock });
    expect(client2.calls[0]!.cursor).toBeUndefined();
    expect(client2.calls[0]!.windowStartIso).toBeDefined();
  });

  it("rate-limit stops the walk and leaves the cursor untouched when hit on the first page", async () => {
    const clock = new FakeClock(new Date("2026-08-12T12:00:00Z"));
    const store = new InMemoryMessageStore();
    const client = new ScriptedCalendarClient([new GraphRateLimitedError(60)]);
    const result = await syncCalendarEvents({ account, store, calendar: client, clock });
    expect(result).toEqual({ added: 0, removed: 0 });
    const state = await store.getSyncState(account.username, "calendar", "default");
    expect(state?.deltaToken).toBeUndefined();
  });

  it("transient-5xx stops the walk the same way rate-limit does", async () => {
    const clock = new FakeClock(new Date("2026-08-12T12:00:00Z"));
    const store = new InMemoryMessageStore();
    const client = new ScriptedCalendarClient([
      new Error("calendar request failed: HTTP 503: unavailable"),
    ]);
    const result = await syncCalendarEvents({ account, store, calendar: client, clock });
    expect(result).toEqual({ added: 0, removed: 0 });
  });

  it("an unrecognized error is not swallowed — it propagates", async () => {
    const clock = new FakeClock(new Date("2026-08-12T12:00:00Z"));
    const store = new InMemoryMessageStore();
    const client = new ScriptedCalendarClient([new Error("totally unexpected")]);
    await expect(
      syncCalendarEvents({ account, store, calendar: client, clock }),
    ).rejects.toThrow("totally unexpected");
  });

  it("walks multiple pages to completion and sets lastSyncAt", async () => {
    const clock = new FakeClock(new Date("2026-08-12T12:00:00Z"));
    const store = new InMemoryMessageStore();
    const client = new ScriptedCalendarClient([
      { events: [event({ eventId: "evt-1" })], removedIds: [], nextLink: "page-2" },
      { events: [event({ eventId: "evt-2" })], removedIds: [], deltaLink: "final-delta" },
    ]);
    const result = await syncCalendarEvents({ account, store, calendar: client, clock });
    expect(result).toEqual({ added: 2, removed: 0 });
    expect(client.calls[1]!.cursor).toBe("page-2");
    const state = await store.getSyncState(account.username, "calendar", "default");
    expect(state?.deltaToken).toBe("final-delta");
    expect(state?.lastSyncAt).toEqual(clock.now());
  });

  describe("window refresh (forward horizon must not freeze)", () => {
    const DAY = 86_400_000;
    const now = new Date("2026-11-11T12:00:00Z");
    const seedCursor = async (
      store: InMemoryMessageStore,
      windowStartAt: Date | undefined,
    ): Promise<void> => {
      await store.setSyncState({
        account: account.username,
        source: "calendar",
        folder: "default",
        deltaToken: "old-delta",
        ...(windowStartAt !== undefined && { windowStartAt }),
      });
    };
    const state = (store: InMemoryMessageStore) =>
      store.getSyncState(account.username, "calendar", "default");

    it("refresh interval is a week", () => {
      expect(CALENDAR_WINDOW_REFRESH_DAYS).toBe(7);
    });

    it("first sync stores windowStartAt = now alongside the cursor", async () => {
      const clock = new FakeClock(now);
      const store = new InMemoryMessageStore();
      const client = new ScriptedCalendarClient([
        { events: [], removedIds: [], nextLink: "page-2" },
        { events: [], removedIds: [], deltaLink: "delta-1" },
      ]);
      await syncCalendarEvents({ account, store, calendar: client, clock });
      expect(await state(store)).toMatchObject({
        deltaToken: "delta-1",
        windowStartAt: now,
      });
    });

    it("cursor younger than the refresh interval only drains the cursor", async () => {
      const clock = new FakeClock(now);
      const store = new InMemoryMessageStore();
      const opened = new Date(now.getTime() - (CALENDAR_WINDOW_REFRESH_DAYS * DAY - 1));
      await seedCursor(store, opened);
      const client = new ScriptedCalendarClient([
        { events: [], removedIds: [], deltaLink: "delta-2" },
      ]);
      await syncCalendarEvents({ account, store, calendar: client, clock });
      expect(client.calls).toHaveLength(1);
      expect(await state(store)).toMatchObject({
        deltaToken: "delta-2",
        windowStartAt: opened,
      });
    });

    it("stale cursor is drained, then a fresh window is opened in the same tick", async () => {
      const clock = new FakeClock(now);
      const store = new InMemoryMessageStore();
      await store.upsertEvents([event({ eventId: "evt-gone" })]);
      await seedCursor(store, new Date(now.getTime() - CALENDAR_WINDOW_REFRESH_DAYS * DAY));
      const client = new ScriptedCalendarClient([
        { events: [], removedIds: ["evt-gone"], deltaLink: "old-drained" },
        { events: [], removedIds: [], deltaLink: "new-delta" },
      ]);
      const result = await syncCalendarEvents({ account, store, calendar: client, clock });
      expect(result.removed).toBe(1);
      expect(client.calls).toHaveLength(2);
      expect(client.calls[0]!.cursor).toBe("old-delta");
      expect(client.calls[1]).toEqual({
        account: account.username,
        windowStartIso: new Date(now.getTime() - CALENDAR_WINDOW_BACK_DAYS * DAY).toISOString(),
        windowEndIso: new Date(now.getTime() + CALENDAR_WINDOW_FORWARD_DAYS * DAY).toISOString(),
      });
      expect(await state(store)).toMatchObject({
        deltaToken: "new-delta",
        windowStartAt: now,
      });
    });

    it("legacy cursor without windowStartAt is refreshed", async () => {
      const clock = new FakeClock(now);
      const store = new InMemoryMessageStore();
      await seedCursor(store, undefined);
      const client = new ScriptedCalendarClient([
        { events: [], removedIds: [], deltaLink: "old-drained" },
        { events: [], removedIds: [], deltaLink: "new-delta" },
      ]);
      await syncCalendarEvents({ account, store, calendar: client, clock });
      expect(client.calls[1]!.windowStartIso).toBeDefined();
      expect(await state(store)).toMatchObject({
        deltaToken: "new-delta",
        windowStartAt: now,
      });
    });

    it("refresh picks up events beyond the old horizon", async () => {
      // Regression: enabled 2026-08-18, so the original window ended
      // ~2026-10-17 and later meetings were never synced.
      const clock = new FakeClock(now);
      const store = new InMemoryMessageStore();
      await seedCursor(store, new Date("2026-08-18T12:00:00Z"));
      const late = event({
        eventId: "evt-november",
        startAt: new Date("2026-11-20T09:00:00Z"),
        endAt: new Date("2026-11-20T10:00:00Z"),
      });
      const client = new ScriptedCalendarClient([
        { events: [], removedIds: [], deltaLink: "old-drained" },
        { events: [late], removedIds: [], deltaLink: "new-delta" },
      ]);
      const result = await syncCalendarEvents({ account, store, calendar: client, clock });
      expect(result.added).toBe(1);
      const found = await store.getEventsInRange(
        account.username,
        new Date("2026-11-01T00:00:00Z"),
        new Date("2026-12-01T00:00:00Z"),
      );
      expect(found.map((e) => e.eventId)).toEqual(["evt-november"]);
    });

    it("rate limit on the first refresh page keeps the drained cursor and its old windowStartAt", async () => {
      const clock = new FakeClock(now);
      const store = new InMemoryMessageStore();
      const opened = new Date("2026-08-18T12:00:00Z");
      await seedCursor(store, opened);
      const client = new ScriptedCalendarClient([
        { events: [], removedIds: [], deltaLink: "old-drained" },
        new GraphRateLimitedError(30),
      ]);
      await syncCalendarEvents({ account, store, calendar: client, clock });
      expect(await state(store)).toMatchObject({
        deltaToken: "old-drained",
        windowStartAt: opened,
      });
    });

    it("rate limit mid-refresh keeps the new window's cursor and windowStartAt", async () => {
      const clock = new FakeClock(now);
      const store = new InMemoryMessageStore();
      await seedCursor(store, new Date("2026-08-18T12:00:00Z"));
      const client = new ScriptedCalendarClient([
        { events: [], removedIds: [], deltaLink: "old-drained" },
        { events: [], removedIds: [], nextLink: "new-page-2" },
        new GraphRateLimitedError(30),
      ]);
      await syncCalendarEvents({ account, store, calendar: client, clock });
      expect(await state(store)).toMatchObject({
        deltaToken: "new-page-2",
        windowStartAt: now,
      });
    });

    it("delta-invalid clears windowStartAt along with the cursor", async () => {
      const clock = new FakeClock(now);
      const store = new InMemoryMessageStore();
      await seedCursor(store, new Date(now.getTime() - DAY));
      const client = new ScriptedCalendarClient([new DeltaTokenInvalidError()]);
      await syncCalendarEvents({ account, store, calendar: client, clock });
      const got = await state(store);
      expect(got?.deltaToken).toBeUndefined();
      expect(got?.windowStartAt).toBeUndefined();
    });
  });
});
