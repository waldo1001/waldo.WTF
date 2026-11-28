import * as path from "node:path";
import Database from "better-sqlite3";
import { config as loadDotenv } from "dotenv";
import { loadConfig, type Config } from "./config.js";
import { systemClock, type Clock } from "./clock.js";
import {
  MsalAuthClient,
  YAMMER_PUBLIC_CLIENT_ID,
} from "./auth/msal-auth-client.js";
import { TokenCacheStore } from "./auth/token-cache-store.js";
import type { FileSystem } from "./fs.js";
import { nodeFileSystem } from "./fs-node.js";
import type { AuthClient } from "./auth/auth-client.js";
import type { MessageStore } from "./store/message-store.js";
import type { GraphClient } from "./sources/graph.js";
import { HttpGraphClient } from "./sources/http-graph-client.js";
import type { TeamsClient } from "./sources/teams.js";
import { HttpTeamsClient } from "./sources/http-teams-client.js";
import type { TeamsChannelClient } from "./sources/teams-channel.js";
import { HttpTeamsChannelClient } from "./sources/http-teams-channel-client.js";
import type { VivaClient } from "./sources/viva.js";
import { HttpYammerClient } from "./sources/http-yammer-client.js";
import type { CalendarClient } from "./sources/calendar.js";
import { HttpCalendarClient } from "./sources/http-calendar-client.js";
import type { TranscriptClient } from "./sources/transcript.js";
import { HttpTranscriptClient } from "./sources/http-transcript-client.js";
import { createFetchWithTimeout } from "./sources/fetch-with-timeout.js";
import { openDatabase } from "./store/open-database.js";
import { SqliteMessageStore } from "./store/sqlite-message-store.js";
import {
  SqliteVivaSubscriptionStore,
  type VivaSubscriptionStore,
} from "./store/viva-subscription-store.js";
import {
  SqliteCalendarAccountStore,
  type CalendarAccountStore,
} from "./store/calendar-account-store.js";
import {
  SqliteTeamsChannelSubscriptionStore,
  type TeamsChannelSubscriptionStore,
} from "./store/teams-channel-subscription-store.js";
import {
  SqliteSteeringStore,
  type SteeringStore,
} from "./store/steering-store.js";
import type { AuthStore } from "./auth/oauth/auth-store.js";
import { SqliteAuthStore } from "./auth/oauth/sqlite-auth-store.js";
import { cryptoRandomIdSource } from "./auth/oauth/ids.js";
import { loadOAuthConfig } from "./auth/oauth/oauth-config.js";
import { scryptPasswordHasher } from "./auth/oauth/password.js";
import {
  SyncScheduler,
  type SetTimerFn,
  type TimerHandle,
  type TickSummary,
} from "./sync/sync-scheduler.js";
import { createMcpHttpServer } from "./mcp/http-server.js";
import {
  createTimestampedConsoleLogger,
  type Logger,
} from "./logger.js";
import { importWhatsAppFile } from "./sync/import-whatsapp.js";
import {
  startWhatsAppWatcher,
  type WhatsAppWatcherHandle,
} from "./sync/whatsapp-watcher.js";
import {
  startEventLoopWatchdog as defaultStartEventLoopWatchdog,
  type EventLoopWatchdogHandle,
  type EventLoopWatchdogOptions,
} from "./health/event-loop-watchdog.js";
import {
  startSelfProbe as defaultStartSelfProbe,
  type SelfProbeHandle,
  type SelfProbeOptions,
} from "./health/self-probe.js";
import type { Server } from "node:http";

export interface MainOverrides {
  readonly auth?: AuthClient;
  readonly vivaAuth?: AuthClient;
  readonly graph?: GraphClient;
  readonly teams?: TeamsClient;
  readonly teamsChannel?: TeamsChannelClient;
  readonly teamsChannelSubs?: TeamsChannelSubscriptionStore;
  readonly viva?: VivaClient;
  readonly vivaSubs?: VivaSubscriptionStore;
  readonly calendar?: CalendarClient;
  readonly calendarAccounts?: CalendarAccountStore;
  readonly transcripts?: TranscriptClient;
  readonly store?: MessageStore;
  readonly steering?: SteeringStore;
  readonly authStore?: AuthStore;
  readonly setTimer?: SetTimerFn;
  readonly logger?: Logger;
  readonly fs?: FileSystem;
  readonly startEventLoopWatchdog?: (
    opts: EventLoopWatchdogOptions,
  ) => EventLoopWatchdogHandle;
  readonly startSelfProbe?: (opts: SelfProbeOptions) => SelfProbeHandle;
  readonly scheduleKill?: () => void;
  readonly processExit?: (code: number) => void;
}

