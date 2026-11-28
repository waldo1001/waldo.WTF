# Plan: fix flaky chokidar watch tests in src/fs-node.test.ts

Approved by user 2026-11-28 ("If it has the same failure - fix it").

## Goal
`src/fs-node.test.ts > nodeFileSystem.watch > fires the callback when a matching file is created`
fails intermittently under full-suite load (observed on main 4a7bb65: 1 of 3 runs), and the
negative test then passes without exercising the non-matching branch, so the per-file coverage
gate on `src/fs-node.ts` (line 60) fails at random. This blocks the green-merge rule for items A-E.

## Cause
The tests assume chokidar is ready 200 ms after `watch()`. Under load it is not; with
`ignoreInitial: true` a file created before `ready` is treated as initial and never reported.

## Scope
- `src/fs-node.ts`: extract the body of `nodeFileSystem.watch` into an exported
  `watchDir(dir, glob, onEvent, onReady?)`; `nodeFileSystem.watch` delegates with no `onReady`.
  The `FileSystem` interface and production behaviour are unchanged.
- `src/fs-node.test.ts`: the three watch tests await the real `ready` signal and wait for the
  expected event with a deadline instead of fixed sleeps; the negative test also writes a
  matching file afterwards so it proves the watcher was live (exercises both branches).

## RED tests
1. `watchDir calls onReady once chokidar is ready` (fails: `watchDir` not exported).
2. Existing three watch tests rewritten on `watchDir` + ready.

## Out of scope
Any change to the WhatsApp watcher wiring, chokidar options, or other flaky tests.
