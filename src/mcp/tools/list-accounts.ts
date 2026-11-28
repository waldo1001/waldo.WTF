import type { Clock } from "../../clock.js";
import type { MessageStore } from "../../store/message-store.js";
import type { AccountRecord } from "../../store/types.js";

export interface ProjectedAccount {
  readonly username: string;
  readonly displayName?: string;
  readonly addedAt: string;
  readonly lastSyncedAt?: string;
}

export interface ListAccountsResult {
  readonly count: number;
  readonly accounts: readonly ProjectedAccount[];
}

export const LIST_ACCOUNTS_TOOL = {
  name: "list_accounts",
  description:
    "Return every account Waldo has been logged into. Use this to enumerate available mailboxes before calling other tools. Read-only. `addedAt` is when the lake first saw the account and does not change; for accounts that existed before 2026-11-28 it is the first time the lake stored data for it (the original login date was not kept). `lastSyncedAt` is the last sync tick that found the account in the auth cache; absent = not synced since that change.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
} as const;

export async function handleListAccounts(
  store: MessageStore,
  _clock: Clock,
): Promise<ListAccountsResult> {
  const rows = await store.listAccounts();
  return {
    count: rows.length,
    accounts: rows.map(project),
  };
}

function project(a: AccountRecord): ProjectedAccount {
  return {
    username: a.username,
    ...(a.displayName !== undefined && { displayName: a.displayName }),
    addedAt: a.addedAt.toISOString(),
    ...(a.lastSyncedAt !== undefined && {
      lastSyncedAt: a.lastSyncedAt.toISOString(),
    }),
  };
}