export interface MainOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly loadDotenv?: boolean;
  readonly overrides?: MainOverrides;
}

export interface MainResult {
  readonly config: Config;
  readonly scheduler: SyncScheduler;
  readonly httpServer: Server;
  readonly internalHttpServer?: Server;
  readonly whatsappWatcher?: WhatsAppWatcherHandle;
  shutdown: () => Promise<void>;
}

export interface Signals {
  on(signal: "SIGINT" | "SIGTERM", handler: () => void): void;
}

export interface RunFromCliOptions extends MainOptions {
  readonly signals?: Signals;
}

const nodeSetTimer: SetTimerFn = (fn, ms): TimerHandle => {
  const h = setInterval(fn, ms);
  return { clear: () => clearInterval(h) };
};

const DEFAULT_HTTP_TIMEOUT_MS = 60_000;

// Hard-coded, not config.bindHost: the internal listener accepts the
// non-expiring static bearer and must never be reachable off-box.
const INTERNAL_BIND_HOST = "127.0.0.1";

const WATCHDOG_EVENT_LOOP_INTERVAL_MS = 5_000;
const WATCHDOG_EVENT_LOOP_MAX_LAG_MS = 1_000;
const WATCHDOG_SELF_PROBE_INTERVAL_MS = 30_000;
const WATCHDOG_SELF_PROBE_TIMEOUT_MS = 5_000;
const WATCHDOG_SELF_PROBE_FAILURES_BEFORE_WEDGE = 3;
const WATCHDOG_SIGKILL_FALLBACK_MS = 5_000;

/* v8 ignore next -- production SIGKILL fallback, exercised only at runtime @preserve */
const defaultScheduleKill = (): void => {
  setTimeout(() => {
    process.kill(process.pid, "SIGKILL");
  }, WATCHDOG_SIGKILL_FALLBACK_MS).unref();
};

/* v8 ignore next -- production process.exit, exercised only at runtime @preserve */
const defaultProcessExit = (code: number): void => {
  process.exit(code);
};

/* v8 ignore next -- default process signal seam, exercised only at runtime @preserve */
const nodeSignals: Signals = {
  on(signal, handler) {
    process.on(signal, handler);
  },
};

