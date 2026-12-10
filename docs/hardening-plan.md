# Hardening plan after #191

Drafted on 2026-12-10 from a council review (GPT Sol 6.1, Claude Opus 5.5, Gemini 4 Neon) of `main` at `a03c07e`. Each line below is one verifiable unit. Tick it only after its check has run and its output is recorded in the pull request.

This plan stops adding Activity speed. It spends the effort on correctness at the edges, a safety net under the sync scheduler, and numbers in place of estimates for the Azure budget. Warm Activity reads are 2 to 5 ms at 1,100 to 25,000 events (`node scripts/measure-activity.ts`), so speed is not the constraint.

## Phase 1: Defects that reach the user

- [x] 1.1 A build whose stored `definition.name` is not a non-blank string shows its normalized title instead of breaking the page. `activityTitle` (`src/activity-text.ts:163`) uses `definition.name` only when `typeof name === 'string' && name.trim()`, otherwise `event.title`, otherwise `CI run`. The feed row (`src/ui/feed.ts:319`) and the detail view (`src/ui/activity-detail.ts`) both take their title from `activityTitle`, so one fix covers both. Check:
  - for `name: 123`, `name: {}`, `name: ''` and `name: '   '`, `activityTitle` equals the event's `title`, or `CI run` when the title is absent too;
  - rendering the row does not throw;
  - an ordinary name renders unchanged.

  The number and object cases fail first with `subject.split is not a function`, and `'   '` fails first by returning a blank title. Remove the item from `docs/BACKLOG.md`.
- [x] 1.2 `schedule()` guards its own store read. When `idleDelayMs()` throws, it counts the error, logs it and waits `pollMs`. That covers `reset()`'s unguarded `schedule()` (`server/sync.ts:755`), which today rejects the reset, leaves no timer and stops polling for good. Remove only the try/catch around the free-slot `schedule(false)` in `pump()` (`server/sync.ts:663-672`), which existed for this. Keep the one around `ensureStreams()` and `dueStreams()` (`server/sync.ts:640-652`). Check: a new test where the store throws once during `reset()`'s reschedule asserts that `reset()` resolves and reads resume. It fails first because `reset()` rejects with the store error and no read happens over 150 s of mocked time. The existing store-error tests (`test/sync-scheduler.test.ts` around 594, 1262, 1360) still pass.
- [x] 1.3 Returning to the app after a laptop sleep starts a read at once. There are two causes, and this unit fixes both:
  - `schedule()` compares due times on `Date.now()` (`server/sync.ts:681`). After a resume the wall clock has jumped forward but timers have not, so a later `wake()` computes a later due time and is ignored. It should compare on `performance.now()`.
  - `checkOnForeground()` returns without waking when streams are already due (`server/sync.ts:718`), which is the usual state after a long sleep. It should call `wake()` on that branch.

  In both cases the user waits up to `MAX_IDLE_POLL_MS` (15 s). Check: two tests mock only `setTimeout`, stub `Date.now` and `performance.now` separately with `t.mock.method`, and arm the idle timer while every stream's due time is in the future. Each then moves `Date.now` forward an hour without ticking, so streams are due by wall clock. The first test calls `wake()`; the second calls `checkOnForeground()`. Each fails first (no read within `BUSY_POLL_MS`), then passes.

## Phase 2: A safety net under the sync scheduler

