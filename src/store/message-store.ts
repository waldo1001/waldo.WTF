import type {
  AccountRecord,
  FlagStatus,
  Importance,
  RemovedMailLocation,
  CalendarEvent,
  ChatCursorEntry,
  EventKey,
  Message,
  MessageSource,
  SearchHit,
  SyncLogEntry,
  SyncStateEntry,
  SyncStatusRow,
  ThreadSummary,
  Transcript,
  TranscriptKey,
  TranscriptSearchHit,
  TranscriptSegment,
  TranscriptStatus,
} from "./types.js";

export interface FindEventsOptions {
  readonly from: Date;
  readonly to: Date;
  readonly accounts?: readonly string[];
  readonly subjectContains?: string;
  readonly attendee?: string;
  readonly order: "asc" | "desc";
  readonly limit: number;
  readonly includeMuted?: boolean;
}

export interface UpsertTranscriptInput {
  readonly transcript: Transcript;
  readonly segments: readonly TranscriptSegment[];
}

export interface TranscriptWithSegments {
  readonly transcript: Transcript;
  readonly segments: readonly TranscriptSegment[];
}

export interface FindEventsResult {
  readonly events: readonly CalendarEvent[];
  readonly truncated: boolean;
  readonly mutedCount: number;
}

export type ActivityKind = "message" | "event";

export type RecentItem =
  | { readonly kind: "message"; readonly at: Date; readonly message: Message }
  | {
      readonly kind: "event";
      readonly at: Date;
      readonly event: CalendarEvent;
    };

export interface GetRecentItemsOptions {
  readonly from: Date;
  readonly to: Date;
  readonly kinds: readonly ActivityKind[];
  readonly sources?: readonly MessageSource[];
  readonly accounts?: readonly string[];
  readonly includeMuted?: boolean;
  // Jarvis C: drop Teams system events (sender_type 'system') before LIMIT.
  readonly excludeSystemEvents?: boolean;
  // Jarvis D: include Outlook tombstones (default: excluded).
  readonly includeRemoved?: boolean;
}

export interface GetRecentItemsResult {
  readonly items: readonly RecentItem[];
  readonly mutedCount: number;
}

// Every individual sub-fetch (messages, events) is capped at this many
// candidates before merging — large enough that, combined with
// RECENT_ITEMS_CAP, the final "most recent N overall" selection is always
// correct even in a worst-case window that's all-messages or all-events.
const RECENT_ITEMS_FETCH_CAP = 500;
export const RECENT_ITEMS_CAP = 500;

// `combined` below is always built as [...messages, ...events], and
// Array.prototype.sort is spec-guaranteed stable (ES2019+), so ties
// (same `at`) naturally keep messages before events — matching this
// tool's historical (messages-only) ordering — with no explicit
// kind-tiebreak needed here.
function compareByAtThenKind(a: RecentItem, b: RecentItem): number {
  return a.at.getTime() - b.at.getTime();
}

