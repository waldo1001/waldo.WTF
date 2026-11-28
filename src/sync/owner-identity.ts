import type { MessageStore } from "../store/message-store.js";
import type { MessageRecipients, SenderType } from "../store/types.js";

export interface TeamsSender {
  readonly senderType?: SenderType;
  readonly senderId?: string;
  readonly senderName?: string;
}

export interface TeamsFromLike {
  readonly from?: {
    readonly user?: { readonly id?: string; readonly displayName?: string } | null;
    readonly application?: { readonly id?: string; readonly displayName?: string } | null;
  } | null;
  readonly eventDetail?: unknown;
}

export interface GraphRecipientLike {
  readonly emailAddress?: { readonly name?: string; readonly address?: string };
}

export interface OutlookRecipientsLike {
  readonly toRecipients?: readonly GraphRecipientLike[];
  readonly ccRecipients?: readonly GraphRecipientLike[];
  readonly bccRecipients?: readonly GraphRecipientLike[];
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// MSAL homeAccountId is "<objectId>.<tenantId>". The object id is the same
// Entra id Teams puts in from.user.id for the owner's home-tenant chats.
// Anything else yields undefined: the owner flag then stays unknown, it is
// never guessed from display names.
export function ownerObjectIdFrom(account: { readonly homeAccountId: string }): string | undefined {
  const parts = account.homeAccountId.split(".");
  if (parts.length !== 2) return undefined;
  const [oid, tid] = parts as [string, string];
  if (!GUID.test(oid) || !GUID.test(tid)) return undefined;
  return oid.toLowerCase();
}

const nonEmpty = (v: string | undefined | null): v is string =>
  typeof v === "string" && v !== "";

// "system" iff the message has eventDetail (shared rule with item C's
// systemEvent). from null without eventDetail (deleted message) = unknown.
export function teamsSenderFrom(t: TeamsFromLike): TeamsSender {
  if (t.eventDetail !== undefined && t.eventDetail !== null) {
    return { senderType: "system" };
  }
  const user = t.from?.user;
  if (user !== undefined && user !== null && nonEmpty(user.id)) {
    return { senderType: "user", senderId: user.id };
  }
  const app = t.from?.application;
  if (app !== undefined && app !== null) {
    return {
      senderType: "application",
      ...(nonEmpty(app.id) && { senderId: app.id }),
      ...(nonEmpty(app.displayName) && { senderName: app.displayName }),
    };
  }
  return {};
}

export function teamsByOwner(
  sender: TeamsSender,
  ownerObjectId: string | undefined,
): boolean | undefined {
  if (sender.senderType === "application" || sender.senderType === "system") {
    return false;
  }
  if (sender.senderType !== "user" || sender.senderId === undefined) return undefined;
  if (ownerObjectId === undefined) return undefined;
  return sender.senderId.toLowerCase() === ownerObjectId.toLowerCase();
}

const toRecipients = (
  list: readonly GraphRecipientLike[] | undefined,
): MessageRecipients["to"] => {
  if (!Array.isArray(list)) return [];
  const out: { name?: string; email: string }[] = [];
  for (const r of list) {
    const email = r.emailAddress?.address;
    if (!nonEmpty(email)) continue;
    const name = r.emailAddress?.name;
    out.push(nonEmpty(name) ? { name, email } : { email });
  }
  return out;
};

// Recipients are "known" only when the Graph payload carried toRecipients;
// minimal state-change deltas do not, and then they stay unknown.
export function outlookRecipientsFrom(g: OutlookRecipientsLike): MessageRecipients | undefined {
  if (!Array.isArray(g.toRecipients)) return undefined;
  return {
    to: toRecipients(g.toRecipients),
    cc: toRecipients(g.ccRecipients),
    bcc: toRecipients(g.bccRecipients),
  };
}

// Inbox rows: owner iff the From address is the account username. Mail the
// owner sent from an alias counts as false (accepted limit, plan A Q2).
export function outlookByOwner(
  senderEmail: string | undefined,
  accountUsername: string,
): boolean | undefined {
  if (senderEmail === undefined) return undefined;
  return senderEmail.toLowerCase() === accountUsername.toLowerCase();
}

// Run at the start of each Teams / Teams-channel sync: persist the owner
// object id on the account (read-time owner checks, e.g. reactions) and
// resolve rows synced before the owner id was known. Idempotent; a no-op
// when the owner id cannot be derived.
export async function resolveTeamsOwner(
  store: MessageStore,
  account: { readonly username: string; readonly homeAccountId: string },
  source: "teams" | "teams-channel",
): Promise<void> {
  const ownerObjectId = ownerObjectIdFrom(account);
  if (ownerObjectId === undefined) return;
  await store.setAccountOwnerObjectId(account.username, ownerObjectId);
  await store.markTeamsOwner({
    account: account.username,
    source,
    ownerSenderId: ownerObjectId,
  });
}