- [x] 2.1 A seeded randomized scheduler test (`test/sync-invariants.test.ts`).
  - **Setup:** it drives `createSync` on mocked `setTimeout`, with `Date.now` and `performance.now` stubbed to the same simulated clock. It covers 1 to 5 repositories, concurrency 1 and 3, read latency up to 30 s, coded and uncoded read failures, store throws in bursts of 1 to 3 consecutive calls, multi-page snapshots, background jobs, `refresh`, `wake`, `checkOnForeground`, `forget` and re-add, and `reset` (never two at once, as `server/routes/context.ts` coalesces them). One more operation sets a random stream's `nextAt` 1 to 60 s ahead. It stands in for cadence and backoff expiry, which the long intervals below rule out, and it is what lets a free-slot bug show. `start()` runs once, before the first operation and outside a burst, as `server/runtime.ts` does at boot. Failures stop partway through the random phase, and operations continue after them. `stop()` is the last operation and may land while a reset is pending.
  - **Driver rules:** a synchronous throw from `refresh`, `forget`, `wake`, `checkOnForeground` or `stop`, and a rejection of `reset()` when its `clear` callback throws, are caught by the driver and are not violations. Any throw out of `t.mock.timers.tick()` is one, because it came from a timer callback. Turns in flight are counted as provider reads plus background jobs in flight. The driver advances to the next timer rather than in fixed steps.
  - **Seeds:** it runs a fixed list of seeds, chosen so that each mutant below fails on at least one, and records every violated invariant per seed, with the seed and the operation trace, rather than stopping at the first.
  - **Invariants:**
    - at most one read in flight per repository within one watch generation (a read from a forgotten watch may overlap its replacement);
    - turns in flight never exceed `concurrency`;
    - no uncaught exception or unhandled rejection;
    - work-conserving: once failures stop, while the scheduler is started, not stopped and no `reset()` is pending, if an enabled stream stays due, its repository has no read in flight and fewer than `concurrency` turns (background turns included) are running throughout, a read for that repository starts within `MAX_IDLE_POLL_MS` plus `pollMs`, measured from when the last of those conditions began, including a reset resolving;
    - drain: let Q be the time of the last operation and failure, before `stop()`, and after any pending `reset()` resolves. The test builds `createSync` with `intervalMs` and `refsIntervalMs` longer than any drain bound, so a stream read during the drain is not due again within it. From Q, background jobs return false at once and lookups answer at once. Every stream counted in P finishes within `MAX_IDLE_POLL_MS` plus (turns in flight at Q plus P) times (largest latency plus `pollMs`). P counts:
      - the pages the fake provider still owes each stream due at Q, with a snapshot restarted after `SNAPSHOT_TTL_MS` counted from page one;
      - one more full read for a stream whose refresh generation is newer than its open window, because `completePage()` (`server/sync.ts:197`) makes it due again at once;
      - one full read for every stream in failure backoff, because that backoff is capped at 30 minutes (`server/sync.ts:224`) and may expire during the drain. Such a stream cannot start before its backoff ends, so its own deadline counts from that expiry rather than from Q;
      - six streams from page one for every enabled repository with no stored streams at Q (a re-add whose `refresh()` threw).
    - no read starts after `stop()` resolves.

  One comment in `server/sync.ts` names the invariants and points to the test. Check: the test passes on this branch over the full seed list in under 5 s. It also fails, on at least one seed and on the named invariant, for each of three single-defect mutants of this branch, run as scratch edits and not committed:
  - (a) the release in `runPage`'s `finally` made unconditional fails the one-read-per-repository invariant;
  - (b) `if (!slots && !activeTurns.size) schedule(false)` restored in `pump()`, with the `busy` filter dropped from `idleDelayMs()`, fails work-conserving;
  - (c) 1.2's guard in `schedule()` removed, with `pump()`'s catch handlers passing `failed = false`, fails no-uncaught-exception.

  If a mutant passes, fix the generator; do not weaken the invariant.
- [x] 2.2 Remove the `active` promise (`server/sync.ts:287`). It only ever holds the oldest entry of `activeTurns` or null. `tick()`, `stop()`, `reset()` and `status()` read `activeTurns` instead. Check: `npm test` and 2.1 pass unchanged.

## Phase 3: One Activity path or a proven pair

