# Follow-ups to the #188 performance change

Source: review of `1440858..c400ce0` plus a three-model council (GPT Sol 6.1, Claude Opus 5.5, Gemini 4 Neon).
Each unit that fixes a defect lands with a check shown failing on `main` first. Anything not named here is out of
scope.

## Phase 1: fix the demonstrated defects

- [x] 1.1 Fast-path CI counts across mixed repositories. `materializeRepo` fills `temp_ci_groups` only for a
  repository with folds, but `queryFastPage` reads `ci_scope` whenever the merged selection has any fold, so a
  repository without folds drops out of `original_ci_counts` (`server/activity-materialized.ts:184-189`, `:331-340`).
  Fix: run `insCiGroups` for every repository with highlights. Check: test in `test/unread-totals.test.ts` with
  repository A (folded failed run) and B (standalone failed run); read the latest page (fast), then insert an event in a
  third repository so the cursor's snapshot is older than the latest and re-read it (slow), before and after
  acknowledging A's folded run (which exercises `notifySeen` on the CI rows). Fails on `main` (fast build=1/failed=1,
  slow 2/2).
- [x] 1.2 In-flight reservation ownership. `runPage`'s `finally` deletes `inFlight[key]` unconditionally, so after
  `forget()` and re-add the obsolete read removes the replacement's reservation (`server/sync.ts:586`, `:747`).
  Fix: delete only when `inFlight.get(key) === entry`. Check: concurrency-3 test with held promises asserts that the
  replacement watch never runs two streams of the repository at once; fails first.
- [x] 1.3 Slot count and timer clobbering in `pump()`/`schedule()` (`server/sync.ts:641-676`). Slots are sized by due
  streams instead of distinct due repositories, and a finishing turn's `schedule(false)` replaces another turn's
  100 ms timer. Fix: slots from distinct due repositories; track the armed timer's due time on the same clock as
  `setTimeout` (separate from the `timer` handle that `start`, `wake` and `reset` use as the started flag), clear it
  when the timer fires and in `stop` and `reset`, and never postpone an earlier one.
  Check: "the scheduler drains due live work quickly" (`test/sync-scheduler.test.ts:556`) at concurrency 1 and 3,
  the 3 case failing first; plus a two-repository case (A finishes with more work, B finishes without) that fails first
  on the timer half.
- [x] 1.4 Continuing snapshots pruned for busy repositories. `dueStreams` applies the busy filter before pruning
  `continuingSnapshots`, so a half-read refs snapshot restarts from page 1 (`server/sync.ts:387-401`). Fix: prune
  against due streams before the busy filter. Check: two-repository concurrency-3 test that advances time past
  `SNAPSHOT_TTL_MS` while live turns continue, and asserts the refs continuation cursor survives; fails first.
- [x] 1.5 Background steps paced at up to 15 s. With no live stream due, `runPage` discards `runBackground`'s result
  (`server/sync.ts:550-553`), so the next turn waits `idleDelayMs()` (up to 15 s, it ignores pending jobs) instead of
  the 1 s before #188. Fix: return `runBackground`'s result so pending background work schedules a fast turn
  (`BUSY_POLL_MS`, 100 ms). Check: multi-page history import with `pollMs` between 1 000 and 15 000 and every
  stream's `nextAt` more than 15 s away; inter-page delay is 15 000 ms on `main`, 100 ms after.
- [x] 1.6 Uncaught store errors in `pump()`. At concurrency above 1, `ensureStreams()` and `dueStreams()` run
  synchronously in the `setTimeout` callback with no `try` (`server/sync.ts:654-655`), so a store error such as
  `SQLITE_BUSY` ends the process instead of being counted and rescheduled like a failed turn. Fix: catch there the
  same way the turn's `.catch` does. Check: concurrency-3 test whose store throws from `getStreams` once; the error
  counter rises and the next turn runs; fails first.

## Phase 2: one scheduler path

