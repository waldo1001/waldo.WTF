export interface GraphRecipient {
  emailAddress?: { name?: string; address?: string };
}

export interface GraphMessage {
  id: string;
  receivedDateTime: string;
  subject: string | null;
  conversationId?: string;
  from?: { emailAddress: { name: string; address: string } };
  body?: { contentType: "text" | "html"; content: string };
  // Full payloads carry these; minimal state-change deltas do not.
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  bccRecipients?: GraphRecipient[];
  // Jarvis D: mail state. Full payloads carry all of them; a minimal
  // state-change delta carries only the changed ones plus id and
  // parentFolderId (and no receivedDateTime).
  isRead?: boolean;
  flag?: { flagStatus?: string };
  categories?: string[];
  importance?: string;
  parentFolderId?: string;
  internetMessageId?: string;
  "@removed"?: { reason: string };
}

// Jarvis D: result of the "where is this mail now" lookup.
export interface GraphMessageLocation {
  id: string;
  parentFolderId?: string;
  isRead?: boolean;
  flag?: { flagStatus?: string };
  categories?: string[];
  importance?: string;
}

export type WellKnownMailFolder =
  | "inbox"
  | "sentitems"
  | "archive"
  | "deleteditems"
  | "junkemail";

export interface GraphDeltaResponse {
  value: GraphMessage[];
  "@odata.nextLink"?: string;
  "@odata.deltaLink"?: string;
}

export interface GraphClient {
  /**
   * Fetch a delta page. `url` is either the initial endpoint
   * (`/me/mailFolders/inbox/messages/delta`) or a nextLink/deltaLink from a
   * prior call. Implementations MUST NOT mutate `url`.
   *
   * Error mapping (real HTTP impl will translate; fakes throw directly):
   * - HTTP 401 → TokenExpiredError (caller should refresh the token)
   * - HTTP 429 → GraphRateLimitedError (caller should back off)
   * - HTTP 410 → DeltaTokenInvalidError (caller must restart full sync)
   */
  getDelta(url: string, token: string): Promise<GraphDeltaResponse>;

  /** Jarvis D. GET /me/messages/{id}; undefined on 404. */
  getMessage(id: string, token: string): Promise<GraphMessage | undefined>;

  /**
   * Jarvis D. Find a mail in any folder by internetMessageId (Graph ids
   * change on a folder move). [] when it is no longer in the mailbox.
   */
  findMessagesByInternetMessageId(
    internetMessageId: string,
    token: string,
  ): Promise<GraphMessageLocation[]>;

  /** Jarvis D. Id of a well-known folder; undefined on 404 (e.g. no archive). */
  getWellKnownFolderId(
    name: WellKnownMailFolder,
    token: string,
  ): Promise<string | undefined>;
}

export class TokenExpiredError extends Error {}

export class GraphRateLimitedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(`graph rate limited, retry after ${retryAfterSeconds}s`);
  }
}

export class DeltaTokenInvalidError extends Error {}