The fast path (`queryFastPage` and the patching in `notifySeen`, `server/activity-materialized.ts`) re-implements the slow path's counts. That duplication held #190's mixed-repository CI-count bug. Forcing the slow path (`useFastPath = false`, `server/activity-query.ts:590`) passes all 738 tests, so the fallback is compatible. The existing suite catches some fast-path mutations (reverting `insCiGroups.run` at `activity-materialized.ts:190`, or patching lines in `notifySeen`), but not all: making `ciVisible` always empty (`activity-materialized.ts:331`, so the new view's CI filter options include seen runs) also passes all 738.

- [x] 3.1 `scripts/measure-activity.ts` gains a scenario with pull requests, folded and attached CI runs and branch lifetimes, and a `--slow-path` flag.
  - **The flag:** an internal store option, not an HTTP parameter. It stops the fast query, the fast-table materialization, the patching in `notifySeen` and the `seenRevision` invalidation of `temp_highlight_keys` (`activity-materialized.ts:256`). The highlight cache and `temp_highlight_keys` stay populated, so the flag measures what deletion would leave.
  - **Warm:** the median, over five runs, of each run's p95 after warm-up.
  - **Cold:** the first request on a fresh store, fixture construction excluded, taken as the median of five fresh stores.

  Check: the script prints warm and cold first page, `afterSeen` and `loadedWindow` for both paths at 3,000 and 25,000 events, recorded in `docs/MAINTAINING.md`.
- [x] 3.2 Decide from 3.1, and record the decision here before coding. Delete the fast path if the slow path meets both of these:
  - at 25,000 events in the new scenario, warm first page and `afterSeen` are at most 25 ms, and `loadedWindow` at most 50 ms;
  - at 3,000 events, warm first page is at most 10 ms.

  These are well under what a person notices on a local page. 25,000 events is over a year away at the current rate and past the retention revisit at 15,000.
  - **If deleting:** remove `queryFastPage`, `temp_activity_groups`, `temp_ci_groups`, `temp_activity_folds`, the patching in `notifySeen`, the `seenRevision` invalidation of `temp_highlight_keys` (its keys do not depend on seen state) and the `--slow-path` option. Keep the highlight cache and `temp_highlight_keys`.
  - **Otherwise:** keep the fast path and add a parity test comparing both paths across views, repository selections, folds, cursors and seen or unseen toggles, with expected values so a shared mistake cannot pass.

  Check: `npm test` passes. For deletion, 3.1 reruns within the budget. For parity, the test fails with the `ciVisible` mutation above, which the current suite passes.

  **Decision (2026-12-10):** keep the fast path and add the parity test. At 25,000 events the slow path's warm first page was 340 ms and `loadedWindow` 619 ms, over ten times the budget; at 3,000 events its warm first page was 13 ms. The lifecycle scenario is also slower on the fast path (34 ms warm at 25,000 events) than the plain pushes behind the 2 to 5 ms figure above. Full numbers are in `docs/MAINTAINING.md`.

## Phase 4: Measure the Azure budget instead of estimating it

- [x] 4.1 Copy diagnostics reports, per lane (foreground and background): starts in the last minute, pending, running, the longest queue wait in the last minute and the age of the oldest pending job. It also reports `reserve` and `throttledCount`, the number of `retryAfter()` calls (`server/azure-cli.ts:236`). These come from `diagnostics()` (`server/azure-cli.ts:316`) and `CliDiagnostics` in `src/contract.ts`. A background job promoted by a foreground request counts once, as foreground, with its wait measured from promotion. Check: a fake-clock test in `test/azure-cli.test.ts` saturates the background lane, then reads back a foreground wait of 0, a nonzero background wait and one start for a promoted job.
- [x] 4.2 `scripts/measure-budget.ts` runs its simulated calls through the real `createAzureCli` (60 per minute, concurrency 4, reserve configurable), with latency on the simulated clock and `Date.now` and `performance.now` stubbed to it. Check: for 10 repositories in initial sync, with the same foreground burst the size of a tag's contents injected once the background lane is saturated, it prints for reserve 0 and reserve 12 the foreground sample count, foreground wait p95 and max, and the time to finish initial sync. Equal results are recorded as "no effect in this scenario".

  **Result (2026-12-10):** reserve 12 cut the foreground burst's wait from 29.6 s to 1.6 s and lengthened initial sync from 325 s to 426 s. The numbers are in `docs/MAINTAINING.md`.
- [ ] 4.3 Live reading, no code. On one workday the owner copies diagnostics at startup, during initial sync, at idle and right after opening a tag, and records the 4.1 fields in `docs/usage-log.md`. Decide whether reserve 12 changes, including a decision to keep it. Check: four dated rows and a one-line decision.

## Phase 5: Documentation that matches the code

- [x] 5.1 Move the finished plans into `docs/archive/`: `docs/*-plan.md` other than this one, and `PLAN-full-send.md` (12 of 12 ticked).
  - **Links:** fix relative links inside the moved files (for example `../src/` in `git-graph-search-plan.md`) and links into them, including `docs/usage-log.md`'s link to `BACKLOG.md#usage-period`.
  - **Backlog:** in `docs/BACKLOG.md`, close the usage period, keeping the usage log's notes on reconstructed counts. Remove the `/api/state` item (`server/routes/state.ts:46` already strips stream internals) and the finished Architecture refactor section.
  - **Stale box:** tick the merged box in `docs/azure-account-switch-plan.md`.

  Check:
  - `grep -n '^\s*- \[ \]' *.md docs/*.md` lists only this plan;
  - `grep -rnE '(council-fixes|council-followups|earlier-revision-label|git-graph-search|perf-188-followups|post-185-followups|sync-free-slot|azure-account-switch)-plan\.md|PLAN-full-send' --include=*.md --exclude=hardening-plan.md . | grep -v node_modules | grep -v archive/` prints nothing;
  - a one-off script confirms that every relative link in the moved files, `docs/BACKLOG.md` and `docs/usage-log.md` resolves to an existing file and heading.

  **Done (2026-12-10):** `PLAN-full-send.md` was not in the repository, so there was nothing to move for it; `PLAN.md` is the live roadmap and stays.

## Not doing

- **Runtime invariant assertions in production.** A throw in the timer path is the crash class 1.2 removes, and a logging-only check adds nothing 2.1 does not.
- **A scheduler rewrite or state machine.** No live defect beyond 1.2 and 1.3 was found. Revisit if 2.1 finds two or more new ones.
- **Changing `lag()`.** Its count includes streams waiting for a sibling read, but it only feeds copied diagnostics. The siblings of a repository whose read sits in the Azure queue are also waiting on Azure, and 4.1 measures the queue directly. Revisit if 4.3 shows it misleads.
- **Changing the Azure limits.** The limit of 60 per minute, queue concurrency 4 and sync concurrency 3 stay as they are; Phase 4 measures first.
- **Removing `json_extract`, generated columns or schema changes.** `queryFastPage` uses none. The post-page enrichment that does use them runs on both paths, and 3.1 measures it. Search is about 10 to 12 ms at 25,000 events.
- **Optimizing `attachedOptions` (`server/activity-query.ts:601`) or `markLatestPrMilestones`.** Only if 3.1 shows they dominate.
- **Resetting `liveTurns` when no background work is pending.** Checking for background work on each live turn is cheap and picks new work up promptly.
- **`EventData` as a union, and response validation in `src/api.ts`.** They stay under "when the code is next touched".
- **Retention.** Decided on 2026-12-09; revisit at 15,000 events.