export async function main(opts: MainOptions = {}): Promise<MainResult> {
  if (opts.loadDotenv !== false && !opts.env) {
    loadDotenv();
  }
  const env = opts.env ?? process.env;
  const config = loadConfig(env);
  const overrides = opts.overrides ?? {};
  const clock: Clock = systemClock;
  const logger = overrides.logger ?? createTimestampedConsoleLogger(clock);
  const cacheStore = new TokenCacheStore({
    fs: nodeFileSystem,
    path: path.join(config.authDir, "token-cache.json"),
  });
  const auth: AuthClient =
    overrides.auth ??
    new MsalAuthClient({
      clientId: config.msClientId,
      cacheStore,
    });
  // Viva needs the Yammer public clientId because --add-account --tenant
  // writes external-tenant refresh tokens under that cache partition.
  // See docs/plans/done/sync-viva-yammer-clientid.md.
  const vivaAuth: AuthClient =
    overrides.vivaAuth ??
    new MsalAuthClient({
      clientId: YAMMER_PUBLIC_CLIENT_ID,
      cacheStore,
    });
  const ownsDb = overrides.store === undefined;
  const db = ownsDb ? openDatabase(config.dbPath) : null;
  const steering: SteeringStore =
    overrides.steering ??
    (db !== null
      ? new SqliteSteeringStore(db, clock)
      : new SqliteSteeringStore(new Database(":memory:"), clock));
  const store: MessageStore =
    overrides.store ?? new SqliteMessageStore(db!, steering);
  const httpFetch = createFetchWithTimeout({
    fetch: (input, init) => globalThis.fetch(input, init),
    defaultTimeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
  });
  const graph: GraphClient =
    overrides.graph ?? new HttpGraphClient({ fetch: httpFetch });
  const teams: TeamsClient =
    overrides.teams ?? new HttpTeamsClient({ fetch: httpFetch });
  const viva: VivaClient =
    overrides.viva ?? new HttpYammerClient({ fetch: httpFetch });
  const vivaSubs: VivaSubscriptionStore =
    overrides.vivaSubs ??
    (db !== null
      ? new SqliteVivaSubscriptionStore(db, clock)
      : new SqliteVivaSubscriptionStore(new Database(":memory:"), clock));
  const teamsChannel: TeamsChannelClient =
    overrides.teamsChannel ?? new HttpTeamsChannelClient({ fetch: httpFetch });
  const teamsChannelSubs: TeamsChannelSubscriptionStore =
    overrides.teamsChannelSubs ??
    (db !== null
      ? new SqliteTeamsChannelSubscriptionStore(db, clock)
      : new SqliteTeamsChannelSubscriptionStore(
          new Database(":memory:"),
          clock,
        ));
  // CalendarClient resolves its own token per call (see
  // http-calendar-client.ts) — the callback re-resolves the Account by
  // username each call rather than closing over a fixed one, since this
  // client is shared across every account's sync tick.
  const calendarGetAccessToken = async (
    username: string,
    scope: string,
    forceRefresh: boolean,
  ): Promise<string> => {
    const accounts = await auth.listAccounts();
    const acct = accounts.find((a) => a.username === username);
    if (acct === undefined) {
      throw new Error(`calendar sync: unknown account ${username}`);
    }
    const tok = await auth.getTokenSilent(acct, { scopes: [scope], forceRefresh });
    return tok.token;
  };
  const calendar: CalendarClient =
    overrides.calendar ??
    new HttpCalendarClient({
      fetch: httpFetch,
      getAccessToken: calendarGetAccessToken,
    });
  const calendarAccounts: CalendarAccountStore =
    overrides.calendarAccounts ??
    (db !== null
      ? new SqliteCalendarAccountStore(db, clock)
      : new SqliteCalendarAccountStore(new Database(":memory:"), clock));
  // Shares calendarGetAccessToken with HttpCalendarClient — both resolve a
  // token by account username with a scope override, MSAL doesn't care
  // which caller asked.
  const transcripts: TranscriptClient =
    overrides.transcripts ??
    new HttpTranscriptClient({
      fetch: httpFetch,
      getAccessToken: calendarGetAccessToken,
    });

  const scheduler = new SyncScheduler({
    auth,
    vivaAuth,
    graph,
    teams,
    teamsChannel,
    teamsChannelSubs,
    viva,
    vivaSubs,
    calendar,
    calendarAccounts,
    transcripts,
    store,
    clock,
    setTimer: overrides.setTimer ?? nodeSetTimer,
    intervalMs: config.syncIntervalMs,
    ...(config.backfillDays !== undefined && {
      backfillDays: config.backfillDays,
    }),
    logger,
    onTickComplete: (summary: TickSummary) => {
      logger.info(
        `sync tick complete: ${summary.accounts} account(s), ` +
          (summary.profiles !== summary.accounts
            ? `${summary.profiles} profile(s), `
            : "") +
          `${summary.okCount} ok, ${summary.errorCount} error(s)`,
      );
    },
  });

  const oauthEnv = env.WALDO_PUBLIC_URL;
  const oauth =
    oauthEnv !== undefined && oauthEnv !== ""
      ? await (async () => {
          const oauthConfig = loadOAuthConfig(env);
          const authStore: AuthStore =
            overrides.authStore ?? new SqliteAuthStore(db!);
          let adminPasswordHash: string | undefined;
          if (oauthConfig.adminPassword !== undefined) {
            adminPasswordHash = await scryptPasswordHasher.hash(
              oauthConfig.adminPassword,
            );
          }
          return {
            publicUrl: oauthConfig.publicUrl,
            authStore,
            ids: cryptoRandomIdSource,
            adminPasswordHash,
            hasher: scryptPasswordHasher,
            redirectAllowlist: oauthConfig.redirectAllowlist,
            maxClients: oauthConfig.maxClients,
            maxGrantDays: oauthConfig.maxGrantDays,
            disableStaticBearer: oauthConfig.disableStaticBearer,
          };
        })()
      : undefined;

  const httpServer = createMcpHttpServer({
    bearerToken: config.bearerToken,
    store,
    steering,
    clock,
    vivaSubs,
    ...(oauth !== undefined ? { oauth } : {}),
    logger,
  });
  await new Promise<void>((resolve) => {
    httpServer.listen(config.port, config.bindHost, () => resolve());
  });
  logger.info(
    `waldo.WTF MCP server listening on http://${config.bindHost}:${config.port}`,
  );

  let internalHttpServer: Server | undefined;
  if (config.internalPort !== undefined) {
    if (oauth?.disableStaticBearer === true) {
      logger.info(
        "WALDO_DISABLE_STATIC_BEARER=true: internal listener not started (static bearer disabled)",
      );
    } else {
      // No `oauth` option: static bearer only, no OAuth routes.
      const internal = createMcpHttpServer({
        bearerToken: config.bearerToken,
        store,
        steering,
        clock,
        vivaSubs,
        logger,
      });
      await new Promise<void>((resolve) => {
        internal.listen(config.internalPort, INTERNAL_BIND_HOST, () => resolve());
      });
      internalHttpServer = internal;
      logger.info(
        `internal MCP listener (static bearer only) on http://${INTERNAL_BIND_HOST}:${config.internalPort}`,
      );
    }
  }
  logger.info("starting initial sync tick (this may take a while on first run)");

  await scheduler.start();

  const startEventLoopWatchdog =
    overrides.startEventLoopWatchdog ?? defaultStartEventLoopWatchdog;
  const startSelfProbe = overrides.startSelfProbe ?? defaultStartSelfProbe;
  const scheduleKill = overrides.scheduleKill ?? defaultScheduleKill;
  const processExit = overrides.processExit ?? defaultProcessExit;

  let eventLoopWatchdog: EventLoopWatchdogHandle | undefined;
  let selfProbe: SelfProbeHandle | undefined;
  if (!config.watchdogDisabled) {
    const onWedge = (): void => {
      logger.error("watchdog: server wedged, exiting");
      scheduleKill();
      processExit(1);
    };
    eventLoopWatchdog = startEventLoopWatchdog({
      clock,
      logger,
      intervalMs: WATCHDOG_EVENT_LOOP_INTERVAL_MS,
      maxLagMs: WATCHDOG_EVENT_LOOP_MAX_LAG_MS,
      singleBlockMs: config.watchdogSingleBlockMs,
      onWedge,
    });
    selfProbe = startSelfProbe({
      clock,
      logger,
      intervalMs: WATCHDOG_SELF_PROBE_INTERVAL_MS,
      timeoutMs: WATCHDOG_SELF_PROBE_TIMEOUT_MS,
      port: config.port,
      failuresBeforeWedge: WATCHDOG_SELF_PROBE_FAILURES_BEFORE_WEDGE,
      onWedge,
    });
  }

  let whatsappWatcher: WhatsAppWatcherHandle | undefined;
  if (config.whatsappWatch) {
    const watcherFs = overrides.fs ?? nodeFileSystem;
    whatsappWatcher = startWhatsAppWatcher({
      fs: watcherFs,
      logger,
      downloadsPath: config.whatsappDownloadsPath,
      importer: (filePath) =>
        importWhatsAppFile({
          fs: watcherFs,
          clock,
          store,
          filePath,
          account: config.whatsappAccount,
          archiveRoot: config.whatsappArchivePath,
        }),
    });
  }

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    eventLoopWatchdog?.stop();
    selfProbe?.stop();
    whatsappWatcher?.stop();
    scheduler.stop();
    await Promise.all(
      [httpServer, internalHttpServer]
        .filter((s): s is Server => s !== undefined)
        .map(
          (s) =>
            new Promise<void>((resolve, reject) => {
              s.close((err) => (err ? reject(err) : resolve()));
            }),
        ),
    );
    if (ownsDb && db !== null) db.close();
  };

  return {
    config,
    scheduler,
    httpServer,
    ...(internalHttpServer !== undefined ? { internalHttpServer } : {}),
    whatsappWatcher,
    shutdown,
  };
}

export async function runFromCli(
  opts: RunFromCliOptions = {},
): Promise<MainResult> {
  const logger =
    opts.overrides?.logger ?? createTimestampedConsoleLogger(systemClock);
  const signals = opts.signals ?? nodeSignals;

  const result = await main(opts);

  const onSignal = (name: string) => () => {
    logger.info(`received ${name}, shutting down`);
    void result.shutdown();
  };
  signals.on("SIGINT", onSignal("SIGINT"));
  signals.on("SIGTERM", onSignal("SIGTERM"));

  return result;
}

/* v8 ignore next -- direct-run guard, exercised only by `tsx src/index.ts` @preserve */
const isDirectRun =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("/src/index.ts") === true;
if (isDirectRun) {
  void runFromCli();
}
