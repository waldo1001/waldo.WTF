import type { Account } from "../auth/types.js";
import type { Clock } from "../clock.js";
import type { Logger } from "../logger.js";
import type { MailStateFields, MessageStore } from "../store/message-store.js";
import type {
  FlagStatus,
  Importance,
  LiveMailLocation,
  MailLocation,
  Message,
  RemovedMailLocation,
} from "../store/types.js";
import type {
  GraphClient,
  GraphMessage,
  GraphMessageLocation,
  WellKnownMailFolder,
} from "../sources/graph.js";

// Jarvis D: Outlook mail state shared by syncInbox and syncSent.
// Plan: docs/plans/jarvis-D-mail-state.md (retention option C).

export const MAX_LOCATION_LOOKUPS_PER_TICK = 100;
export const STUB_HEAL_PER_TICK = 20;

const FLAG_STATUSES: ReadonlySet<string> = new Set(["notFlagged", "flagged", "complete"]);
const IMPORTANCES: ReadonlySet<string> = new Set(["low", "normal", "high"]);

// Graph sends a minimal {@odata.type, id, parentFolderId, isRead} payload
// for some state changes. Only a payload with receivedDateTime describes the
// whole mail; anything else must be merged, never upserted.
export function isFullPayload(g: GraphMessage): boolean {
  return typeof g.receivedDateTime === "string";
}

// The state keys the payload carries; an absent or invalid key stays
// unknown (and, on a merge, unchanged).
export function mailStateFrom(g: GraphMessage | GraphMessageLocation): MailStateFields {
  const flagStatus = g.flag?.flagStatus;
  const categories = g.categories;
  return {
    ...(typeof g.isRead === "boolean" && { isRead: g.isRead }),
    ...(typeof flagStatus === "string" &&
      FLAG_STATUSES.has(flagStatus) && { flagStatus: flagStatus as FlagStatus }),
    ...(typeof g.importance === "string" &&
      IMPORTANCES.has(g.importance) && { importance: g.importance as Importance }),
    ...(Array.isArray(categories) &&
      categories.every((c) => typeof c === "string") && { categories }),
  };
}

// Mail-state fields of a full payload row.
export function fullPayloadState(
  g: GraphMessage,
  location: LiveMailLocation,
): Partial<Message> {
  return {
    ...mailStateFrom(g),
    location,
    ...(typeof g.internetMessageId === "string" && {
      internetMessageId: g.internetMessageId,
    }),
  };
}

const FOLDER_LOCATIONS: readonly (readonly [WellKnownMailFolder, MailLocation])[] = [
  ["inbox", "inbox"],
  ["sentitems", "sentItems"],
  ["archive", "archive"],
  ["deleteditems", "deletedItems"],
  ["junkemail", "junk"],
];

// Well-known folder ids per account, resolved once per process (the
// scheduler keeps one instance). A folder the mailbox lacks is cached as
// absent; a failed resolution is not cached.
export class FolderIdCache {
  readonly #byAccount = new Map<string, ReadonlyMap<string, MailLocation>>();

  async locationOf(
    account: string,
    parentFolderId: string,
    graph: GraphClient,
    token: string,
  ): Promise<MailLocation> {
    let map = this.#byAccount.get(account);
    if (map === undefined) {
      const resolved = new Map<string, MailLocation>();
      for (const [name, location] of FOLDER_LOCATIONS) {
        const id = await graph.getWellKnownFolderId(name, token);
        if (id !== undefined) resolved.set(id, location);
      }
      map = resolved;
      this.#byAccount.set(account, map);
    }
    return map.get(parentFolderId) ?? "otherFolder";
  }
}

export interface OutlookFolderContext {
  readonly account: Account;
  readonly graph: GraphClient;
  readonly store: MessageStore;
  readonly clock: Clock;
  readonly token: string;
  readonly folder: LiveMailLocation;
  readonly folderCache: FolderIdCache;
  readonly maxLocationLookups: number;
  readonly toMessage: (g: GraphMessage, importedAt: Date) => Message;
}

export interface RemovalStats {
  removed: number;
  resolved: number;
  unresolved: number;
  lookups: number;
}

export const newRemovalStats = (): RemovalStats => ({
  removed: 0,
  resolved: 0,
  unresolved: 0,
  lookups: 0,
});

const rowId = (ctx: OutlookFolderContext, nativeId: string): string =>
  `outlook:${ctx.account.username}:${nativeId}`;

