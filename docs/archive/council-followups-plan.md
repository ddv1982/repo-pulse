# Council review follow-ups

What the council review of 71b1ea4 raised and [PR #183](https://github.com/ddv1982/repo-pulse/pull/183) left open.
Phases run in order; each ends with `npm run check:types`, `npm run lint`, `npm test` and `npm run test:ui` passing.

Facts this plan rests on (2026-12-09):

- The full-feed mode cannot be reached by a user: `startApp` defaults `highlights` to `true` and `server.ts` passes no
  option. Only `createStore` (default `false`), the e2e fixture `setup` (default `false`) and tests use it.
- 8 of 62 e2e `setup` calls and 34 of 152 `createStore` calls in `test/` run Highlights.
- Full-feed-only code: `server/activity-ci.ts`, `src/ui/linked-pushes.ts`, `src/ui/linked-tag-builds.ts` and its test
  (194 lines), plus `foldCi`/`highlightsOnly` branches in `server/activity-query.ts` and `foldedCi` in `src/ui/`.
- The live database grows by roughly 1,000 events in 18 days (1,982 on 2026-11-21, about 3,000 on 2026-12-09). At that
  rate it reaches the 25,000 events where a Highlights rebuild costs about 15 to 35 ms in about a year.

## Phase 0: owner decisions

- [x] D1. Retire the full-feed mode. Decided: yes (the recommendation; owner asked for a full send without choosing).
- [x] D2. Retention. Decided: no retention for now, revisit at 15,000 events (the recommendation).
- [x] D3. A PR answered `NOT_FOUND` or `WRONG_REPOSITORY` is dropped from the active set with no feed row (the
      recommendation).
- [x] D4. The 45 second builds cache stays (the recommendation).

## Phases 1 and 2: tests run what the app runs, and the full-feed mode goes

Measured on 2026-12-09: with Highlights as the default, 34 unit tests and 81 UI tests fail. Most use rows Highlights
never shows (feature-branch pushes, plain branch deletions, most builds), so they test search, paging, migrations and
row rendering through data the feed no longer selects. The owner chose to do both phases in one PR: remove the mode,
then convert each failing test to Highlights-shaped data, or delete it only when the behaviour it checks is gone.

- [x] Delete `server/activity-ci.ts`, `src/ui/linked-pushes.ts`, `src/ui/linked-tag-builds.ts`,
      `test/linked-tag-builds.test.ts`, and the `foldCi`, `highlightsOnly` and `foldedCi` paths.
- [x] Remove the `highlights` option from `createStore`, `startApp` and the fixtures.
- [x] Drop the full-feed scenarios from `scripts/measure-activity.ts` and its note in `docs/MAINTAINING.md`.
- [x] Convert or delete the 34 failing unit tests (30 converted, 3 trimmed, 1 deleted); list each decision in the PR description.
- [x] Convert or delete the 81 failing UI tests (79 converted or trimmed, 2 deleted); list each decision in the PR description.
- [x] Give the sync UI tests' provider stubs a `checkConnection`, so its run no longer logs
      `provider.checkConnection is not a function`.
- [x] Confirm in the running demo app that Activity, search, Seen and the demo hotfix work (Load more needs more rows
      than the demo has; the UI tests cover it). The demo hotfix was a new-branch event Highlights never lists; it is now
      a push to main.

## Phase 3: history growth (needs D2)

- [x] Fill in `docs/usage-log.md` with the current size and event count, and record D2 in `PLAN.md`.
- [x] Only if D2 sets a rule (it does not, so nothing to build): test-first retention that keeps the four protected kinds of state, measured with
      `node scripts/measure-activity.ts --large` before and after.

## Phase 4: smaller sync items (needs D3, D4)

- [x] Failing test, then fix: a PR answered `NOT_FOUND` or `WRONG_REPOSITORY` is not looked up on the next turn
      (per D3).
- [x] Only if D4 says bypass (it does not, so nothing to build): failing test, then a manual Refresh reads builds without the shared cache.

## Phase 5: test suite and structure

- [x] Make the "two starts racing for one database" test (`test/server.test.ts`) take fewer rounds and synchronise on a
      file barrier instead of a start time; it takes 16 of the 28 seconds of `npm test`.
- [x] Replace the title-pattern skip list in `test:fast`, so renaming a test cannot drop a skip. Done with a `slow` test
      option rather than a file split, which would have copied the upgrade tests' local helpers.
- [x] Split `src/ui/git-graph.ts` (982 lines) into data, controller and view, as the other screens are laid out.