- [x] 2.1 Delete the `maxConcurrent === 1` branch in `pump()`, have `tick()` go through `launchTurn()` so `activeTurns`
  tracks every turn, and make the `createSync` default 3. Tests that call `tick()` directly still cover only single
  turns, so the scheduled tests from 1.2-1.6 keep explicit concurrency 1 and 3 cases. Check: full `npm test`.

## Phase 3: keep sync from starving user reads

- [x] 3.1 Size the reserve from foreground bursts: count queue starts (`diagnostics().totalStarts`, which covers both
  `run` and `read`) per user action through the routes (tag contents, PR review, connection check, checkout pulls).
  Record the largest burst. Expected around 12-15 of 60.
  Result (counted from the client code, not run): tag contents about 6 starts (`tagCommit` 2 for an annotated tag,
  `tagFiles` 1, the branch comparison 3), up to about 19 for a tag chain 8 deep; connection check up to 5; PR review 2;
  checkout pulls 0 (a store query). Reserve set to 12, leaving sync 48 starts a minute.
- [x] 3.2 Failing test in `test/azure-cli.test.ts` (fake `now`/`setTimer`, `limitPerMinute: 60`, `concurrency: 4`):
  sustained queued background demand, then a foreground read injected without awaiting the backlog must start at once
  (fake time 0) while budget remains. Add a case where foreground demand exceeds the reserve.
- [x] 3.3 Background lane in `server/azure-cli.ts`: `reserve` option (default 0, validated `0 <= reserve < limit`);
  background starts only while `starts < limit - reserve`, background running `< max(1, concurrency - 1)` and total
  running `< concurrency`; foreground first; a foreground request that coalesces with a pending background job of the
  same key promotes it; the rate timer also arms when only background work waits at the reduced threshold;
  Retry-After, `diagnostics().pending` and `close()` cover both lanes. Check: 3.2 passes; tests that background-only
  work recovers after the rolling minute, Retry-After holds both lanes, a foreground request with the key of a
  background job blocked at the reserve starts it at once and resolves both callers, `close()` rejects queued
  background jobs, and concurrency 1 still runs background work.
- [x] 3.4 Lane-bound clients at the composition root: `cli.background = { run, read }` on the same queue;
  `server/runtime.ts` builds a second `createAzureClient({ cli: cli.background })` for `createSync`, history import,
  rewrite check, fork-origin check and `createDefaultBranchCheck`. Routes keep the foreground client. Separate client
  caches mean a route never waits on a cached promise that sync created. Manual refreshes and backfills run inside
  sync turns, so they use the background lane by design; the reserve keeps route reads fast, not those. Set `reserve`
  from 3.1 in `runtime.ts`. Test seam: `startLocked` builds the queue inline, so extract an exported function in
  `server/runtime.ts` that takes `cli` and returns the route client and the background consumers' client (tested the
  way `createDefaultBranchCheck` is). Check: with a fake `cli`, a read through the background consumers' client
  enqueues in the background lane and a read through the route client in the foreground lane.

## Phase 4: cleanup

- [ ] 4.1 Move `grouped` into `server/activity-materialized.ts`, export it, use `grouped('scoped')` for
  `GROUPED_REPO`, and import it in `server/activity-query.ts` (the existing import direction; the reverse would be a
  circular import that fails at load). Leave `GROUPED_CI`. Check: full suite.
- [ ] 4.2 Remove the unreachable header-only render branch in `src/web.ts` (header meta is a subset of page meta) and
  the unused `metadata` serialization in `src/ui/refresh.ts`. Check: `npm test`, `npm run check:types`.

## Not doing

- Persisting the per-repository or seen revision counters: their caches are in memory too and one process owns the
  database.
- Raising the Azure limit or queue concurrency, or a priority-only queue change: the rolling budget, not order, is the
  bottleneck.
- Measuring #188's call reduction against `1440858`: it audits the past change and does not inform this plan.
- `AsyncLocalStorage` or a priority argument on every client method for 3.4: implicit context rides on shared cached
  promises, and per-method arguments spread through about 20 signatures with a silent foreground default.
- A permanent fast-versus-slow comparison switch in production code, search tuning, or dropping the `activity_group`
  index.