// One delta page: full payloads upsert, partial payloads merge, removals
// become tombstones (or go, when the mail is back in this folder).
// Returns the number of rows added or updated.
export async function applyOutlookDeltaPage(
  ctx: OutlookFolderContext,
  values: readonly GraphMessage[],
  importedAt: Date,
  stats: RemovalStats,
): Promise<number> {
  const toUpsert: Message[] = [];
  const partials: GraphMessage[] = [];
  const removedIds: string[] = [];
  for (const g of values) {
    if (g["@removed"] !== undefined) removedIds.push(rowId(ctx, g.id));
    else if (isFullPayload(g)) toUpsert.push(ctx.toMessage(g, importedAt));
    else partials.push(g);
  }
  let changed = 0;
  if (toUpsert.length > 0) {
    const r = await ctx.store.upsertMessages(toUpsert);
    changed += r.added + r.updated;
  }
  for (const g of partials) {
    const ok = await ctx.store.patchMessageState(rowId(ctx, g.id), {
      ...mailStateFrom(g),
      rawJsonPatch: JSON.stringify(g),
      importedAt,
    });
    if (ok) changed++;
  }
  if (removedIds.length > 0) await resolveRemovals(ctx, removedIds, stats);
  return changed;
}

async function resolveRemovals(
  ctx: OutlookFolderContext,
  ids: readonly string[],
  stats: RemovalStats,
): Promise<void> {
  const known = await ctx.store.getInternetMessageIds(ids);
  const at = ctx.clock.now();
  for (const id of ids) {
    if (!known.has(id)) continue;
    const imid = known.get(id);
    let outcome: Outcome = { location: "removed" };
    if (imid !== undefined && stats.lookups < ctx.maxLocationLookups) {
      stats.lookups++;
      outcome = await whereIsItNow(ctx, imid);
    }
    stats.removed++;
    if (outcome.location === "backInFolder") {
      await ctx.store.deleteMessages([id]);
      stats.resolved++;
      continue;
    }
    await ctx.store.tombstoneMessage({
      id,
      location: outcome.location,
      at,
      ...(outcome.state !== undefined && { state: outcome.state }),
    });
    if (outcome.location === "removed") stats.unresolved++;
    else stats.resolved++;
  }
}

type Outcome =
  | { readonly location: "backInFolder" }
  | { readonly location: RemovedMailLocation; readonly state?: MailStateFields };

async function whereIsItNow(ctx: OutlookFolderContext, imid: string): Promise<Outcome> {
  try {
    const hits = await ctx.graph.findMessagesByInternetMessageId(imid, ctx.token);
    let found: { hit: GraphMessageLocation; location: RemovedMailLocation } | undefined;
    for (const hit of hits) {
      const location =
        hit.parentFolderId === undefined
          ? "otherFolder"
          : await ctx.folderCache.locationOf(
              ctx.account.username,
              hit.parentFolderId,
              ctx.graph,
              ctx.token,
            );
      if (location === ctx.folder) return { location: "backInFolder" };
      // A copy in the other synced folder is a separate row (e.g. the Sent
      // Items copy of a mail to self), not where this mail went.
      if (location === "inbox" || location === "sentItems") continue;
      found ??= { hit, location };
    }
    if (found === undefined) return { location: "deleted" };
    return { location: found.location, state: mailStateFrom(found.hit) };
  } catch {
    // Destination unknown; the sync tick must not fail on it.
    return { location: "removed" };
  }
}

export function logRemovals(
  logger: Logger | undefined,
  folder: LiveMailLocation,
  stats: RemovalStats,
): void {
  if (logger === undefined || stats.removed === 0) return;
  logger.info(
    `outlook sync removals: folder=${folder} removed=${stats.removed} ` +
      `resolved=${stats.resolved} unresolved=${stats.unresolved}`,
  );
}

// Rows clobbered by a minimal payload before Jarvis D (161 live, measured
// 2026-11-28). The row still exists, so the inbox delta never reported it
// removed and its Graph id should still be valid.
export async function healOutlookStubs(
  ctx: OutlookFolderContext,
  limit: number,
  logger: Logger | undefined,
): Promise<void> {
  const stubs = await ctx.store.listOutlookStubs(ctx.account.username, limit);
  let healed = 0;
  let gone = 0;
  let failed = 0;
  for (const stub of stubs) {
    try {
      const g = await ctx.graph.getMessage(stub.nativeId, ctx.token);
      if (g === undefined) {
        await ctx.store.tombstoneMessage({
          id: stub.id,
          location: "removed",
          at: ctx.clock.now(),
        });
        gone++;
      } else if (isFullPayload(g)) {
        await ctx.store.upsertMessages([ctx.toMessage(g, ctx.clock.now())]);
        healed++;
      } else {
        failed++;
      }
    } catch {
      failed++;
    }
  }
  if (logger !== undefined && stubs.length > 0) {
    logger.info(`outlook stub heal: healed=${healed} gone=${gone} failed=${failed}`);
  }
}