// Shared by every MessageStore implementation — composes the existing
// getRecentMessages + findEvents methods rather than a raw SQL UNION,
// because messages.sent_at (INTEGER ms) and events.start_at (TEXT ISO)
// use genuinely different storage representations; merging in JS after
// two well-understood, already-tested queries is simpler and more
// correct than reconciling that mismatch inside SQL.
export async function composeRecentItems(
  store: Pick<MessageStore, "getRecentMessages" | "findEvents">,
  opts: GetRecentItemsOptions,
): Promise<GetRecentItemsResult> {
  let messages: readonly Message[] = [];
  let mutedCount = 0;
  if (opts.kinds.includes("message")) {
    const r = await store.getRecentMessages({
      since: opts.from,
      ...(opts.sources !== undefined && { sources: opts.sources }),
      ...(opts.accounts !== undefined && { accounts: opts.accounts }),
      limit: RECENT_ITEMS_FETCH_CAP,
      ...(opts.includeMuted !== undefined && {
        includeMuted: opts.includeMuted,
      }),
      ...(opts.excludeSystemEvents === true && { excludeSystemEvents: true }),
      ...(opts.includeRemoved === true && { includeRemoved: true }),
    });
    messages = r.messages;
    mutedCount = r.mutedCount;
  }

  let events: readonly CalendarEvent[] = [];
  if (opts.kinds.includes("event")) {
    const r = await store.findEvents({
      from: opts.from,
      to: opts.to,
      ...(opts.accounts !== undefined && { accounts: opts.accounts }),
      order: "desc",
      limit: RECENT_ITEMS_FETCH_CAP,
      ...(opts.includeMuted !== undefined && {
        includeMuted: opts.includeMuted,
      }),
    });
    events = r.events;
    mutedCount += r.mutedCount;
  }

  const combined: RecentItem[] = [
    ...messages.map((message) => ({
      kind: "message" as const,
      at: message.sentAt,
      message,
    })),
    ...events.map((event) => ({
      kind: "event" as const,
      at: event.startAt,
      event,
    })),
  ];
  // Select the most-recent RECENT_ITEMS_CAP by sorting descending first...
  combined.sort((a, b) => -compareByAtThenKind(a, b));
  const capped =
    combined.length > RECENT_ITEMS_CAP
      ? combined.slice(0, RECENT_ITEMS_CAP)
      : combined;
  // ...then re-sort ascending for the final chronological feed.
  capped.sort(compareByAtThenKind);

  return { items: capped, mutedCount };
}

export interface UpsertResult {
  readonly added: number;
  readonly updated: number;
}

export interface DeleteResult {
  readonly deleted: number;
}

export interface GetRecentMessagesOptions {
  readonly since: Date;
  readonly sources?: readonly MessageSource[];
  readonly accounts?: readonly string[];
  readonly limit: number;
  readonly includeMuted?: boolean;
  // Jarvis C: drop Teams system events (sender_type 'system') before LIMIT.
  readonly excludeSystemEvents?: boolean;
  // Jarvis D: include Outlook tombstones (default: excluded).
  readonly includeRemoved?: boolean;
}

export interface GetRecentMessagesResult {
  readonly messages: readonly Message[];
  readonly mutedCount: number;
}

export interface SearchMessagesOptions {
  readonly includeMuted?: boolean;
  readonly senderEmail?: string;
  readonly senderName?: string;
  readonly after?: Date;
  readonly before?: Date;
  // true / false match only rows whose owner flag is known.
  readonly byOwner?: boolean;
  // Case-insensitive exact match on any To / Cc / Bcc address.
  readonly recipientEmail?: string;
  // Not a filter on its own: a call without query or another filter still
  // returns no hits.
  // Jarvis C: drop Teams system events (sender_type 'system') before LIMIT.
  readonly excludeSystemEvents?: boolean;
  // Jarvis D: include Outlook tombstones (default: excluded).
  readonly includeRemoved?: boolean;
}

export interface MarkTeamsOwnerOptions {
  readonly account: string;
  readonly source: "teams" | "teams-channel";
  readonly ownerSenderId: string;
}

export interface SearchMessagesResult {
  readonly hits: readonly SearchHit[];
  readonly mutedCount: number;
}

export interface SearchTranscriptSegmentsResult {
  readonly hits: readonly TranscriptSearchHit[];
}

export interface GetThreadOptions {
  readonly threadId: string;
  readonly limit?: number;
  // Default false → return the LATEST `limit` messages of the thread,
  // sorted chronologically (asc) within the returned slice.
  // True → return the FIRST `limit` messages, oldest-first (the original
  // start of the conversation). Use only when the caller explicitly
  // wants the beginning of a long thread.
  readonly fromStart?: boolean;
}

// ---- Jarvis B: thread navigation ----

// Which slice of a thread getThreadWindow returns. Order inside the slice is
// always (sent_at ASC, id ASC). Bounds match search: `after` inclusive,
// `before` exclusive.
export type ThreadWindowAnchor =
  | { readonly kind: "latest" }
  | { readonly kind: "first" }
  | { readonly kind: "before"; readonly before: Date }
  | { readonly kind: "after"; readonly after: Date; readonly before?: Date }
  | {
      readonly kind: "aroundMessage";
      readonly id: string;
      readonly sentAt: Date;
    }
  | { readonly kind: "aroundTime"; readonly at: Date };

