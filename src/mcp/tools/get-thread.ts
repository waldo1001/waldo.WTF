import type { Clock } from "../../clock.js";
import {
  DEFAULT_GET_THREAD_LIMIT,
  MAX_GET_THREAD_LIMIT,
  type MessageStore,
  type ThreadWindowAnchor,
} from "../../store/message-store.js";
import type { ChatType, Message, MessageSource } from "../../store/types.js";
import {
  MAX_TOTAL_BODY_CHARS,
  NEW_PART_FIELDS_DESCRIPTION,
  plainText,
  projectBody,
  projectNewPart,
  snippetOf,
  type ProjectedNewPart,
} from "./body-projection.js";
import {
  IDENTITY_FIELDS_DESCRIPTION,
  projectIdentity,
  type ProjectedIdentity,
} from "./identity-projection.js";
import { InvalidParamsError } from "./get-recent-activity.js";
import {
  EXCLUDE_SYSTEM_EVENTS_DESCRIPTION,
  TEAMS_CONTENT_FIELDS_DESCRIPTION,
  loadTeamsContentContext,
  projectTeamsContent,
  type ProjectedTeamsContent,
  type TeamsContentContext,
} from "./teams-content-projection.js";
import {
  MAIL_STATE_FIELDS_DESCRIPTION,
  projectMailState,
  validateIncludeRemoved,
  type ProjectedMailState,
} from "./mail-state-projection.js";

export interface GetThreadParams {
  readonly thread_id: string;
  readonly limit?: number;
  readonly include_body?: boolean;
  readonly include_new_part?: boolean;
  readonly from_start?: boolean;
  readonly before?: string;
  readonly after?: string;
  readonly around_message_id?: string;
  readonly around_time?: string;
  readonly exclude_system_events?: boolean;
  readonly include_removed?: boolean;
}

export interface ProjectedThreadMessage
  extends ProjectedIdentity,
    ProjectedTeamsContent,
    ProjectedMailState,
    ProjectedNewPart {
  readonly id: string;
  readonly source: MessageSource;
  readonly account: string;
  readonly threadId?: string;
  readonly threadName?: string;
  readonly senderName?: string;
  readonly senderEmail?: string;
  readonly sentAt: string;
  readonly snippet?: string;
  readonly chatType?: ChatType;
  readonly replyToId?: string;
  readonly mentions?: readonly string[];
  readonly fromMe?: true;
  readonly body?: string;
  readonly bodyTruncated?: true;
  readonly isAnchor?: true;
}

export interface GetThreadResult {
  readonly count: number;
  readonly messages: readonly ProjectedThreadMessage[];
  readonly bodyBudgetExhausted?: true;
  readonly hasMoreBefore?: true;
  readonly hasMoreAfter?: true;
}

