# Dependency upgrade - clear the Nov-2026 `npm audit` high findings

Status: **DONE 2026-11-11**. Two commits on `main`: lockfile audit fix + vitest
4.1.12, then msal-node 7.2.1 with the floor test. Deviation: `npm audit fix`
left vitest at 4.1.11, so it was bumped explicitly to `^4.1.12`; esbuild 0.27.2 turned out
to be below the advisory range and needed nothing. The token-cache check ran
on the mini against a /tmp copy: 5/5 refresh tokens refreshed under msal 7.

## Task
Clear the 3 high `npm audit` findings noted during the calendar-window fix
(2026-11-11), plus the moderate/low ones that have a non-breaking fix, and
pin floors so a lockfile regression is caught by the test suite.

## Findings (npm audit, 2026-11-11)

| Package | Sev | Advisory | Fixed in | How we get it | Reachable here? |
|---|---|---|---|---|---|
| `@azure/msal-node` 5.6.0 | high | GHSA-xcx6-jx8p-x3h5: auth-code flow may disclose params to attacker endpoint | 7.1.0 | **direct, major** `^5.1.2` -> `^7.2.1` | No: we only use `PublicClientApplication`, `acquireTokenByDeviceCode`, `acquireTokenSilent` |
| `zod` 4.3.6 | high | GHSA-mrhx-c7xc-m3w5: memory exhaustion on oversized constrained collections | 4.6.6 | via `@modelcontextprotocol/sdk` (`^3.25 \|\| ^4.0`), lockfile only | Partly: the MCP SDK validates incoming JSON-RPC with zod; our HTTP body caps already limit size |
| `body-parser` 2.3.0 | high | GHSA-27r3-jxmh-p828: DoS via trailing bytes after compressed body | 2.4.0 | via SDK -> `express`, lockfile only | No: `src/` never mounts express |
| `qs` 6.15/6.16 | moderate | 4 DoS advisories | 6.16.1+ | via express + Stryker, lockfile only | No (express unused) |
| `fast-uri` | moderate/low | 4 URI parsing advisories | 3.1.9 | via ajv (SDK), lockfile only | Low |
| `vitest`, `@vitest/mocker`, `@vitest/coverage-v8` | moderate | mock-registration code injection (dev server) | 4.1.12 | dev, in-range | Dev only |
| `esbuild` | low | Windows dev-server file read | 0.28.1 | dev, in-range | No (macOS, no dev server) |

msal-node breaking changes 5 -> 7 (from the upstream CHANGELOG.json):
- 6.0.0: `acquireTokenInteractive` defaults to `form_post`; `loopbackClient` / `ILoopbackClient` removed.
- 7.0.0: `responseMode` removed from `acquireTokenInteractive`.
- `engines.node >= 20` (we run 22.23.4 / 24.22.1).

None of these APIs are used in `src/` (only `msal-auth-client.ts` imports msal).

## Scope
- IN, commit 1 (lockfile only): `npm audit fix` without `--force`: zod,
  body-parser, qs, fast-uri, vitest family, esbuild. No `package.json` range
  changes except where npm needs them.
- IN, commit 2: `@azure/msal-node` `^5.1.2` -> `^7.2.1`, plus any type or API
  fallout in `src/auth/msal-auth-client.ts` and its test.
- IN: a meta test that fails if any of the patched packages resolves below
  its fixed version.
- OUT: `eslint` / `typescript-eslint` / `minimatch` moderates (npm's "fix" is a
  *downgrade* of eslint 10 -> 9, dev only). Stryker 9 -> 10 (no audit fix
  available; it is the `typed-rest-client`/`qs` path, dev only).

## Files
`package.json`, `package-lock.json`, `src/__meta__/dependency-floors.test.ts`
(new), `src/auth/msal-auth-client.ts` (only if v7 typings require it),
`docs/changelog.md`, `docs/deploy-macmini.md` (cache-check step, if kept).

## Seams
None new. msal stays behind `MsalAuthClient`; tests keep using the fake.

## RED tests
1. `src/__meta__/dependency-floors.test.ts`: "installed @azure/msal-node is
   >= 7.1.0 (GHSA-xcx6-jx8p-x3h5)". Reads `node_modules/<pkg>/package.json`.
   Fails today (5.6.0).
2. Same file, one case each: zod >= 4.6.6, body-parser >= 2.4.0,
   fast-uri >= 3.1.9 (every resolved copy, not only the top-level one,
   via `npm ls --json --all`). Fails today.
3. Existing suite stays green under msal 7 (`msal-auth-client.test.ts` covers
   device-code + silent + cache plugin wiring); `tsc` error count does not grow
   (13 pre-existing).
4. `npm audit --audit-level=high` reports 0.

## Assumptions / open questions
- **Token cache compatibility (the real risk).** If msal 7 cannot read the
  existing `token-cache.json`, every account (5 accounts, several tenants)
  needs a fresh device-code login. Plan: before restarting on the mini, run a
  one-shot read-only check against a *copy* of the cache in `/tmp` with msal 7
  (`getAllAccounts()` + `acquireTokenSilent` per account) and only restart if
  every account gets a token. The copy is deleted afterwards; the real cache
  is never written by the check.
- Commit straight to `main` like the previous dependency work, two commits,
  so the msal bump can be reverted alone.

## Risks
- msal 7 cache/refresh-token incompatibility -> forced re-login of all
  accounts. Mitigated by the pre-restart check above; rollback =
  `git revert` commit 2 + `npm ci` + kickstart.
- vitest 4.1.12 / Stryker interplay (the known intermittent SIGSEGV). Run
  Stryker per-file with retries, as before.
- MCP SDK behaviour change from a newer zod minor: covered by the HTTP/MCP
  tests and `/local-smoke` (tools/list).

## Out of scope / follow-ups
- eslint 10 / typescript-eslint moderate chain (wait for upstream minimatch fix).
- Stryker 10 major bump.
