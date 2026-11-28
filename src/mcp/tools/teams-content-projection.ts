// Jarvis C: read-time Teams extras (attachments, reactions, systemEvent),
// derived from messages.raw_json. raw_json is rewritten on every Teams
// re-sync, so reactions are always current without a column or backfill.
// Shared by search, get_thread and get_recent_activity, like
// identity-projection.ts.
import type { MessageStore } from "../../store/message-store.js";
import type { Message } from "../../store/types.js";
import {
  parseTeamsPayload,
  teamsAttachments,
  teamsReactions,
  teamsSystemEvent,
  type TeamsAttachment,
  type TeamsPayload,
  type TeamsReaction,
} from "../../text/teams-content.js";

export interface ProjectedTeamsContent {
  readonly attachments?: readonly TeamsAttachment[];
  readonly reactions?: readonly TeamsReaction[];
  readonly systemEvent?: string;
}

export interface TeamsContentContext {
  // Parsed payload per message id (Teams sources with a parseable raw_json).
  readonly payloads: ReadonlyMap<string, TeamsPayload>;
  // Account -> owner Entra object id, for accounts whose id is known.
  readonly ownerIds: ReadonlyMap<string, string>;
  // Lower-cased sender id -> display name, from the reacted threads.
  readonly names: ReadonlyMap<string, string>;
}

export const TEAMS_CONTENT_FIELDS_DESCRIPTION = [
  "Teams content (Teams and Teams channel messages; each field is omitted when absent):",
  "- `body` / `snippet` are plain text. Inline images read `[image]`, inline videos `[video]`, files `[file: <name>]`, cards `[card]`, quotes `[quoted message]`, forwards `[forwarded message]`, other attachments `[attachment]`, system events `[system event: <type>]`. An image-only message is just `[image]`.",
  "- `attachments`: array of {kind, name?, contentType?}, kind one of file | image | card | quote | forward | tab | other, in body order. On a Teams message, absent = no attachments and no inline images. On other sources absent = not reported (unknown), not \"none\".",
  "- `reactions`: array of {type, name?, userId?, userName?, byOwner?, at}. `type` is the emoji, `name` its label (\"Like\"), `at` when it was given. `userName` is resolved from the reactor's own messages in the same thread; absent = not resolvable. `byOwner`: true = the account owner reacted, false = someone else; absent = owner unknown. On a Teams message, absent `reactions` = no reactions; on other sources = not reported. A new reaction does not change `sentAt`.",
  "- `systemEvent`: the event type of a Teams system message (e.g. \"callEnded\", \"membersAdded\"; \"unknown\" when Teams gives no type). Absent = a regular message. Present exactly when `senderType` is \"system\".",
].join("\n");

export const EXCLUDE_SYSTEM_EVENTS_DESCRIPTION =
  "If true, leave out Teams system events (calls started/ended, members added, ...; the messages that carry `systemEvent`) before the limit is applied. Default false (they are included). Recommended for triage.";

const isTeamsSource = (m: Message): boolean =>
  m.source === "teams" || m.source === "teams-channel";

export async function loadTeamsContentContext(
  store: Pick<MessageStore, "getAccountOwnerObjectId" | "getSenderNamesForThreads">,
  messages: readonly Message[],
): Promise<TeamsContentContext> {
  const payloads = new Map<string, TeamsPayload>();
  const accounts = new Set<string>();
  const threads = new Set<string>();
  for (const m of messages) {
    if (!isTeamsSource(m)) continue;
    const p = parseTeamsPayload(m.rawJson);
    if (p === undefined) continue;
    payloads.set(m.id, p);
    if (Array.isArray(p.reactions) && p.reactions.length > 0) {
      accounts.add(m.account);
      if (m.threadId !== undefined) threads.add(m.threadId);
    }
  }
  const ownerIds = new Map<string, string>();
  for (const account of accounts) {
    const id = await store.getAccountOwnerObjectId(account);
    if (id !== undefined) ownerIds.set(account, id);
  }
  const names =
    threads.size > 0
      ? await store.getSenderNamesForThreads([...threads])
      : new Map<string, string>();
  return { payloads, ownerIds, names };
}

export function projectTeamsContent(
  m: Message,
  ctx: TeamsContentContext,
): ProjectedTeamsContent {
  const p = ctx.payloads.get(m.id);
  if (p === undefined) return {};
  const systemEvent = teamsSystemEvent(p);
  const attachments = teamsAttachments(p);
  const ownerId = ctx.ownerIds.get(m.account);
  const reactions = teamsReactions(p, {
    names: ctx.names,
    ...(ownerId !== undefined && { ownerId }),
  });
  return {
    ...(attachments !== undefined && { attachments }),
    ...(reactions !== undefined && { reactions }),
    ...(systemEvent !== undefined && { systemEvent }),
  };
}