export const GET_THREAD_TOOL = {
  name: "get_thread",
  description: [
    "Return messages from a conversation (Teams chat / WhatsApp / Outlook thread) ordered oldest→newest within the returned slice. Pass the `threadId` field from a prior `search` / `get_recent_activity` / `list_threads` result. Read-only.",
    "",
    "**By default this returns the LATEST N messages of the thread, not the first N.** This is what you want for almost every prompt — \"summarize today's discussion in X\", \"what did Y say recently\", \"catch me up on the conversation\". A long thread (e.g. 1000+ messages) without this default would silently return only the start of the conversation, which is misleading.",
    "",
    "Pass `from_start: true` ONLY when the user explicitly asks how a long conversation began (\"how did this thread start\", \"what was the original message\"). For everything else, omit the parameter and rely on the default.",
    "",
    'Prefer this over search when the user references a specific person or conversation by name ("did my wife send me...", "what did Gunter say about..."). A thread dump of ~50-200 messages is cheap and avoids the tokenization/language pitfalls of full-text search. Use search to find threads; use get_thread to read them.',
    "",
    "**Navigating a long thread.** Anchor the window instead of reading everything: `around_time` (e.g. the date a task is about) or `around_message_id` (a message id from search) returns the messages on both sides of that point; `before` returns the latest messages older than a time, `after` the earliest from a time, both together a range. Bounds are the same as `search`: `after` is inclusive, `before` is exclusive. Page with `before: <oldest sentAt>` (older) or `after: <newest sentAt>` (newer; `after` is inclusive, so skip ids you already have). Combine at most `after`+`before`; `around_*` stand alone; none of them with `from_start`.",
    "",
    "Every response says whether the thread continues beyond the returned slice: `hasMoreBefore: true` / `hasMoreAfter: true`. Absence of a flag is a known no (nothing older / newer is stored), not unknown. With `around_message_id`, that message carries `isAnchor: true`.",
    "",
    'Pass `include_body: true` only when the user wants the *text* of the messages (e.g. "read me the mail", "what did it say", "summarize"). Otherwise the default (snippets only) is cheaper on context. Very long bodies are head-truncated and flagged with `bodyTruncated: true`; when the per-call body budget is exhausted, later messages are returned without a body and the response carries `bodyBudgetExhausted: true`.',
    "",
    "Pass `include_new_part: true` for the reply itself without the quoted chain (cheaper than include_body for long reply threads); it can be combined with include_body.",
    "",
    "`fromMe: true` (existing) is emitted only for owner messages; prefer `byOwner`, which also distinguishes \"not the owner\" from \"unknown\".",
    "",
    IDENTITY_FIELDS_DESCRIPTION,
    "",
    TEAMS_CONTENT_FIELDS_DESCRIPTION,
    "",
    MAIL_STATE_FIELDS_DESCRIPTION,
    "Unlike search, get_thread returns removed Outlook mail by default, each marked with `location` + `locationChangedAt` (an archived mail is a handled mail, not a gap in the thread). Pass `include_removed: false` to leave it out.",
    "",
    NEW_PART_FIELDS_DESCRIPTION,
  ].join("\n"),
  inputSchema: {
    type: "object",
    properties: {
      thread_id: {
        type: "string",
        minLength: 1,
        description:
          "Opaque thread id (Teams `chat.id`). Take it from a prior tool result.",
      },
      limit: {
        type: "number",
        exclusiveMinimum: 0,
        maximum: MAX_GET_THREAD_LIMIT,
        description: `Max messages to return. Default ${DEFAULT_GET_THREAD_LIMIT}, max ${MAX_GET_THREAD_LIMIT}.`,
      },
      include_body: {
        type: "boolean",
        description:
          "If true, project the plain-text body of each message (head-truncated per message; later messages may be omitted if the per-call budget is exhausted). Default false.",
      },
      include_new_part: {
        type: "boolean",
        description:
          "If true, add `newPart` (only what the sender wrote: no quoted earlier mails, no recognised signature) and `newPartStatus` to each Outlook message. Independent of include_body; shares its per-call budget. Default false.",
      },
      from_start: {
        type: "boolean",
        description:
          "If true, return the FIRST `limit` messages of the thread (oldest-first, the original start of the conversation). Default false: return the LATEST `limit` messages, ordered chronologically within the slice. Pass true only when the user explicitly asks how a long conversation began.",
      },
      before: {
        type: "string",
        description:
          "Exclusive upper bound on sentAt, ISO 8601 (same as search). Alone: the latest `limit` messages older than this. With `after`: the end of a range.",
      },
      after: {
        type: "string",
        description:
          "Inclusive lower bound on sentAt, ISO 8601, e.g. '2026-03-21T00:00:00Z' or '2026-03-21' (same as search). Returns the earliest `limit` messages from this point.",
      },
      around_message_id: {
        type: "string",
        minLength: 1,
        description:
          "Centre the window on this message (an `id` from a prior result; it must belong to `thread_id`). Up to (limit-1)/2 messages before it, the message itself (`isAnchor: true`), the rest after. Not combinable with other window params.",
      },
      exclude_system_events: {
        type: "boolean",
        description: `${EXCLUDE_SYSTEM_EVENTS_DESCRIPTION} hasMoreBefore / hasMoreAfter then refer to non-system messages. An around_message_id that points at a system event is still returned as the anchor.`,
      },
      include_removed: {
        type: "boolean",
        description:
          "Default true: Outlook mail that left the synced Inbox / Sent Items (archived, moved, deleted) is returned, marked with `location` + `locationChangedAt`. Pass false to leave it out; hasMoreBefore / hasMoreAfter then refer to the remaining messages. An around_message_id that points at removed mail is still returned as the anchor.",
      },
      around_time: {
        type: "string",
        description:
          "Centre the window on a point in time, ISO 8601; a bare date means 00:00 UTC. Up to limit/2 messages before it, the rest from it. A short side is not back-filled; follow `hasMoreBefore`/`hasMoreAfter`. Not combinable with other window params.",
      },
    },
    required: ["thread_id"],
    additionalProperties: false,
  },
} as const;

