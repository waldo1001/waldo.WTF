export const DEFAULT_DB_PATH = "./data/lake.db";
export const DEFAULT_AUTH_DIR = "./data/auth";
export const DEFAULT_PORT = 8765;
export const DEFAULT_SYNC_INTERVAL_MS = 300_000;
export const DEFAULT_BIND_HOST = "127.0.0.1";
export const DEFAULT_WHATSAPP_DOWNLOADS_PATH = `${process.env.HOME ?? "."}/Downloads`;
export const DEFAULT_WHATSAPP_ARCHIVE_PATH = `${process.env.HOME ?? "."}/WhatsAppArchive`;
export const DEFAULT_WHATSAPP_ACCOUNT = "whatsapp-local";
export const DEFAULT_WATCHDOG_SINGLE_BLOCK_MS = 30_000;

export const LOGIN_FLOWS = ["interactive", "device-code"] as const;
// "interactive": browser sign-in (authorization code + PKCE). "device-code":
// the legacy flow, kept as an explicit fallback because tenants increasingly
// block it through Conditional Access.
export type LoginFlow = (typeof LOGIN_FLOWS)[number];
export const DEFAULT_LOGIN_FLOW: LoginFlow = "interactive";

export type Config = Readonly<{
  msClientId: string;
  bearerToken: string;
  dbPath: string;
  authDir: string;
  port: number;
  syncIntervalMs: number;
  bindHost: string;
  // Loopback-only listener that accepts the static bearer (for local headless
  // clients such as Jarvis). Never exposed via Tailscale Serve/Funnel.
  internalPort?: number;
  backfillDays?: number;
  whatsappDownloadsPath: string;
  whatsappArchivePath: string;
  whatsappAccount: string;
  whatsappWatch: boolean;
  watchdogDisabled: boolean;
  watchdogSingleBlockMs: number;
  loginFlow: LoginFlow;
  // Pins the localhost port of the interactive-login redirect listener so it
  // can be reached through an SSH port-forward. Unset: a free port is picked.
  loginPort?: number;
  // False inside an SSH session: a browser started on the remote host is not
  // the one the operator is looking at, so the sign-in URL is only printed.
  openBrowserOnLogin: boolean;
}>;

export class ConfigError extends Error {
  readonly missing: readonly string[];
  constructor(missing: readonly string[], message?: string) {
    super(message ?? `Missing required config: ${missing.join(", ")}`);
    this.name = "ConfigError";
    this.missing = missing;
  }
}

type Env = Readonly<Record<string, string | undefined>>;

const present = (v: string | undefined): v is string => v !== undefined && v !== "";

const parsePositiveInt = (raw: string, name: string): number => {
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError([name], `${name} must be a positive integer, got "${raw}"`);
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ConfigError([name], `${name} must be a positive integer, got "${raw}"`);
  }
  return n;
};

const MAX_PORT = 65_535;

const parseInternalPort = (raw: string, publicPort: number): number => {
  const n = parsePositiveInt(raw, "WALDO_INTERNAL_PORT");
  if (n > MAX_PORT) {
    throw new ConfigError(
      ["WALDO_INTERNAL_PORT"],
      `WALDO_INTERNAL_PORT must be <= ${MAX_PORT}, got "${raw}"`,
    );
  }
  if (n === publicPort) {
    throw new ConfigError(
      ["WALDO_INTERNAL_PORT"],
      `WALDO_INTERNAL_PORT must differ from WALDO_PORT (${publicPort})`,
    );
  }
  return n;
};

const parseLoginFlow = (raw: string): LoginFlow => {
  const flow = LOGIN_FLOWS.find((candidate) => candidate === raw);
  if (flow === undefined) {
    throw new ConfigError(
      ["WALDO_LOGIN_FLOW"],
      `WALDO_LOGIN_FLOW must be "interactive" or "device-code", got "${raw}"`,
    );
  }
  return flow;
};