export interface GetThreadWindowOptions {
  readonly threadId: string;
  readonly limit?: number;
  readonly anchor: ThreadWindowAnchor;
  // Skips system events in the slice and in hasMoreBefore / hasMoreAfter.
  // An aroundMessage anchor is returned even when it is a system event.
  readonly excludeSystemEvents?: boolean;
  // Jarvis D: skip Outlook tombstones in the slice and the hasMore flags
  // (default: included, get_thread's approved default). An aroundMessage
  // anchor is returned even when it is a tombstone.
  readonly excludeRemoved?: boolean;
}

export interface ThreadWindow {
  readonly messages: readonly Message[];
  // Exact: whether the thread has rows older / newer than the slice (or,
  // for an empty slice, than the requested bounds).
  readonly hasMoreBefore: boolean;
  readonly hasMoreAfter: boolean;
}

export interface ThreadStats {
  readonly messageCount: number;
  readonly oldestSentAt: Date;
  readonly newestSentAt: Date;
  // Jarvis D: tombstones among messageCount, only when > 0.
  readonly removedMessageCount?: number;
}

export interface FindRelatedThreadsOptions {
  readonly account: string;
  readonly subjectKey: string;
  readonly excludeThreadId?: string;
  readonly from: Date;
  readonly to: Date;
  readonly anchorAt: Date;
  readonly limit: number;
}

// One thread whose subject_key matches, with stats over ALL its stored rows
// (not just the matching window) and the row nearest in time to the anchor.
export interface RelatedThreadCandidate {
  readonly threadId: string;
  readonly threadName?: string;
  readonly source: MessageSource;
  readonly account: string;
  readonly messageCount: number;
  readonly oldestSentAt: Date;
  readonly newestSentAt: Date;
  readonly nearestMessageId: string;
  readonly nearestSentAt: Date;
  // Stored rows of the thread with sent_by_owner = 1 (item A's owner flag).
  readonly byOwnerCount: number;
  // Jarvis D: tombstones among messageCount (which counts all stored
  // rows), only when > 0.
  readonly removedMessageCount?: number;
  // Raw Outlook conversationIndex of the nearest row, when its raw_json has one.
  readonly conversationIndex?: string;
}

export interface ListThreadSummariesOptions {
  readonly source: MessageSource;
  // Jarvis D: default false = counts and dates over live rows only, and a
  // thread with only tombstones is omitted.
  readonly includeRemoved?: boolean;
}

// ---- Jarvis D: Outlook mail state ----

// State fields carried by a Graph payload; a key that is absent here is
// left unchanged in the store.
export interface MailStateFields {
  readonly isRead?: boolean;
  readonly flagStatus?: FlagStatus;
  readonly importance?: Importance;
  readonly categories?: readonly string[];
}

export interface MessageStatePatch extends MailStateFields {
  // JSON object merged into raw_json (RFC 7396 merge patch).
  readonly rawJsonPatch: string;
  readonly importedAt: Date;
}

export interface TombstoneInput {
  readonly id: string;
  readonly location: RemovedMailLocation;
  readonly at: Date;
  // Current state from the "where is it now" lookup, when there was one.
  readonly state?: MailStateFields;
}

export interface OutlookStub {
  readonly id: string;
  readonly nativeId: string;
}

export const DEFAULT_GET_THREAD_LIMIT = 200;
export const MAX_GET_THREAD_LIMIT = 500;