export async function handleGetThread(
  store: MessageStore,
  _clock: Clock,
  params: GetThreadParams,
): Promise<GetThreadResult> {
  const threadId = params.thread_id;
  if (typeof threadId !== "string" || threadId.length === 0) {
    throw new InvalidParamsError("thread_id must be a non-empty string");
  }
  let limit: number | undefined = params.limit;
  if (limit !== undefined) {
    if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
      throw new InvalidParamsError("limit must be a positive number");
    }
    if (limit > MAX_GET_THREAD_LIMIT) {
      throw new InvalidParamsError(
        `limit must be <= ${MAX_GET_THREAD_LIMIT}`,
      );
    }
  }
  if (
    params.include_body !== undefined &&
    typeof params.include_body !== "boolean"
  ) {
    throw new InvalidParamsError("include_body must be a boolean");
  }
  if (
    params.include_new_part !== undefined &&
    typeof params.include_new_part !== "boolean"
  ) {
    throw new InvalidParamsError("include_new_part must be a boolean");
  }
  if (
    params.from_start !== undefined &&
    typeof params.from_start !== "boolean"
  ) {
    throw new InvalidParamsError("from_start must be a boolean");
  }
  if (
    params.exclude_system_events !== undefined &&
    typeof params.exclude_system_events !== "boolean"
  ) {
    throw new InvalidParamsError("exclude_system_events must be a boolean");
  }
  const excludeRemoved = validateIncludeRemoved(params.include_removed) === false;
  const anchor = await resolveAnchor(store, threadId, params);
  const window = await store.getThreadWindow({
    threadId,
    ...(limit !== undefined && { limit }),
    anchor,
    ...(params.exclude_system_events === true && { excludeSystemEvents: true }),
    ...(excludeRemoved && { excludeRemoved: true }),
  });
  const rows = window.messages;
  const teamsCtx = await loadTeamsContentContext(store, rows);
  const anchorId =
    anchor.kind === "aroundMessage" ? anchor.id : undefined;
  const includeBody = params.include_body === true;
  const includeNewPart = params.include_new_part === true;
  let remaining = MAX_TOTAL_BODY_CHARS;
  let exhausted = false;
  const messages = rows.map((m): ProjectedThreadMessage => {
    const core = projectCore(m, teamsCtx);
    let out: ProjectedThreadMessage =
      m.id === anchorId ? { ...core, isAnchor: true as const } : core;
    if (includeBody) {
      const bp = projectBody(m, remaining);
      if (bp.body === undefined) {
        if (plainText(m) !== undefined) exhausted = true;
      } else {
        remaining -= bp.consumed;
        out = {
          ...out,
          body: bp.body,
          ...(bp.bodyTruncated && { bodyTruncated: bp.bodyTruncated }),
        };
      }
    }
    if (includeNewPart) {
      const np = projectNewPart(m, remaining);
      if (np.skipped) exhausted = true;
      remaining -= np.consumed;
      out = { ...out, ...np.fields };
    }
    return out;
  });
  return {
    count: rows.length,
    messages,
    ...(exhausted ? { bodyBudgetExhausted: true as const } : {}),
    ...(window.hasMoreBefore && { hasMoreBefore: true as const }),
    ...(window.hasMoreAfter && { hasMoreAfter: true as const }),
  };
}

