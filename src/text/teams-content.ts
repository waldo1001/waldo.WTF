// Jarvis C: turn a stored Teams Graph chat / channel message payload
// (messages.raw_json) into readable text and structured extras.
//
// Pure: no I/O, no clock. Used at sync time (body), by the one-shot
// teams-content backfill (body) and at read time by the MCP projections
// (attachments, reactions, systemEvent).
import { htmlToText } from "./html-to-text.js";

export interface TeamsPayload {
  readonly body?: { readonly contentType?: string; readonly content?: string } | null;
  readonly attachments?: readonly unknown[] | null;
  readonly reactions?: readonly unknown[] | null;
  readonly eventDetail?: unknown;
  readonly [key: string]: unknown;
}

export type TeamsAttachmentKind =
  | "file"
  | "image"
  | "card"
  | "quote"
  | "forward"
  | "tab"
  | "other";

export interface TeamsAttachment {
  readonly kind: TeamsAttachmentKind;
  readonly name?: string;
  readonly contentType?: string;
}

export interface TeamsReaction {
  readonly type: string;
  readonly name?: string;
  readonly userId?: string;
  readonly userName?: string;
  readonly byOwner?: boolean;
  readonly at: string;
}

export interface TeamsReactionContext {
  // Owner Entra object id of the account; absent = unknown (byOwner omitted).
  readonly ownerId?: string;
  // Lower-cased sender id -> display name (store.getSenderNamesForThreads).
  readonly names?: ReadonlyMap<string, string>;
}

type Rec = Readonly<Record<string, unknown>>;

const isRecord = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const nonEmpty = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;

export function parseTeamsPayload(raw: string | undefined): TeamsPayload | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? (parsed as TeamsPayload) : undefined;
  } catch {
    return undefined;
  }
}

const GRAPH_PREFIX = "#microsoft.graph.";
const DETAIL_SUFFIX = "EventMessageDetail";

// Same rule as item A's senderType "system": eventDetail is a JSON object.
export function teamsSystemEvent(p: TeamsPayload): string | undefined {
  const detail = p.eventDetail;
  if (!isRecord(detail)) return undefined;
  let type = nonEmpty(detail["@odata.type"]) ?? "";
  if (type.startsWith(GRAPH_PREFIX)) type = type.slice(GRAPH_PREFIX.length);
  if (type.endsWith(DETAIL_SUFFIX)) type = type.slice(0, -DETAIL_SUFFIX.length);
  return type === "" ? "unknown" : type;
}

interface RawAttachment {
  readonly id?: string;
  readonly attachment: TeamsAttachment;
}

function kindOf(contentType: string | undefined): TeamsAttachmentKind {
  if (contentType === undefined) return "other";
  if (contentType === "reference") return "file";
  if (contentType === "messageReference") return "quote";
  if (contentType === "forwardedMessageReference") return "forward";
  if (contentType === "tabReference") return "tab";
  if (contentType.startsWith("image/")) return "image";
  if (
    contentType.startsWith("application/vnd.microsoft.card.") ||
    contentType.startsWith("application/vnd.microsoft.teams.card.")
  ) {
    return "card";
  }
  return "other";
}

function toAttachment(v: unknown): RawAttachment | undefined {
  if (!isRecord(v)) return undefined;
  const contentType = nonEmpty(v.contentType);
  const name = nonEmpty(v.name);
  const id = nonEmpty(v.id);
  return {
    ...(id !== undefined && { id }),
    attachment: {
      kind: kindOf(contentType),
      ...(name !== undefined && { name }),
      ...(contentType !== undefined && { contentType }),
    },
  };
}

const IMAGE_MARKER = "[image]";
const VIDEO_MARKER = "[video]";

function marker(a: TeamsAttachment): string {
  switch (a.kind) {
    case "file":
      return a.name !== undefined ? `[file: ${a.name}]` : "[file]";
    case "tab":
      return a.name !== undefined ? `[tab: ${a.name}]` : "[tab]";
    case "image":
      return IMAGE_MARKER;
    case "card":
      return "[card]";
    case "quote":
      return "[quoted message]";
    case "forward":
      return "[forwarded message]";
    case "other":
      return "[attachment]";
  }
}

interface Analysis {
  readonly text: string | undefined;
  readonly attachments: readonly TeamsAttachment[];
}

function analyse(p: TeamsPayload): Analysis {
  const event = teamsSystemEvent(p);
  if (event !== undefined) {
    return { text: `[system event: ${event}]`, attachments: [] };
  }
  const raw = (Array.isArray(p.attachments) ? p.attachments : [])
    .map(toAttachment)
    .filter((a): a is RawAttachment => a !== undefined);
  const byId = new Map<string, RawAttachment>();
  for (const a of raw) if (a.id !== undefined) byId.set(a.id, a);

  const ordered: TeamsAttachment[] = [];
  const referenced = new Set<RawAttachment>();
  const body = isRecord(p.body) ? p.body : undefined;
  const content = typeof body?.content === "string" ? body.content : undefined;
  let text: string | undefined;
  if (content !== undefined && body?.contentType === "html") {
    text = htmlToText(content, {
      renderElement: (tag, attr) => {
        if (tag === "img") {
          ordered.push({ kind: "image" });
          return IMAGE_MARKER;
        }
        if (tag === "video") {
          ordered.push({ kind: "other" });
          return VIDEO_MARKER;
        }
        if (tag === "emoji") return attr("alt") ?? "";
        if (tag === "attachment") {
          const id = attr("id");
          const hit = id !== undefined ? byId.get(id) : undefined;
          if (hit === undefined) return "[attachment]";
          if (!referenced.has(hit)) {
            referenced.add(hit);
            ordered.push(hit.attachment);
          }
          return marker(hit.attachment);
        }
        return undefined;
      },
    });
  } else if (content !== undefined) {
    text = content;
  }

  const rest = raw.filter((a) => !referenced.has(a)).map((a) => a.attachment);
  ordered.push(...rest);
  if (rest.length > 0) {
    const lines = rest.map(marker).join("\n");
    text = text === undefined || text === "" ? lines : `${text}\n${lines}`;
  }
  return { text, attachments: ordered };
}

export function teamsBodyText(p: TeamsPayload): string | undefined {
  return analyse(p).text;
}

export function teamsAttachments(p: TeamsPayload): readonly TeamsAttachment[] | undefined {
  const list = analyse(p).attachments;
  return list.length > 0 ? list : undefined;
}

export function teamsReactions(
  p: TeamsPayload,
  ctx: TeamsReactionContext,
): readonly TeamsReaction[] | undefined {
  const owner = ctx.ownerId?.toLowerCase();
  const out: TeamsReaction[] = [];
  for (const r of Array.isArray(p.reactions) ? p.reactions : []) {
    if (!isRecord(r)) continue;
    const type = nonEmpty(r.reactionType);
    const at = nonEmpty(r.createdDateTime);
    if (type === undefined || at === undefined) continue;
    const name = nonEmpty(r.displayName);
    const identity = isRecord(r.user) ? r.user : undefined;
    const user = isRecord(identity?.user) ? identity.user : undefined;
    const userId = nonEmpty(user?.id);
    const key = userId?.toLowerCase();
    const userName = key !== undefined ? ctx.names?.get(key) : undefined;
    out.push({
      type,
      ...(name !== undefined && { name }),
      ...(userId !== undefined && { userId }),
      ...(userName !== undefined && { userName }),
      ...(key !== undefined && owner !== undefined && { byOwner: key === owner }),
      at,
    });
  }
  return out.length > 0 ? out : undefined;
}