const parseLoginPort = (raw: string): number => {
  const n = parsePositiveInt(raw, "WALDO_LOGIN_PORT");
  if (n > MAX_PORT) {
    throw new ConfigError(
      ["WALDO_LOGIN_PORT"],
      `WALDO_LOGIN_PORT must be <= ${MAX_PORT}, got "${raw}"`,
    );
  }
  return n;
};

export function loadConfig(env: Env): Config {
  const required = ["MS_CLIENT_ID", "BEARER_TOKEN"] as const;
  const missing = required.filter((k) => !present(env[k]));
  if (missing.length > 0) throw new ConfigError(missing);

  const port = present(env.WALDO_PORT)
    ? parsePositiveInt(env.WALDO_PORT, "WALDO_PORT")
    : DEFAULT_PORT;
  const internalPort = present(env.WALDO_INTERNAL_PORT)
    ? parseInternalPort(env.WALDO_INTERNAL_PORT, port)
    : undefined;
  const syncIntervalMs = present(env.WALDO_SYNC_INTERVAL_MS)
    ? parsePositiveInt(env.WALDO_SYNC_INTERVAL_MS, "WALDO_SYNC_INTERVAL_MS")
    : DEFAULT_SYNC_INTERVAL_MS;

  const backfillDays = present(env.WALDO_BACKFILL_DAYS)
    ? parsePositiveInt(env.WALDO_BACKFILL_DAYS, "WALDO_BACKFILL_DAYS")
    : undefined;

  const watchdogSingleBlockMs = present(env.WALDO_WATCHDOG_SINGLE_BLOCK_MS)
    ? parsePositiveInt(
        env.WALDO_WATCHDOG_SINGLE_BLOCK_MS,
        "WALDO_WATCHDOG_SINGLE_BLOCK_MS",
      )
    : DEFAULT_WATCHDOG_SINGLE_BLOCK_MS;

  const loginPort = present(env.WALDO_LOGIN_PORT)
    ? parseLoginPort(env.WALDO_LOGIN_PORT)
    : undefined;

  return {
    msClientId: env.MS_CLIENT_ID as string,
    bearerToken: env.BEARER_TOKEN as string,
    dbPath: present(env.WALDO_DB_PATH) ? env.WALDO_DB_PATH : DEFAULT_DB_PATH,
    authDir: present(env.WALDO_AUTH_DIR) ? env.WALDO_AUTH_DIR : DEFAULT_AUTH_DIR,
    port,
    syncIntervalMs,
    bindHost: present(env.WALDO_BIND_HOST) ? env.WALDO_BIND_HOST : DEFAULT_BIND_HOST,
    whatsappDownloadsPath: present(env.WALDO_WHATSAPP_DOWNLOADS_PATH)
      ? env.WALDO_WHATSAPP_DOWNLOADS_PATH
      : DEFAULT_WHATSAPP_DOWNLOADS_PATH,
    whatsappArchivePath: present(env.WALDO_WHATSAPP_ARCHIVE_PATH)
      ? env.WALDO_WHATSAPP_ARCHIVE_PATH
      : DEFAULT_WHATSAPP_ARCHIVE_PATH,
    whatsappAccount: present(env.WALDO_WHATSAPP_ACCOUNT)
      ? env.WALDO_WHATSAPP_ACCOUNT
      : DEFAULT_WHATSAPP_ACCOUNT,
    whatsappWatch: env.WALDO_WHATSAPP_WATCH === "true",
    watchdogDisabled: env.WALDO_WATCHDOG_DISABLED === "1",
    watchdogSingleBlockMs,
    loginFlow: present(env.WALDO_LOGIN_FLOW)
      ? parseLoginFlow(env.WALDO_LOGIN_FLOW)
      : DEFAULT_LOGIN_FLOW,
    ...(loginPort !== undefined ? { loginPort } : {}),
    openBrowserOnLogin: !present(env.SSH_CONNECTION),
    ...(backfillDays !== undefined ? { backfillDays } : {}),
    ...(internalPort !== undefined ? { internalPort } : {}),
  };
}
