# Setup

Everything you need to go from a blank Mac to a working waldo.WTF
development environment. For the abridged five-minute version, see
[getting-started.md](getting-started.md).

> **Status note**: at time of writing, waldo.WTF is pre-Weekend-2 — the
> real TypeScript project does not exist yet. The spike lives at
> `/Users/waldo/Temp/waldo-wtf-spike/`. This doc describes the target
> state. Mark sections "spike" or "project" to indicate which applies.

---

## 1. Prerequisites

- **macOS** (primary dev). Linux works for deployment (Synology NAS).
- **Node.js 22 LTS** via `nvm` recommended.
- **Xcode Command Line Tools** — required by `better-sqlite3` native build.
- **A Microsoft work or school account** in at least one tenant where
  you can get delegated `Mail.Read` without admin consent. For waldo,
  `eric.wauters@dynex.be` is confirmed working.

Verify:

```sh
node --version    # should be 22.x
npm --version
xcode-select -p   # should print a path, not "not found"
```

## 2. Entra app registration

One-time, per developer. Required for the MSAL sign-in.

1. Portal → **Microsoft Entra ID** → **App registrations** → **New
   registration**.
2. Name: `waldo-wtf-spike` (or `waldo-wtf-dev`).
3. Supported account types: **Accounts in any organizational directory
   and personal Microsoft accounts** (multitenant).
4. Redirect URI: platform **Mobile and desktop applications**, URI
   `http://localhost`. The browser sign-in redirects there; Entra ignores
   the port for localhost, so any port matches. On an existing
   registration: **Authentication** → **Add a platform** → **Mobile and
   desktop applications** → custom redirect URI `http://localhost`.
5. After creation → **Authentication** → enable **Allow public client
   flows** = Yes (only needed for the device-code fallback,
   `WALDO_LOGIN_FLOW=device-code`).
6. **API permissions** → **Add a permission** → **Microsoft Graph** →
   **Delegated permissions**:
   - `User.Read` (added automatically)
   - `Mail.Read`
   - `Chat.Read` (Teams 1:1 + group chats)
   - For Teams **channel** subscriptions (optional):
     `Team.ReadBasic.All`, `Channel.ReadBasic.All`, and
     `ChannelMessage.Read.All`. The first two are user-consentable;
     `ChannelMessage.Read.All` typically requires **admin consent** in
     the target tenant. Without it, `--teams-discover` returns an
     "admin-consent required" message for that account and the
     scheduler skips channel sync for that account only. Other
     accounts and other sources continue to work.
   - For Viva Engage subscriptions (optional): **Yammer** →
     `user_impersonation` (delegated). Add this under **APIs my
     organisation uses** → search "Yammer". Only required if you intend
     to subscribe to one or more Viva communities via `--viva-subscribe`.
   - For calendar sync (optional, per-account opt-in): `Calendars.Read`.
     Only required for accounts you explicitly enable via
     `--calendar-enable <account>` — see
     [user-guide.md](user-guide.md). Like the Teams channel scopes,
     this may require **admin consent** in the target tenant; if so,
     `--calendar-enable` fails with a message naming the scope and
     tenant to hand to your admin, and the account's opt-in row is not
     written.
   - For meeting transcripts (optional, per-account opt-in, requires
     calendar already enabled for that account): **two** delegated
     scopes, `OnlineMeetings.Read` and
     `OnlineMeetingTranscript.Read.All`. Both are requested together by
     `--transcripts-enable <account>` — no second app registration and
     no app-only/client-secret auth needed; they're two more delegated
     scopes on the same sign-in as calendar.
     `OnlineMeetings.Read` is needed because Graph's calendar payload
     never returns the onlineMeeting id the transcript endpoints
     require; it has to be looked up from the meeting's join URL. It
     needs **no admin consent**. `OnlineMeetingTranscript.Read.All`
     typically does require **admin consent**; on rejection
     `--transcripts-enable` fails with a message naming the scopes, and
     the account's `transcripts_enabled` flag is not set.
     Two things to know before enabling:
     - **Metering.** Fetching transcript *content* (not just listing
       transcripts) is a metered Graph API: evaluation mode gives
       ~600 free minutes/month/tenant/app; past that, fetches return
       HTTP 402 until you link an Azure subscription for billing
       (then ~$0.0022/minute, ~$0.13/meeting-hour). A busy month across
       multiple opted-in accounts can exceed the free tier.
     - **Meeting expiration.** The transcript API only works for
       meetings that haven't expired per Teams' own retention limits.
       Enabling transcripts today does not retroactively recover
       transcripts for meetings that happened before you enabled it,
       even though calendar sync backfills a year of event history.

   `--add-account` requests only the two base Graph scopes (`Mail.Read`,
   `Chat.Read`) in one sign-in. The Teams channel scopes,
   the Yammer scope, `Calendars.Read`, and the two transcript scopes
   (`OnlineMeetings.Read` + `OnlineMeetingTranscript.Read.All`) are all requested separately on
   first use (`--teams-discover` / `--viva-discover` /
   `--calendar-enable` / `--transcripts-enable`), via MSAL's
   incremental-consent / multi-resource token chain — enabling calendar
   or transcripts for one account never re-prompts or re-consents any
   other account. **If you are upgrading from a version
   prior to 2026-04-22 (hotfix)**, every existing account must re-run
   `--add-account <username>` to clear the stale mixed-resource token
   cache; `--add-account` was broken by an earlier commit that mixed
   Graph and Yammer scopes in one request. See the Viva section of
   [user-guide.md](user-guide.md).
