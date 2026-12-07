# Plan: Interactive browser login (auth code + PKCE) replaces device code

Status: **done** (approved and implemented 2026-12-07; rollout steps below are still open)

## Task

A work tenant is moving to Conditional Access and will block the device code
flow (policy in report-only since 2026-12-04). waldo.WTF signs in with device
code only. Because Entra "protocol tracks" a device-code session, the block
also hits the background token refreshes of the running sync
(`AADSTS530036`), not only new logins. Source:
[Conditional Access: Authentication flows](https://learn.microsoft.com/entra/identity/conditional-access/concept-authentication-flows#protocol-tracking).

Goal: make browser sign-in (authorization code + PKCE on a `http://localhost`
loopback redirect, MSAL Node `acquireTokenInteractive`) the default login for
every CLI command that signs in, so all accounts can be re-signed-in on a
session that is not device-code tracked before the policy is enforced.

## Decisions taken in this plan (say so if you want another choice)

1. **Device code stays as an explicit opt-in**, `WALDO_LOGIN_FLOW=device-code`.
   Default becomes `interactive`. Reason: the other tenants still allow it and
   it is the escape hatch if the browser flow misbehaves on the Mac mini.
   Removing it completely is a small follow-up once the new flow has run for a
   while. Alternative: delete it now (more test churn, no fallback).
2. **Headless Mac mini login goes over SSH port-forward**, not Screen Sharing.
   The CLI always prints the sign-in URL. `WALDO_LOGIN_PORT=<n>` pins the
   loopback port, so `ssh -L <n>:localhost:<n> waldomacmini1` lets the browser
   on the laptop reach the listener on the mini. Without the variable MSAL
   picks a free port (fine when running locally).
3. **The browser is only auto-opened when not in an SSH session**
   (`SSH_CONNECTION` unset). Over SSH only the URL is printed.
4. **`prompt=select_account` on every interactive login.** The browser has
   several signed-in accounts; without the picker Entra can silently pick the
   wrong one.
5. **Settings are env vars, not new CLI flags**, so all five login call sites
   get them through the existing `loadConfig(env)` path without touching each
   flag parser branch.

## Scope boundary

**In scope**
- `AuthClient.loginInteractive(onPrompt, options?)` + `MsalAuthClient`
  implementation over `acquireTokenInteractive` (scopes, `preferredPort`,
  `prompt: "select_account"`, injected browser opener).
- New `AuthErrorKind` `"interactive-failed"`.
- `Config.loginFlow` (`"interactive" | "device-code"`, default interactive) and
  `Config.loginPort` (optional int) from `WALDO_LOGIN_FLOW` / `WALDO_LOGIN_PORT`.
- One `login()` helper in `src/cli.ts` that picks the flow; the five
  `loginWithDeviceCode` call sites
  ([cli.ts:1116](../../../src/cli.ts#L1116), [1605](../../../src/cli.ts#L1605),
  [1617](../../../src/cli.ts#L1617), [1657](../../../src/cli.ts#L1657),
  [1752](../../../src/cli.ts#L1752)) go through it.
- `buildRealAuth` / `buildRealVivaAuth` / `buildDefaultVivaAuth` wire the
  real opener unless `SSH_CONNECTION` is set. As built: the SSH check lives
  in `Config.openBrowserOnLogin` so it is read in `config.ts` like every
  other env value.
- `FakeAuthClient.loginInteractive` (records scopes + port).
- Docs: [setup.md](../../setup.md) (app registration redirect URI, first login),
  [getting-started.md](../../getting-started.md),
  [deploy-macmini.md](../../deploy-macmini.md) (SSH port-forward recipe,
  re-login runbook), changelog.

**Out of scope**
- Removing `loginWithDeviceCode` (follow-up, see decision 1).
- Broker / macOS Enterprise SSO plug-in (`@azure/msal-node-extensions`).
- `loginHint` pre-fill for `--calendar-enable` / `--transcripts-enable`.
- The MCP-side OAuth server in `src/auth/oauth` (unrelated: that is Claude
  signing in to WTF, not WTF signing in to Microsoft).
- Other apps that show up with device-code sign-ins in the tenant's logs (not this repo).
- Automating the re-login of accounts; that is an operator step (below).

## Files to create / touch

- `src/auth/auth-client.ts` - `LoginInteractiveOptions`, `loginInteractive`
- `src/auth/types.ts` - add `"interactive-failed"`
- `src/auth/msal-auth-client.ts` - `MsalLikePca.acquireTokenInteractive`,
  `openBrowser?: BrowserOpener` constructor option, `loginInteractive`,
  thin real adapter (v8-ignored like the existing two)
- `src/auth/msal-auth-client.test.ts`
- `src/auth/browser-opener.ts` (new) - `BrowserOpener` type + real `open`
  spawner (v8-ignored adapter, manual smoke)
- `src/config.ts`, `src/config.test.ts` - `loginFlow`, `loginPort`
- `src/testing/fake-auth-client.ts`, `src/testing/fake-auth-client.test.ts`
- `src/cli.ts`, `src/cli.test.ts` - `login()` helper, call sites, opener wiring
- `.env.example`, docs listed above

## Seams involved

- `msal` - `MsalLikePca` gains `acquireTokenInteractive`; tests use the
  existing fake PCA pattern.
- browser opener - new injected function `(url) => Promise<void>`; never
  spawned in tests.
- env - `SSH_CONNECTION`, `WALDO_LOGIN_FLOW`, `WALDO_LOGIN_PORT` via the
  injected `Env`, never `process.env` directly.

## RED test list

- AC1: interactive login returns the signed-in account
  - `src/auth/msal-auth-client.test.ts`
  - `"loginInteractive returns the account from acquireTokenInteractive"`
- AC2: scopes default to `SCOPES`, an override is forwarded
  - `"loginInteractive without scopes requests the default Graph scopes"`
  - `"loginInteractive with scopes override forwards those scopes"`
- AC3: the account picker is always forced
  - `"loginInteractive always sends prompt=select_account"`
- AC4: the sign-in URL is always printed, the opener is optional and may fail
  - `"loginInteractive prints the sign-in URL through onPrompt"`
  - `"loginInteractive calls the injected browser opener with the URL"`
  - `"loginInteractive still succeeds when the browser opener throws"`
  - `"loginInteractive without an opener only prints the URL"`
- AC5: the loopback port can be pinned
  - `"loginInteractive forwards preferredPort when given"`
  - `"loginInteractive omits preferredPort when not given"`
- AC6: failures are wrapped
  - `"loginInteractive wraps MSAL failures in AuthError interactive-failed with cause"`
- AC7: config
  - `src/config.test.ts`
  - `"loginFlow defaults to interactive"`
  - `"WALDO_LOGIN_FLOW=device-code selects device code"`
  - `"an unknown WALDO_LOGIN_FLOW value is rejected with a clear error"`
  - `"WALDO_LOGIN_PORT is parsed as an integer"`
  - `"a non-numeric or out-of-range WALDO_LOGIN_PORT is rejected"`
- AC8: every CLI login uses the configured flow
  - `src/cli.test.ts`
  - `"--add-account uses interactive login by default"`
  - `"--add-account uses device code when WALDO_LOGIN_FLOW=device-code"`
  - `"--add-account --tenant uses interactive login with the Yammer scope"`
  - `"--calendar-enable uses interactive login with Graph + calendar scopes"`
  - `"--transcripts-enable uses interactive login with Graph + calendar + transcript scopes"`
  - `"--viva-discover consent fallback uses interactive login for the Yammer scope"`
  - `"WALDO_LOGIN_PORT is passed to interactive login"`
  - `"calendar consent-required error still maps to the CliUsageError hint under interactive login"`
- AC9: fake
  - `src/testing/fake-auth-client.test.ts`
  - `"loginInteractive records scopes and port and returns the scripted account"`
  - `"loginInteractive throws interactive-failed when no result is scripted"`

Not unit-tested (thin adapters, manual smoke): the real
`acquireTokenInteractive` call and the real `open` spawner.

## Prerequisites outside the code (you, in Entra)

1. App registration of waldo.WTF > Authentication > Add a
   platform > **Mobile and desktop applications** > custom redirect URI
   `http://localhost`. Entra ignores the port for localhost, so a pinned or
   random port both match. "Allow public client flows" may stay on while
   device code is still the fallback.
2. Nothing to do for the Viva external-tenant path: it uses the Azure CLI
   client ID, which already has a localhost redirect (`az login` uses it).

## Rollout (operator steps after merge, not part of the coding task)

1. `/local-smoke`, then `/deploy-local` to the Mac mini.
2. Per account, starting with the one in the tenant that blocks device code, from the laptop:
   `ssh -L 8400:localhost:8400 waldomacmini1`, then on the mini
   `WALDO_LOGIN_PORT=8400 WALDO_WATCHDOG_DISABLED=1 <cli> --add-account`,
   open the printed URL on the laptop. Repeat with `--transcripts-enable` /
   `--calendar-enable` for accounts that have those scopes, and
   `--add-account --tenant <id>` for each Viva external tenant.
3. Check `get_sync_status`: all accounts fresh.
4. Ask the tenant admin to confirm in the sign-in logs that new waldo.WTF sign-ins of
   your account no longer show **Original transfer method = Device code flow**.
5. Only then: policy can go to enforced for waldo.WTF.

## Risks

- **Old refresh token survives.** Expectation: the interactive login
  overwrites the cached refresh token for the same account + client, so the
  tracked session is gone. Not verified against a live tenant; step 4 of the
  rollout is the check. Fallback: delete the account's entries from
  `token-cache.json` before re-login.
- **Login hangs** if the browser step is never finished (loopback listener
  waits). Acceptable for an operator CLI (Ctrl-C); a timeout is a follow-up if
  it bites.
- **Port in use** on the host when pinned: MSAL does not fail, it silently
  falls back to a free port (found during implementation), so the SSH
  forward no longer matches. The printed URL shows the real port in
  `redirect_uri`; documented in the setup troubleshooting. Warning about it
  from the CLI is a possible follow-up.
- **Wrong account picked** in the browser: mitigated by `select_account`; the
  commands that take a username already compare the returned account.
- **Tenants that require a compliant/managed device** may reject a plain
  browser sign-in from the mini's point of view. Not expected (sign-in happens
  in the laptop browser), but only a live run shows it.
- Scope requests that mix audiences still fail, as with device code
  (Graph + Yammer in one request); the helper keeps the per-call scope lists
  unchanged.

## Definition of done

All RED tests green, >=90% line + branch on touched files, `/security-scan`
clean, `/docs-update` run, self-review checklist from
[methodology.md](../../tdd/methodology.md) passed.
