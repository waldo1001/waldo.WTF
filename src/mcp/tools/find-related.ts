import type { Clock } from "../../clock.js";
import type {
  MessageStore,
  RelatedThreadCandidate,
} from "../../store/message-store.js";
import type { Message, MessageSource } from "../../store/types.js";
import {
  conversationIndexFromRawJson,
  decodeConversationIndex,
  type ConversationIndexInfo,
} from "../../text/conversation-index.js";
import { subjectKey } from "../../text/subject-key.js";
import { InvalidParamsError } from "./get-recent-activity.js";

// Jarvis B. Finds the threads that belong to a message beyond its own
// conversationId. Exchange starts a NEW conversation when a sender forwards
// a mail, so the owner's reply to that forward lands in another thread than
// the original; when the forward itself sits in an unsynced folder, the
// subject is the only stored link. Read-only; never filtered by steering.

export const DEFAULT_FIND_RELATED_WINDOW_DAYS = 60;
export const MAX_FIND_RELATED_WINDOW_DAYS = 365;
export const DEFAULT_FIND_RELATED_LIMIT = 20;
export const MAX_FIND_RELATED_LIMIT = 50;

// Root FILETIME is the sender's client time; receivedDateTime (our sentAt)
// can lag it by delivery delay and clock skew. Within this tolerance the
// oldest stored row counts as the conversation's start.
const START_TOLERANCE_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

/** Emitted by B: same_subject. Reserved (not emitted yet): counterpart, reply_header. */
export type RelatedReason = "same_subject" | "counterpart" | "reply_header";

export interface FindRelatedParams {
  readonly message_id: string;
  readonly window_days?: number;
  readonly limit?: number;
}

export interface FindRelatedAnchor {
  readonly id: string;
  readonly source: MessageSource;
  readonly account: string;
  readonly threadId?: string;
  readonly threadMessageCount?: number;
  readonly threadRemovedMessageCount?: number;
  readonly conversationStartedAt?: string;
  readonly conversationStartMissing?: true;
}

export interface RelatedThread {
  readonly threadId: string;
  readonly threadName?: string;
  readonly source: MessageSource;
  readonly account: string;
  readonly messageCount: number;
  readonly oldestSentAt: string;
  readonly newestSentAt: string;
  readonly nearestMessageId: string;
  readonly byOwnerCount?: number;
  readonly removedMessageCount?: number;
  readonly reasons: readonly RelatedReason[];
  readonly conversationStartedAt?: string;
  readonly conversationStartMissing?: true;
}

export interface FindRelatedResult {
  readonly anchor: FindRelatedAnchor;
  readonly count: number;
  readonly threads: readonly RelatedThread[];
}

export const FIND_RELATED_TOOL = {
  name: "find_related",
  description: [
    "Find the threads that belong to a message beyond its own thread. Read-only. Outlook only: for Teams / WhatsApp / Viva anchors it returns `count: 0`.",
    "",
    "Why: when a sender forwards a mail, Exchange starts a new conversation, so the owner's reply to that forward lives in a different thread than the original mail. If the forward is in a folder the lake does not sync, nothing links the two threads except the subject. Use this when a task is about a mail and you need to know whether (and when) the owner answered it, then read a hit with `get_thread` + `around_message_id: <nearestMessageId>`.",
    "",
    "Each thread carries `reasons`, why it counts as related. Currently only `same_subject` (subject equal after stripping RE/FW/AW/Antw/... prefixes, within `window_days` of the anchor, same account). Reserved values that may appear later: `counterpart`, `reply_header`. Related is a hint with a reason, not proof: recurring automated subjects can match unrelated mails. Topic matches (same words, different subject) are not related threads; use `search` for those.",
    "",
    "`conversationStartedAt` is decoded from Outlook's conversationIndex (when the conversation began, even if that mail is not stored); absent = unknown. `conversationStartMissing: true` = the mail that started that conversation is not in the lake (other folder, moved, deleted); absent = the start is stored, or unknown when `conversationStartedAt` is also absent. `threadMessageCount` / `messageCount` count stored rows only; `byOwnerCount` is how many of them the owner sent (absent = none known to be by the owner).",
    "",
    "Removed Outlook mail (archived, moved or deleted out of the synced Inbox / Sent Items) still counts: it is evidence of where a mail went. `threadMessageCount` / `messageCount` include it; `threadRemovedMessageCount` (anchor) and `removedMessageCount` (each thread) say how many of those rows are removed mail, present only when > 0. `nearestMessageId` may point at removed mail; `get_thread` returns it by default with `location` + `locationChangedAt`.",
    "",
    "Not filtered by steering (navigation from a known message, like get_thread).",
  ].join("\n"),
  inputSchema: {
    type: "object",
    properties: {
      message_id: {
        type: "string",
        minLength: 1,
        description:
          "The anchor message `id` from a prior search / get_thread / get_recent_activity result.",
      },
      window_days: {
        type: "number",
        exclusiveMinimum: 0,
        maximum: MAX_FIND_RELATED_WINDOW_DAYS,
        description: `Only consider messages within this many days before or after the anchor. Default ${DEFAULT_FIND_RELATED_WINDOW_DAYS}, max ${MAX_FIND_RELATED_WINDOW_DAYS}.`,
      },
      limit: {
        type: "number",
        exclusiveMinimum: 0,
        maximum: MAX_FIND_RELATED_LIMIT,
        description: `Max related threads, nearest in time first. Default ${DEFAULT_FIND_RELATED_LIMIT}, max ${MAX_FIND_RELATED_LIMIT}.`,
      },
    },
    required: ["message_id"],
    additionalProperties: false,
  },
} as const;

