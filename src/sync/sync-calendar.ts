import type { Account } from "../auth/types.js";
import type { Clock } from "../clock.js";
import type { Logger } from "../logger.js";
import type { MessageStore } from "../store/message-store.js";
import {
  DeltaTokenInvalidError,
  GraphRateLimitedError,
  type CalendarClient,
} from "../sources/calendar.js";

// Window opened by /me/calendarView/delta: a year back so "when did we
// meet about X" history questions work, plus two months of runway.
// A calendarView delta cursor is bound to the window it was created with,
// so following it forever froze the forward horizon at enable + 60 days.
// Once the window is CALENDAR_WINDOW_REFRESH_DAYS old, the tick drains the
// old cursor (keeping its removals) and then opens a fresh window, so the
// horizon always reaches at least FORWARD - REFRESH days ahead.
export const CALENDAR_WINDOW_BACK_DAYS = 365;
export const CALENDAR_WINDOW_FORWARD_DAYS = 60;
export const CALENDAR_WINDOW_REFRESH_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const CALENDAR_SOURCE = "calendar" as const;
const CALENDAR_FOLDER = "default" as const;

export interface SyncCalendarEventsDeps {
  readonly account: Account;
  readonly store: MessageStore;
  readonly calendar: CalendarClient;
  readonly clock: Clock;
  readonly logger?: Logger;
}

export interface SyncCalendarEventsResult {
  readonly added: number;
  readonly removed: number;
}

const isTransient5xx = (err: unknown): boolean =>
  err instanceof Error && /HTTP 5\d\d/.test(err.message);

export async function syncCalendarEvents(
  deps: SyncCalendarEventsDeps,
): Promise<SyncCalendarEventsResult> {
  const { account, store, calendar, clock, logger } = deps;

  const existing = await store.getSyncState(
    account.username,
    CALENDAR_SOURCE,
    CALENDAR_FOLDER,
  );

  let cursor = existing?.deltaToken;
  let windowStartAt = existing?.windowStartAt;
  const now = clock.now();
  const windowStartIso = new Date(
    now.getTime() - CALENDAR_WINDOW_BACK_DAYS * DAY_MS,
  ).toISOString();
  const windowEndIso = new Date(
    now.getTime() + CALENDAR_WINDOW_FORWARD_DAYS * DAY_MS,
  ).toISOString();
  // A missing windowStartAt (cursors from before schema v21) counts as due.
  const windowIsStale = (): boolean =>
    windowStartAt === undefined ||
    now.getTime() - windowStartAt.getTime() >=
      CALENDAR_WINDOW_REFRESH_DAYS * DAY_MS;

  // `cursor`/`windowStartAt` always describe the last persisted state, so
  // a 429 on the first page of a fresh window leaves the drained old
  // cursor in place and the next tick simply tries the refresh again.
  let refreshDue = false;
  let added = 0;
  let removed = 0;

  // Mutation note: both `!== undefined` guards survive as equivalent (an
  // explicit `undefined` property reads back as absent in both stores);
  // they stay because exactOptionalPropertyTypes forbids the spread.
  const persist = (): Promise<void> =>
    store.setSyncState({
      account: account.username,
      source: CALENDAR_SOURCE,
      folder: CALENDAR_FOLDER,
      ...(cursor !== undefined && { deltaToken: cursor }),
      ...(cursor !== undefined &&
        windowStartAt !== undefined && { windowStartAt }),
      lastSyncAt: clock.now(),
    });

  for (;;) {
    // undefined = open a fresh window (first sync, after a 410, or refresh).
    const resumeFrom = refreshDue ? undefined : cursor;
    let page;
    try {
      page = await calendar.listCalendarViewDelta({
        account: account.username,
        ...(resumeFrom !== undefined
          ? { cursor: resumeFrom }
          : { windowStartIso, windowEndIso }),
      });
    } catch (err) {
      if (err instanceof DeltaTokenInvalidError) {
        // Cursor expired server-side. Clear it (and its window) so the
        // next tick restarts from a fresh window rather than retrying a
        // dead cursor forever.
        cursor = undefined;
        await persist();
        logger?.info(
          `calendar_delta_cursor_reset account=${account.username}`,
        );
        return { added, removed };
      }
      if (err instanceof GraphRateLimitedError || isTransient5xx(err)) {
        // Cursor already reflects every page processed so far (persisted
        // below, page-by-page) — stop here, next tick resumes cleanly.
        await persist();
        return { added, removed };
      }
      // TokenExpiredError here means HttpCalendarClient already tried its
      // own forceRefresh retry and failed twice — genuine auth failure,
      // surface it. Any other error also surfaces as-is.
      throw err;
    }

    if (resumeFrom === undefined) {
      refreshDue = false;
      windowStartAt = now;
    }

    if (page.events.length > 0) {
      await store.upsertEvents(page.events);
      added += page.events.length;
    }
    if (page.removedIds.length > 0) {
      await store.deleteEvents(
        page.removedIds.map((eventId) => ({
          account: account.username,
          eventId,
        })),
      );
      removed += page.removedIds.length;
    }

    cursor = page.nextLink ?? page.deltaLink;
    await persist();

    if (page.deltaLink !== undefined) {
      // A window opened this tick has windowStartAt = now, so it is never
      // stale here: at most one refresh per tick.
      if (!windowIsStale()) {
        return { added, removed };
      }
      // Old cursor fully drained; re-open the window in this same tick.
      refreshDue = true;
      continue;
    }
    /* v8 ignore next -- defensive: a page with neither link would loop
       forever; FakeCalendarClient/HttpCalendarClient always supply one. @preserve */
    if (cursor === undefined) {
      return { added, removed };
    }
  }
}
