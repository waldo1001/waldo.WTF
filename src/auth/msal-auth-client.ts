import {
  PublicClientApplication,
  type AuthenticationResult,
  type AccountInfo as MsalAccountInfoReal,
} from "@azure/msal-node";
import type {
  AuthClient,
  GetTokenOptions,
  LoginInteractiveOptions,
} from "./auth-client.js";
import type { BrowserOpener } from "./browser-opener.js";
import { AuthError, type AccessToken, type Account } from "./types.js";
import { TokenCacheStore } from "./token-cache-store.js";

export const DEFAULT_AUTHORITY = "https://login.microsoftonline.com/common";
export const YAMMER_SCOPE = "https://api.yammer.com/user_impersonation";
export const SCOPES = ["Mail.Read", "Chat.Read"] as const;
export const TEAMS_CHANNEL_SCOPES = [
  "Team.ReadBasic.All",
  "Channel.ReadBasic.All",
  "ChannelMessage.Read.All",
] as const;
// Calendar is per-account opt-in (calendar-overview.md's cross-cutting
// decision): this scope is requested ONLY at --calendar-enable time for
// the specific account being enabled, never merged into base SCOPES —
// that separation is what keeps non-opted-in accounts from ever being
// re-prompted for consent.
export const CALENDAR_SCOPES = ["Calendars.Read"] as const;
// Transcripts are opt-in on top of calendar (calendar-transcripts.md's
// per-account opt-in decision): requested ONLY at --transcripts-enable
// time, alongside the account's existing SCOPES + CALENDAR_SCOPES
// (incremental delegated consent — Entra treats the combined re-request
// as one grant). Never merged into CALENDAR_SCOPES — an account can have
// calendar without transcripts.
// Two grants, both delegated: OnlineMeetings.Read turns a calendar event's
// joinUrl into the onlineMeeting resource id the transcript endpoints
// require (calendarView never returns that id), and
// OnlineMeetingTranscript.Read.All reads the transcript itself. Only the
// latter needs tenant-admin consent.
export const TRANSCRIPT_SCOPES = [
  "OnlineMeetings.Read",
  "OnlineMeetingTranscript.Read.All",
] as const;

export function vivaAuthorityFor(tenantId: string): string {
  return `https://login.microsoftonline.com/${tenantId}/`;
}

export function teamsAuthorityFor(tenantId: string): string {
  return `https://login.microsoftonline.com/${tenantId}/`;
}

export { isConsentRequiredError } from "./consent-error.js";

// The browser usually holds several signed-in accounts. Without the picker
// Entra silently signs in whichever session it prefers, which may not be the
// account being added.
const ACCOUNT_PICKER_PROMPT = "select_account";

// Azure CLI's public first-party client ID. It is pre-consented globally by
// Microsoft, which means device-code login against external tenants where our
// own app registration would be blocked by "Admin consent required" works
// without any admin intervention. Used exclusively for the Yammer/Viva Engage
// per-tenant auth path — Outlook/Teams still use the project's own clientId.
// Source: public Azure CLI repository; this identifier is not a secret.
export const YAMMER_PUBLIC_CLIENT_ID = "04b07795-8ddb-461a-bbee-02f9e1bf7b46";

interface MsalAccountInfo {
  readonly username: string;
  readonly homeAccountId: string;
  readonly tenantId: string;
}

interface MsalAuthResult {
  readonly accessToken: string;
  readonly expiresOn: Date | null;
  readonly account: MsalAccountInfo;
}

interface MsalDeviceCodeResponse {
  readonly message: string;
}

interface MsalTokenCacheContext {
  readonly cacheHasChanged: boolean;
  readonly tokenCache: {
    deserialize(serialized: string): void;
    serialize(): string;
  };
}

interface MsalCachePlugin {
  beforeCacheAccess(ctx: MsalTokenCacheContext): Promise<void>;
  afterCacheAccess(ctx: MsalTokenCacheContext): Promise<void>;
}

export interface MsalLikePca {
  getAllAccounts(): MsalAccountInfo[] | Promise<MsalAccountInfo[]>;
  acquireTokenSilent(req: {
    account: MsalAccountInfo;
    scopes: readonly string[];
    authority?: string;
    forceRefresh?: boolean;
  }): Promise<MsalAuthResult>;
  acquireTokenByDeviceCode(req: {
    scopes: readonly string[];
    deviceCodeCallback: (r: MsalDeviceCodeResponse) => void;
  }): Promise<{ account: MsalAccountInfo }>;
  acquireTokenInteractive(req: {
    scopes: readonly string[];
    prompt: string;
    preferredPort?: number;
    openBrowser: (url: string) => Promise<void>;
  }): Promise<{ account: MsalAccountInfo }>;
}

export interface MsalAuthClientOptions {
  readonly clientId: string;
  readonly authority?: string;
  readonly cacheStore: TokenCacheStore;
  readonly pca?: MsalLikePca;
  // Unset: interactive login only prints the sign-in URL.
  readonly openBrowser?: BrowserOpener;
}

const toAccount = (info: MsalAccountInfo): Account => ({
  username: info.username,
  homeAccountId: info.homeAccountId,
  tenantId: info.tenantId,
});