7. Copy the **Application (client) ID** — you'll put it in `.env`.

## 3. Environment variables

Copy [../.env.example](../.env.example) to `.env` at the project root
(gitignored from day one — see [../waldo.WTF-project-brief.md](../waldo.WTF-project-brief.md) §8)
and fill in the required values. The env contract is enforced by
[`loadConfig`](../src/config.ts):

```env
# Required — Entra app from §2
MS_CLIENT_ID=your-client-id-guid-here

# Required — bearer token for the HTTP MCP endpoint.
# Generate with: openssl rand -hex 32
BEARER_TOKEN=generate-a-long-random-hex-string

# Optional — paths. Defaults shown.
# WALDO_DB_PATH=./data/lake.db
# WALDO_AUTH_DIR=./data/auth

# Optional — OAuth 2.1 surface for the MCP endpoint (rolled out across slices).
# When WALDO_PUBLIC_URL is set, the server mounts /.well-known/oauth-* and
# POST /oauth/register so claude.ai / Claude mobile can register as a client.
# Must be the externally reachable URL (https, or http://localhost for dev),
# no trailing slash. Required for the Tailscale-Funnel deployment.
# WALDO_PUBLIC_URL=https://waldo-nas.your-tailnet.ts.net
# WALDO_ADMIN_PASSWORD=  # generate with: openssl rand -hex 24 — gates consent (slice 2+)
# With WALDO_PUBLIC_URL set, the public port accepts OAuth tokens ONLY.
# BEARER_TOKEN is then honoured solely on the loopback-only internal listener:
# WALDO_INTERNAL_PORT=8766      # 127.0.0.1 only (ignores WALDO_BIND_HOST); for local headless clients (Jarvis)
# WALDO_DISABLE_STATIC_BEARER=  # true = don't start the internal listener (no static-bearer access at all)
# WALDO_OAUTH_MAX_CLIENTS=50    # cap on DCR-registered clients; unused-for-24h clients are pruned first
# WALDO_OAUTH_MAX_GRANT_DAYS=180 # absolute lifetime of a connector consent; re-add the connector after it
# WALDO_OAUTH_REDIRECT_ALLOWLIST=  # comma-separated https callbacks allowed at DCR/authorize.
#   Default: https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback
#   http://localhost / 127.0.0.1 / [::1] (any port) are always allowed for native clients.

# Optional: how the CLI signs in. "interactive" (default) = browser sign-in
# on a http://localhost redirect. "device-code" = the legacy flow, only for
# tenants that still allow it.
# WALDO_LOGIN_FLOW=interactive
# Optional: pin the port of the sign-in redirect listener, so it can be
# reached through an SSH port-forward (see §5). Default: a free port.
# WALDO_LOGIN_PORT=8400

# Optional — kill switch for the in-process watchdogs (event-loop lag +
# self-loopback healthcheck). On wedge, the process logs and exits so
# Docker's restart policy + autoheal sidecar can recover. Set to "1" to
# disable for interactive runs (e.g. --add-account) or local debugging.
# WALDO_WATCHDOG_DISABLED=1

# Optional — single-block threshold for the event-loop watchdog (ms).
# If any single tick of the loop is delayed by more than this, the
# process exits immediately instead of waiting for 3 consecutive
# over-budget ticks (the default consecutive-lag rule misses single
# long-blocking events like a runaway synchronous DB query). Default
# 30000 (30 s). Set lower if you want faster restart on long syncs;
# raise above 30000 only if you have a known-good operation that
# legitimately blocks the loop for that long.
# WALDO_WATCHDOG_SINGLE_BLOCK_MS=30000
```

`loadConfig` throws `ConfigError` listing every missing required key on
startup, so a half-populated `.env` fails fast with a clear message.

## 4. Install (project, Weekend 2+)

```sh
cd ~/code/waldo.WTF
npm install
npm test      # expect "no test files found" on a fresh clone — that's OK
```

Copy the TDD toolchain from [../testing/](../testing/) as described in
[../testing/README.md](../testing/README.md).

## 5. First login (browser sign-in)

Run the login helper (`npx tsx src/cli.ts --add-account`). The CLI prints a
sign-in URL and, when it runs on your own machine, opens it in the default
browser:

```
Open this URL in a browser to sign in:
https://login.microsoftonline.com/common/oauth2/v2.0/authorize?...
```

