import type { AuthClient } from "../auth/auth-client.js";
import type { Account } from "../auth/types.js";
import type { Clock } from "../clock.js";
import type { MessageStore } from "../store/message-store.js";
import type { Message } from "../store/types.js";
import type { GraphClient, GraphMessage } from "../sources/graph.js";
import { htmlToText } from "../text/html-to-text.js";
import type { Logger } from "../logger.js";
import {
  applyOutlookDeltaPage,
  FolderIdCache,
  fullPayloadState,
  healOutlookStubs,
  logRemovals,
  MAX_LOCATION_LOOKUPS_PER_TICK,
  newRemovalStats,
  STUB_HEAL_PER_TICK,
  type OutlookFolderContext,
} from "./outlook-mail-state.js";
import { outlookByOwner, outlookRecipientsFrom } from "./owner-identity.js";

export const DEFAULT_INBOX_DELTA_ENDPOINT =
  "/me/mailFolders/inbox/messages/delta";

export interface SyncInboxDeps {
  readonly account: Account;
  readonly auth: AuthClient;
  readonly graph: GraphClient;
  readonly store: MessageStore;
  readonly clock: Clock;
  readonly deltaEndpoint?: string;
  readonly backfillDays?: number;
  // Jarvis D. logger: the removed-count line; folderCache: well-known
  // folder ids, shared across ticks by the scheduler.
  readonly logger?: Logger;
  readonly folderCache?: FolderIdCache;
  readonly maxLocationLookups?: number;
  readonly stubHealPerTick?: number;
}

export interface SyncInboxResult {
  readonly added: number;
  readonly removed: number;
}

const toMessage = (
  g: GraphMessage,
  accountUsername: string,
  importedAt: Date,
): Message => {
  const body = g.body;
  const recipients = outlookRecipientsFrom(g);
  const msg: Message = {
    id: `outlook:${accountUsername}:${g.id}`,
    source: "outlook",
    account: accountUsername,
    nativeId: g.id,
    sentAt: g.receivedDateTime ? new Date(g.receivedDateTime) : importedAt,
    importedAt,
    rawJson: JSON.stringify(g),
    ...fullPayloadState(g, "inbox"),
    ...(recipients !== undefined && { recipients }),
    ...(g.conversationId !== undefined ? { threadId: g.conversationId } : {}),
    ...(g.subject !== null && g.subject !== undefined
      ? { threadName: g.subject }
      : {}),
  };
  if (g.from) {
    const byOwner = outlookByOwner(g.from.emailAddress.address, accountUsername);
    return {
      ...msg,
      senderName: g.from.emailAddress.name,
      senderEmail: g.from.emailAddress.address,
      ...(byOwner !== undefined && { byOwner }),
      ...(byOwner === true && { fromMe: true }),
      ...(body?.contentType === "text" ? { body: body.content } : {}),
      ...(body?.contentType === "html"
        ? { bodyHtml: body.content, body: htmlToText(body.content) }
        : {}),
    };
  }
  return msg;
};

export async function syncInbox(deps: SyncInboxDeps): Promise<SyncInboxResult> {
  const { account, auth, graph, store, clock } = deps;
  const token = await auth.getTokenSilent(account);

  const existing = await store.getSyncState(account.username, "outlook");
  const baseEndpoint = deps.deltaEndpoint ?? DEFAULT_INBOX_DELTA_ENDPOINT;
  let url: string;
  if (existing?.deltaToken !== undefined) {
    url = existing.deltaToken;
  } else if (deps.backfillDays !== undefined) {
    const cutoff = new Date(
      clock.now().getTime() - deps.backfillDays * 86_400_000,
    ).toISOString();
    url = `${baseEndpoint}?$filter=${encodeURIComponent(`receivedDateTime ge ${cutoff}`)}`;
  } else {
    url = baseEndpoint;
  }

  const ctx: OutlookFolderContext = {
    account,
    graph,
    store,
    clock,
    token: token.token,
    folder: "inbox",
    folderCache: deps.folderCache ?? new FolderIdCache(),
    maxLocationLookups: deps.maxLocationLookups ?? MAX_LOCATION_LOOKUPS_PER_TICK,
    toMessage: (g, importedAt) => toMessage(g, account.username, importedAt),
  };
  const stats = newRemovalStats();
  let added = 0;
  let finalDeltaLink: string | undefined;

  for (;;) {
    const res = await graph.getDelta(url, token.token);
    added += await applyOutlookDeltaPage(ctx, res.value, clock.now(), stats);
    if (res["@odata.nextLink"]) {
      url = res["@odata.nextLink"];
      continue;
    }
    finalDeltaLink = res["@odata.deltaLink"];
    break;
  }
  logRemovals(deps.logger, "inbox", stats);
  await healOutlookStubs(ctx, deps.stubHealPerTick ?? STUB_HEAL_PER_TICK, deps.logger);

  await store.setSyncState({
    account: account.username,
    source: "outlook",
    ...(finalDeltaLink !== undefined ? { deltaToken: finalDeltaLink } : {}),
    lastSyncAt: clock.now(),
  });

  return { added, removed: stats.removed };
}