export interface MessageStore {
  upsertMessages(messages: readonly Message[]): Promise<UpsertResult>;
  deleteMessages(ids: readonly string[]): Promise<DeleteResult>;
  getSyncState(
    account: string,
    source: MessageSource,
    folder?: string,
  ): Promise<SyncStateEntry | null>;
  setSyncState(entry: SyncStateEntry): Promise<void>;
  appendSyncLog(entry: SyncLogEntry): Promise<void>;
  upsertAccount(account: AccountRecord): Promise<void>;
  listAccounts(): Promise<readonly AccountRecord[]>;
  // Owner Entra object id, persisted for read-time owner checks (reactions).
  // Only updates an existing accounts row; never exposed via listAccounts.
  setAccountOwnerObjectId(username: string, ownerObjectId: string): Promise<void>;
  getAccountOwnerObjectId(username: string): Promise<string | undefined>;
  // Resolve the owner flag for Teams user rows whose flag is still unknown.
  // Returns the number of rows changed.
  markTeamsOwner(opts: MarkTeamsOwnerOptions): Promise<number>;
  searchMessages(
    query: string,
    limit: number,
    opts?: SearchMessagesOptions,
  ): Promise<SearchMessagesResult>;
  // No steering: transcripts attach to events, which already have their
  // own steering predicates — no separate carve-out needed (mirrors
  // get_event/get_event_transcript's existing no-steering stance).
  searchTranscriptSegments(
    query: string,
    limit: number,
  ): Promise<SearchTranscriptSegmentsResult>;
  getRecentMessages(
    opts: GetRecentMessagesOptions,
  ): Promise<GetRecentMessagesResult>;
  getThread(opts: GetThreadOptions): Promise<readonly Message[]>;
  getMessage(id: string): Promise<Message | null>;
  getThreadWindow(opts: GetThreadWindowOptions): Promise<ThreadWindow>;
  // Jarvis C: lower-cased sender_id -> latest sender_name for the given
  // threads (rows with both set). Used to name Teams reactors.
  getSenderNamesForThreads(
    threadIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>>;
  getThreadStats(threadId: string): Promise<ThreadStats | null>;
  findRelatedThreads(
    opts: FindRelatedThreadsOptions,
  ): Promise<readonly RelatedThreadCandidate[]>;
  listThreadSummaries(
    opts: ListThreadSummariesOptions,
  ): Promise<readonly ThreadSummary[]>;
  // Jarvis D. Partial Outlook delta: update only the given state columns
  // and merge rawJsonPatch into raw_json. Never inserts. false = no row.
  patchMessageState(id: string, patch: MessageStatePatch): Promise<boolean>;
  // Jarvis D. Mark a mail that left its synced folder (retention option C):
  // keep the row with location + location_changed_at, drop body_html and
  // the body inside raw_json, keep the plain body. false = no row.
  tombstoneMessage(input: TombstoneInput): Promise<boolean>;
  // Jarvis D. internetMessageId per existing row id (undefined when the
  // row has none). Ids without a row are absent from the map.
  getInternetMessageIds(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, string | undefined>>;
  // Jarvis D. Outlook rows clobbered by a minimal delta payload (no
  // receivedDateTime in raw_json, no thread, no sender) that are still live.
  listOutlookStubs(account: string, limit: number): Promise<readonly OutlookStub[]>;
  getSyncStatus(now: Date): Promise<readonly SyncStatusRow[]>;
  getSyncLogRecent(limit: number): Promise<readonly SyncLogEntry[]>;
  getChatCursor(
    account: string,
    chatId: string,
  ): Promise<string | undefined>;
  setChatCursor(entry: ChatCursorEntry): Promise<void>;
  listChatCursors(account: string): Promise<readonly ChatCursorEntry[]>;
  upsertEvents(events: readonly CalendarEvent[]): Promise<void>;
  deleteEvents(keys: readonly EventKey[]): Promise<void>;
  getEventsInRange(
    account: string,
    from: Date,
    to: Date,
  ): Promise<readonly CalendarEvent[]>;
  getEventByKey(key: EventKey): Promise<CalendarEvent | null>;
  findEvents(opts: FindEventsOptions): Promise<FindEventsResult>;
  getRecentItems(opts: GetRecentItemsOptions): Promise<GetRecentItemsResult>;
  upsertTranscript(input: UpsertTranscriptInput): Promise<void>;
  getTranscriptByKey(key: TranscriptKey): Promise<TranscriptWithSegments | null>;
  listTranscriptsForEvent(
    account: string,
    eventId: string,
  ): Promise<readonly Transcript[]>;
  markTranscriptStatus(
    key: TranscriptKey,
    status: TranscriptStatus,
    fetchedAt: Date,
  ): Promise<void>;
}
