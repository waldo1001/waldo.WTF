import type { AccessToken, Account } from "./types.js";

export interface GetTokenOptions {
  readonly scopes?: readonly string[];
  readonly authority?: string;
  readonly forceRefresh?: boolean;
}

export interface LoginWithDeviceCodeOptions {
  readonly scopes?: readonly string[];
}

export interface LoginInteractiveOptions {
  readonly scopes?: readonly string[];
  // Pins the localhost port of the redirect listener, so the listener can be
  // reached through an SSH port-forward. Unset: a free port is picked.
  readonly port?: number;
}

export interface AuthClient {
  listAccounts(): Promise<readonly Account[]>;
  getTokenSilent(
    account: Account,
    options?: GetTokenOptions,
  ): Promise<AccessToken>;
  loginWithDeviceCode(
    onPrompt: (message: string) => void,
    options?: LoginWithDeviceCodeOptions,
  ): Promise<Account>;
  // Browser sign-in (authorization code + PKCE on a localhost redirect).
  // `onPrompt` always receives the sign-in URL, so the login also works when
  // no browser can be opened on this machine. Rejects with
  // AuthError("interactive-failed").
  loginInteractive(
    onPrompt: (message: string) => void,
    options?: LoginInteractiveOptions,
  ): Promise<Account>;
}