Pick the Microsoft account you want to sync in the account picker and sign
in. The browser is redirected to a `http://localhost:<port>` listener that
the CLI holds open for the duration of the login; the refresh token lands
in the token cache on disk and the process exits. Re-running should
**not** be needed: silent refresh works.

Repeat for every account you want to sync (one-time per account).

**Headless host or SSH session.** Inside an SSH session no browser is
opened; only the URL is printed. Pin the listener port and forward it, so
the browser on your own machine can reach the listener on the host:

```sh
# on your machine
ssh -L 8400:127.0.0.1:8400 <host>
# in that SSH session, on the host
WALDO_LOGIN_PORT=8400 WALDO_WATCHDOG_DISABLED=1 npx tsx src/cli.ts --add-account
# then open the printed URL in the browser on your machine
```

**Device-code fallback.** `WALDO_LOGIN_FLOW=device-code` restores the old
prompt (`https://microsoft.com/devicelogin` + code). Only use it for
tenants that still allow device code: a Conditional Access policy that
blocks the flow also blocks every later token refresh of a session that
started with it (`AADSTS530036`), which stops the sync for that account.

## 6. Data directory

```
data/
├── lake.db                                ← SQLite WAL (gitignored)
├── lake.db-wal                            ← WAL sidecar
├── lake.db-shm                            ← shared memory
├── token-cache.json                       ← MSAL token cache (chmod 600, gitignored)
└── auth/
    └── viva-external-tenants.json         ← per-account external-tenant registrations (chmod 600, gitignored)
```

`chmod 700 data/` and `chmod 600 data/token-cache.json
data/auth/viva-external-tenants.json`. These files contain refresh
tokens, external-tenant opt-ins, and customer-tenant message bodies —
treat like credentials.

## 7. Running the sync worker (project, Weekend 2+)

```sh
npm run dev   # starts sync worker + MCP server via tsx
```

Logs are JSON on stdout. Watch for `delta_sync_started` →
`delta_sync_completed` per `(account, source)`. Errors go to
`sync_log` table and to stderr.

## 8. Wiring Claude Desktop (project, Weekend 3+)

See [user-guide.md §2](user-guide.md) for the Claude Desktop MCP config
block and the first test prompt.

## 9. Deployment to Synology (project, Weekend 5+)

Full step-by-step recipe: [deploy-synology.md](deploy-synology.md).
Covers Docker build on the Mac, Container Manager + Tailscale on the
NAS, first-run MSAL login inside the container, and repointing Claude
Desktop to the tailnet host. Do **not** attempt before the local
`npm test` + `tsx src/cli.ts` flow works end-to-end for one full week.

## 10. Operations & autoheal sidecar

`docker-compose.yml` runs two containers:

- `waldo-wtf` — the MCP server itself.
- `waldo-autoheal` — the
  [willfarrell/autoheal](https://github.com/willfarrell/docker-autoheal)
  sidecar that watches every container labeled `autoheal=true` and
  restarts those whose Docker healthcheck reports `unhealthy` for
  several consecutive cycles. The `waldo` service carries that
  label; the sidecar restarts it ~90s after the event loop wedges.

The sidecar bind-mounts the host docker socket
(`/var/run/docker.sock`) and is therefore a privileged container.
The trust decision (why this is acceptable on a single-tenant home
NAS) is documented in
[runbooks/autoheal-smoke.md](runbooks/autoheal-smoke.md). Read it
once and then forget it; the runbook also contains the manual smoke
procedure to verify the safety net is still on.

If you ever want to opt out of the sidecar (e.g. one-shot manual
debugging where you'd rather a wedge stay wedged so you can dig in),
either remove the `autoheal=true` label from the `waldo` service or
`docker compose stop waldo-autoheal`.

---

## Troubleshooting

- **`better-sqlite3` native build fails**: install Xcode CLT, delete
  `node_modules`, `npm install` again.
- **Device code flow 400 error** (only with `WALDO_LOGIN_FLOW=device-code`):
  "Allow public client flows" probably not enabled, see §2 step 5.
- **`AADSTS50011` redirect URI mismatch on sign-in**: the app registration
  has no `http://localhost` redirect under "Mobile and desktop
  applications", see §2 step 4.
- **Sign-in over SSH ends on "site can't be reached"**: the port in the
  printed URL's `redirect_uri` is not the one you forwarded. When
  `WALDO_LOGIN_PORT` is already in use on the host, MSAL silently falls
  back to a free port; pick another port and forward that one.
- **`AADSTS530036` in `sync_log`**: the account was signed in with device
  code and the tenant now blocks that flow. Sign in again with the default
  browser flow (§5).
- **`AADSTS65001` consent required**: the account's tenant requires
  admin consent for `Mail.Read`. This is a tenant-policy question, not
  a code fix. Use a different account or ask the tenant admin.
- **SQLite "database is locked"**: you forgot WAL mode, or you put the
  db on an SMB share. Internal disk only.
- **Coverage fails at 89.x%**: find the uncovered lines with
  `npm test -- --coverage` and either add behavior-focused tests or
  justify an exclusion in `vitest.config.ts` with a comment.