export async function handleFindRelated(
  store: MessageStore,
  _clock: Clock,
  params: FindRelatedParams,
): Promise<FindRelatedResult> {
  const id = params.message_id;
  if (typeof id !== "string" || id.length === 0) {
    throw new InvalidParamsError("message_id must be a non-empty string");
  }
  const windowDays = boundedNumber(
    params.window_days,
    "window_days",
    DEFAULT_FIND_RELATED_WINDOW_DAYS,
    MAX_FIND_RELATED_WINDOW_DAYS,
    false,
  );
  const limit = boundedNumber(
    params.limit,
    "limit",
    DEFAULT_FIND_RELATED_LIMIT,
    MAX_FIND_RELATED_LIMIT,
    true,
  );

  const m = await store.getMessage(id);
  if (m === null) throw new InvalidParamsError("message_id not found");

  const anchor = await projectAnchor(store, m);
  const key = m.source === "outlook" ? subjectKey(m.threadName) : undefined;
  if (key === undefined) return { anchor, count: 0, threads: [] };

  const at = m.sentAt.getTime();
  const candidates = await store.findRelatedThreads({
    account: m.account,
    subjectKey: key,
    ...(m.threadId !== undefined && { excludeThreadId: m.threadId }),
    from: new Date(at - windowDays * DAY_MS),
    to: new Date(at + windowDays * DAY_MS),
    anchorAt: m.sentAt,
    limit,
  });
  // One reason today, so the store's nearest-in-time order is final. When a
  // second reason ships, sort by reasons.length desc first (stable).
  const threads = candidates.map(projectThread);
  return { anchor, count: threads.length, threads };
}

async function projectAnchor(
  store: MessageStore,
  m: Message,
): Promise<FindRelatedAnchor> {
  const stats =
    m.threadId === undefined ? null : await store.getThreadStats(m.threadId);
  const info =
    m.source === "outlook"
      ? decodeConversationIndex(conversationIndexFromRawJson(m.rawJson))
      : undefined;
  return {
    id: m.id,
    source: m.source,
    account: m.account,
    ...(m.threadId !== undefined && { threadId: m.threadId }),
    ...(stats !== null && { threadMessageCount: stats.messageCount }),
    ...(stats?.removedMessageCount !== undefined && {
      threadRemovedMessageCount: stats.removedMessageCount,
    }),
    ...conversationStart(info, stats?.oldestSentAt),
  };
}

function projectThread(c: RelatedThreadCandidate): RelatedThread {
  const info = decodeConversationIndex(c.conversationIndex);
  return {
    threadId: c.threadId,
    ...(c.threadName !== undefined && { threadName: c.threadName }),
    source: c.source,
    account: c.account,
    messageCount: c.messageCount,
    oldestSentAt: c.oldestSentAt.toISOString(),
    newestSentAt: c.newestSentAt.toISOString(),
    nearestMessageId: c.nearestMessageId,
    ...(c.byOwnerCount > 0 && { byOwnerCount: c.byOwnerCount }),
    ...(c.removedMessageCount !== undefined && {
      removedMessageCount: c.removedMessageCount,
    }),
    reasons: ["same_subject"],
    ...conversationStart(info, c.oldestSentAt),
  };
}

// depth 0 = the decoded row started the conversation itself, so the start is
// stored. Otherwise the start counts as missing when the oldest stored row of
// the thread is later than the root time plus tolerance.
function conversationStart(
  info: ConversationIndexInfo | undefined,
  oldestStored: Date | undefined,
): { conversationStartedAt?: string; conversationStartMissing?: true } {
  if (info === undefined) return {};
  const missing =
    info.depth > 0 &&
    oldestStored !== undefined &&
    oldestStored.getTime() > info.rootTime.getTime() + START_TOLERANCE_MS;
  return {
    conversationStartedAt: info.rootTime.toISOString(),
    ...(missing && { conversationStartMissing: true as const }),
  };
}

function boundedNumber(
  value: unknown,
  name: string,
  fallback: number,
  max: number,
  integer: boolean,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > max ||
    (integer && !Number.isInteger(value))
  ) {
    throw new InvalidParamsError(
      `${name} must be a ${integer ? "positive integer" : "positive number"} <= ${max}`,
    );
  }
  return value;
}
