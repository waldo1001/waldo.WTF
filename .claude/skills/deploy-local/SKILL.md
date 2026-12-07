---
name: deploy-local
description: Deploy waldo.WTF to the Mac mini (waldomacmini1) native LaunchDaemon — no Docker. Runs tests + local-smoke, refreshes deps, restarts the launchd service, re-asserts Tailscale Funnel, and smoke-checks HTTPS health + the MCP tool surface. Use whenever shipping code changes to the running Mac mini server, OR when running a data migration from docs/migrations/. Flags; `--migrate <name>` to run a registered migration, `--dry-run` to print the plan without executing.
---

# /deploy-local — native Mac mini deploy (no Docker)

waldo.WTF runs natively on the Mac mini `waldomacmini1` as a LaunchDaemon
(`com.waldo.wtf.server`), reachable at `https://waldomacmini1.tailb07704.ts.net`
via Tailscale Funnel (public TLS → `127.0.0.1:8765`). The data lake, auth cache, and
`.env` live under `/Users/waldo/waldo-wtf/`; the code runs from the mini's checkout via
`tsx`. There is **no container, no image, no scp**: the mini pulls from GitHub.

**Where are you running?** Check `hostname` first. On the mini itself the steps below
run as written. From another machine (the usual case: the laptop checkout), steps 1-2
run locally and steps 3-7 run on the mini over `ssh waldomacmini1` (key-based, no
password). The commit must be pushed to `origin/main` before step 3.

Replaces the retired `/deploy-nas` (Docker-on-Synology) skill. The NAS is now a
backup-only target (nightly `com.waldo.wtf.backup`).

## Key paths / facts

- Code: `/Users/waldo/Sourcecode/waldo.wtf` (this repo). Entry: `node_modules/.bin/tsx src/cli.ts`.
- Data root: `/Users/waldo/waldo-wtf/{db,auth,whatsapp-inbox,whatsapp-archive,logs}` + `.env` (chmod 600).
- Service: LaunchDaemon `com.waldo.wtf.server` (`/Library/LaunchDaemons/com.waldo.wtf.server.plist`,
  template in `deploy/`). `KeepAlive` + the in-process watchdog replace Docker autoheal.
- Node: `/opt/homebrew/opt/node@22/bin/node` (pin node@22 — better-sqlite3 is ABI-locked, currently 127).
- Logs: `/Users/waldo/waldo-wtf/logs/server.{out,err}.log` (rotated by newsyslog).
- `sudo` on the mini **asks for a password** (verified 2026-12-07: `/etc/sudoers.d/waldo`
  no longer exists; only some Jarvis/hadeploy commands are NOPASSWD). An agent over
  non-interactive SSH cannot run `sudo`. Use the non-privileged routes below; do not try
  to work around the password.
- The service runs as user `waldo` with `KeepAlive` = true and `ThrottleInterval` = 10,
  so a process that exits is restarted by launchd within about 10 seconds.

## Routine deploy

1. **Pre-flight** — `npm test` green; `git status --short` clean (or confirm); on a branch, confirm.
2. **Local smoke** — run `/local-smoke` (throwaway DB + port). Stop on failure.
3. **Pull** — `git pull --ff-only` (or already on the intended commit).
4. **Deps** — `/opt/homebrew/opt/node@22/bin/npm ci`. If Node's ABI changed
   (`node -p process.versions.modules` ≠ what better-sqlite3 was built for):
   `npm rebuild better-sqlite3`. Verify `node_modules/.bin/tsx` exists.
5. **Restart**: without sudo (works for an agent): stop the server process as `waldo`
   and let launchd restart it:
   `pkill -TERM -f "waldo.wtf/node_modules/.bin/tsx /Users/waldo/Sourcecode/waldo.wtf/src/cli.ts"`,
   then wait until `pgrep -f` shows a new pid and `server.out.log` prints
   `waldo.WTF MCP server listening`. Never match a running `--add-account` login with
   that pattern: check `pgrep -fl` first. With a password (the operator, in a terminal):
   `ssh -t waldomacmini1 'sudo launchctl kickstart -k system/com.waldo.wtf.server'`.
6. **Re-assert exposure**: `/Applications/Tailscale.app/Contents/MacOS/Tailscale funnel status`
   (reading the status needs no sudo; changing it does)
   should still show `https://waldomacmini1.tailb07704.ts.net (Funnel on) → http://127.0.0.1:8765`;
   if missing, `sudo … funnel --bg http://127.0.0.1:8765`. Production is **Funnel**
   (public), not tailnet-only Serve — the claude.ai connector needs it (docs/deploy-macmini.md).
7. **Smoke** — `curl -sS https://waldomacmini1.tailb07704.ts.net/health` → `{"ok":true}`;
   then ask Claude (Desktop/web) `list_accounts` + `get_sync_status` — `last_ok_at` within minutes.
   Watch `tail -f logs/server.out.log` for `sync tick complete: N account(s), M ok, 0 error(s)`.

> The tick line reads `N account(s), P profile(s), M ok`; the profile count is only
> printed when it differs from the account count (guest tenants). Compare it with the
> last tick before the restart: a lower count means a profile dropped out.
>
> First tick after a restart can be slow if a Graph endpoint hangs (no per-request
> timeout); the watcher/watchdog start only after the initial tick completes. This
> is expected; subsequent 5-min ticks are fast.

## Migration deploy (`--migrate <name>`)

Migrations are native one-shots (no Docker). Recipes live in `docs/migrations/`.

1. Validate the recipe + prerequisites (schema version, CLI flag) from `docs/migrations/<name>.md`.
2. **Snapshot** the lake first: `cp /Users/waldo/waldo-wtf/db/lake.db{,.pre-<name>-YYYYMMDD}`
   (or trigger `com.waldo.wtf.backup`).
3. **Stop the writer**: `sudo launchctl bootout system/com.waldo.wtf.server`.
4. **Run the one-shot** from the data root so dotenv loads `.env`:
   `cd /Users/waldo/waldo-wtf && /opt/homebrew/opt/node@22/bin/node \
   /Users/waldo/Sourcecode/waldo.wtf/node_modules/.bin/tsx \
   /Users/waldo/Sourcecode/waldo.wtf/src/cli.ts --<migration-flag>` (checkpoints WAL on exit).
5. **Post-verify** (recipe's check), then restart:
   `sudo launchctl bootstrap system /Library/LaunchDaemons/com.waldo.wtf.server.plist`.

## `--dry-run`

Print the plan (steps, paths, the migration recipe if any) without executing.

## Rollback

- Bad deploy: `git checkout <prev>` → `npm ci` → restart as in step 5.
- Service wedged: `sudo launchctl bootout … && sudo launchctl bootstrap system <plist>`.
- Catastrophic: the NAS holds the pre-migration cold snapshot at `/volume1/docker/waldo-wtf/`
  and nightly snapshots at `/volume1/backup/waldo-wtf/` — restore the lake from there.