// Validates the window params and turns them into a store anchor.
// Allowed: none | before | after | after+before | around_message_id |
// around_time; from_start only alone.
async function resolveAnchor(
  store: MessageStore,
  threadId: string,
  params: GetThreadParams,
): Promise<ThreadWindowAnchor> {
  const before = optionalIso(params.before, "before");
  const after = optionalIso(params.after, "after");
  const aroundTime = optionalIso(params.around_time, "around_time");
  const aroundId = params.around_message_id;
  if (
    aroundId !== undefined &&
    (typeof aroundId !== "string" || aroundId.length === 0)
  ) {
    throw new InvalidParamsError("around_message_id must be a non-empty string");
  }
  const windowParams = [
    before !== undefined && "before",
    after !== undefined && "after",
    aroundTime !== undefined && "around_time",
    aroundId !== undefined && "around_message_id",
  ].filter((p): p is string => p !== false);

  if (params.from_start === true) {
    if (windowParams.length > 0) {
      throw new InvalidParamsError(
        `from_start cannot be combined with ${windowParams.join(", ")}`,
      );
    }
    return { kind: "first" };
  }
  for (const around of ["around_time", "around_message_id"]) {
    if (windowParams.includes(around) && windowParams.length > 1) {
      throw new InvalidParamsError(
        `${around} cannot be combined with ${windowParams.filter((p) => p !== around).join(", ")}`,
      );
    }
  }
  if (aroundId !== undefined) {
    const m = await store.getMessage(aroundId);
    if (m === null) {
      throw new InvalidParamsError("around_message_id not found");
    }
    if (m.threadId !== threadId) {
      throw new InvalidParamsError(
        "around_message_id belongs to another thread than thread_id",
      );
    }
    return { kind: "aroundMessage", id: m.id, sentAt: m.sentAt };
  }
  if (aroundTime !== undefined) return { kind: "aroundTime", at: aroundTime };
  if (after !== undefined) {
    if (before !== undefined && after.getTime() > before.getTime()) {
      throw new InvalidParamsError("after must be <= before");
    }
    return before === undefined
      ? { kind: "after", after }
      : { kind: "after", after, before };
  }
  if (before !== undefined) return { kind: "before", before };
  return { kind: "latest" };
}

// Same parsing as search's after/before ('2026-03-21' = 00:00 UTC).
function optionalIso(value: unknown, name: string): Date | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new InvalidParamsError(`${name} must be an ISO 8601 string`);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new InvalidParamsError(`${name} must be a valid ISO 8601 string`);
  }
  return parsed;
}

function projectCore(
  m: Message,
  teamsCtx: TeamsContentContext,
): ProjectedThreadMessage {
  const snippet = snippetOf(m);
  return {
    id: m.id,
    source: m.source,
    account: m.account,
    ...(m.threadId !== undefined && { threadId: m.threadId }),
    ...(m.threadName !== undefined && { threadName: m.threadName }),
    ...(m.senderName !== undefined && { senderName: m.senderName }),
    ...(m.senderEmail !== undefined && { senderEmail: m.senderEmail }),
    sentAt: m.sentAt.toISOString(),
    ...(snippet !== undefined && { snippet }),
    ...(m.chatType !== undefined && { chatType: m.chatType }),
    ...(m.replyToId !== undefined && { replyToId: m.replyToId }),
    ...(m.mentions !== undefined && { mentions: m.mentions }),
    ...(m.fromMe === true && { fromMe: true as const }),
    ...projectIdentity(m),
    ...projectTeamsContent(m, teamsCtx),
    ...projectMailState(m),
  };
}
