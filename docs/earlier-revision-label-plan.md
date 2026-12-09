# Earlier revision label plan

Goal: on an open PR, every branch CI run that tested an older head of the source branch reads
**passed/failed on earlier revision**, whether or not Repo Pulse happened to record a PR snapshot while that commit was
the head. Fixtures use generic placeholder names only.

## Problem

`validationLink` (`server/activity-highlights.ts`) compares a run's commit with the latest PR snapshot. When they
differ it marks the run `stale` only if some recorded snapshot carried that commit (`revision >= 0`). Otherwise it marks
it `revisionUnverified`, which the feed does not label. So in one PR's CI history, older runs show "passed on earlier
revision" or plain "passed" depending on when the app was running, not on what the run tested.

Observed on a copy of the live database (never committed): an open PR with five earlier branch runs, two labelled "on
earlier revision" and three unlabelled.

`revisionUnverified` exists for a real case: a run on a commit pushed **after** the latest PR snapshot, before the next
PR poll. That run tests a newer head, so it must not be called earlier.

## Rule

Evidence comes only from Azure timestamps, never from the local observed time. A rule based on "started before the
snapshot was observed" was rejected in review: the local clock can run ahead of Azure, and Azure updates
`lastMergeSourceCommit` asynchronously after a push, so a snapshot recorded seconds after a push can still name the
previous head. That would mark the newer head's run stale and hide its failure until the next PR snapshot.

For a **branch run** (not PR validation) attached to an **active** PR, whose commit differs from the latest snapshot's
`sourceCommit` and is not a recorded revision:

- a branch run on the same source branch exists for the head commit, and this run's `buildStartedAt` is strictly
  earlier than the earliest such head run's `buildStartedAt` → `stale` (earlier revision). CI queues a run when its
  commit is pushed (`buildStartedAt` is Azure's `queueTime || startTime`), so a run queued before the head was first
  built tested a commit the head replaced.
- otherwise (no head run yet, equal or later start, missing start time) → unchanged (`revisionUnverified`,
  "revision unknown").

Runs that already reach `validationLink` with a recorded revision keep today's behaviour. Branch runs without a commit
never attach to a PR (`branchPr` rejects them), so they are unaffected.

## Phase 0: owner decisions (before code)

Decided on 2026-12-09: the owner asked for a full send without choosing, so the recommendations below stand.

- [x] Agree the rule above (Azure-time evidence from the head's own CI run; no local-clock comparison)
- [x] Agree the side effects of `stale` replacing `revisionUnverified` for these runs, which match how recorded-revision stale runs already behave (`applyCiSummary` skips `run.stale`):
      an earlier failure no longer puts a "revision unknown" warning on the row when the head passes;
      an earlier run still queued or running leaves the headline when a head run exists;
      `historyCount` grows by the runs that leave the headline
- [x] Agree PR validation runs (merge preview) stay as they are: the preview commit also changes when the target branch moves, so the same inference is weaker there

## Phase 1: label every earlier branch run (one PR)

- [x] Test first, seen failing: open PR with head C3; branch runs on C1 (a recorded revision, passed), C2 (never recorded, failed, queued before C3's run) and C3 (passed). `relatedCi` marks C1 and C2 `stale`, C3 not, and `ciSummary` is C3 alone with tone `ok`
- [x] Guard test: a failing branch run on C4, queued after C3's run while the latest snapshot still names C3, stays not stale and headlines with the "revision unknown" note
- [x] Guard test: with no run yet for the head commit, an earlier unrecorded run stays `revisionUnverified` (not stale)
- [x] Guard test: a run queued at the same time as the head's first run, or without `buildStartedAt`, stays not stale
- [x] Guard test: a PR validation run without a SHA, or on an unrecorded preview, keeps today's behaviour (not stale)
- [x] Implement: in `projectCi`, record the earliest `buildStartedAt` per (repository, source branch, commit) for branch runs (CI triggers only, after review: a manual or scheduled run can retest the head after a newer push); `validationLink` uses it for branch runs only
- [x] Existing tests unchanged and passing, including `CI heads by revision and start evidence` (validation runs)
- [x] `npm run check:types`, `npm run lint`, `npm test`, `npm run test:ui` pass
- [x] Local check on a copy of the live database (never committed): the PR's CI history labels every run except the head build "on earlier revision"; count runs whose label changed across all repositories and spot-check a sample

Out of scope: PR validation runs, using push events as evidence (feature-branch pushes are not in the highlights
projection today), failure highlighting (`current` already excludes non-head branch runs), how stale runs render, CI
history ordering, any change to runs with no active PR.

Result of the live-database check (2026-12-09, local copy): 3 of 673 attached runs changed, all from current to
"on earlier revision", on 2 PRs; no CI summary changed. The PR observed earlier now labels every run except its head
build "on earlier revision".