export class MsalAuthClient implements AuthClient {
  private readonly pca: MsalLikePca;
  readonly authority: string;
  private readonly openBrowser: BrowserOpener | undefined;

  constructor(opts: MsalAuthClientOptions) {
    this.authority = opts.authority ?? DEFAULT_AUTHORITY;
    this.openBrowser = opts.openBrowser;
    if (opts.pca) {
      this.pca = opts.pca;
      return;
    }
    const real = new PublicClientApplication({
      auth: {
        clientId: opts.clientId,
        authority: this.authority,
      },
      cache: {
        cachePlugin: MsalAuthClient.buildCachePlugin(opts.cacheStore),
      },
    });
    this.pca = {
      getAllAccounts: () => real.getAllAccounts() as Promise<MsalAccountInfo[]>,
      /* v8 ignore start -- thin MSAL adapter; verified via manual smoke run @preserve */
      acquireTokenSilent: async (req) => {
        const r = (await real.acquireTokenSilent({
          account: req.account as MsalAccountInfoReal,
          scopes: [...req.scopes],
          ...(req.authority !== undefined && { authority: req.authority }),
          ...(req.forceRefresh !== undefined && { forceRefresh: req.forceRefresh }),
        })) as AuthenticationResult;
        return {
          accessToken: r.accessToken,
          expiresOn: r.expiresOn,
          account: r.account as MsalAccountInfo,
        };
      },
      acquireTokenByDeviceCode: async (req) => {
        const r = (await real.acquireTokenByDeviceCode({
          scopes: [...req.scopes],
          deviceCodeCallback: req.deviceCodeCallback,
        })) as AuthenticationResult | null;
        if (!r || !r.account) {
          throw new AuthError("device-code-failed", "MSAL returned no account");
        }
        return { account: r.account as MsalAccountInfo };
      },
      acquireTokenInteractive: async (req) => {
        const r = (await real.acquireTokenInteractive({
          scopes: [...req.scopes],
          prompt: req.prompt,
          openBrowser: req.openBrowser,
          ...(req.preferredPort !== undefined && {
            preferredPort: req.preferredPort,
          }),
        })) as AuthenticationResult | null;
        if (!r || !r.account) {
          throw new AuthError("interactive-failed", "MSAL returned no account");
        }
        return { account: r.account as MsalAccountInfo };
      },
      /* v8 ignore stop -- @preserve */
    };
  }

  async listAccounts(): Promise<readonly Account[]> {
    const infos = await this.pca.getAllAccounts();
    return infos.map(toAccount);
  }

  async getTokenSilent(
    account: Account,
    options?: GetTokenOptions,
  ): Promise<AccessToken> {
    try {
      const res = await this.pca.acquireTokenSilent({
        account: {
          username: account.username,
          homeAccountId: account.homeAccountId,
          tenantId: account.tenantId,
        },
        scopes: options?.scopes ?? SCOPES,
        ...(options?.authority !== undefined && { authority: options.authority }),
        ...(options?.forceRefresh !== undefined && {
          forceRefresh: options.forceRefresh,
        }),
      });
      return {
        token: res.accessToken,
        expiresOn: res.expiresOn ?? new Date(0),
        account,
      };
    } catch (err) {
      throw new AuthError("silent-failed", "MSAL silent token acquisition failed", {
        cause: err,
      });
    }
  }

  async loginWithDeviceCode(
    onPrompt: (message: string) => void,
    options?: { scopes?: readonly string[] },
  ): Promise<Account> {
    try {
      const res = await this.pca.acquireTokenByDeviceCode({
        scopes: options?.scopes ?? SCOPES,
        deviceCodeCallback: (r) => onPrompt(r.message),
      });
      return toAccount(res.account);
    } catch (err) {
      throw new AuthError("device-code-failed", "MSAL device-code login failed", {
        cause: err,
      });
    }
  }

  async loginInteractive(
    onPrompt: (message: string) => void,
    options?: LoginInteractiveOptions,
  ): Promise<Account> {
    const openBrowser = this.openBrowser;
    try {
      const res = await this.pca.acquireTokenInteractive({
        scopes: options?.scopes ?? SCOPES,
        prompt: ACCOUNT_PICKER_PROMPT,
        ...(options?.port !== undefined && { preferredPort: options.port }),
        openBrowser: async (url) => {
          onPrompt(`Open this URL in a browser to sign in:\n${url}`);
          if (openBrowser === undefined) return;
          try {
            await openBrowser(url);
          } catch {
            // The URL is already printed, so the user can still open it by
            // hand (headless host, SSH session, no default browser).
          }
        },
      });
      return toAccount(res.account);
    } catch (err) {
      throw new AuthError("interactive-failed", "MSAL interactive login failed", {
        cause: err,
      });
    }
  }

  static buildCachePlugin(store: TokenCacheStore): MsalCachePlugin {
    return {
      async beforeCacheAccess(ctx) {
        const data = await store.load();
        if (data !== null) ctx.tokenCache.deserialize(data);
      },
      async afterCacheAccess(ctx) {
        if (ctx.cacheHasChanged) {
          await store.save(ctx.tokenCache.serialize());
        }
      },
    };
  }
}
