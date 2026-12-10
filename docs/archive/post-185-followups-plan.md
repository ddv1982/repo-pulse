# Follow-ups after PR #185

The five follow-ups listed after the earlier revision labels work (PR #185), in one PR. Fixtures use generic
placeholder names only.

## 1. Unread only, Seen, then Load more restarts the list

`pageRevision` (`server/activity-query.ts`) puts the seen revision into the cursor of the Unread only (`new`) view, so
marking any row Seen makes the next page fail with `ACTIVITY_CHANGED` and the browser reloads from page 1. A group's
place in the order (`time`, `observed`, `key`) comes from all its members, not from read state, so the keyset cursor
stays valid: a row marked Seen only drops out of later pages, which is what Unread only means.

Found while checking in the browser: the client already recovers. It re-reads its loaded window (not page 1) when it
knows the revision moved, and retries the same way after `ACTIVITY_CHANGED`. So the server change removes a rejected
request in a narrow race and the CI seen revision that existed only for it; it makes no visible difference in normal use.

- [x] Test first, seen failing: in `new` view, acknowledging the first page's rows and then loading the next page with
      its cursor returns the next unread rows instead of `ACTIVITY_CHANGED`; a row on a later page that was marked Seen
      in between is left out
- [x] Implement: drop the seen revision from the page revision
- [x] Existing cursor tests still pass, including content changes that must still ask for a reload

## 2. Validation runs on an earlier merge preview

PR #185 dated a PR head by its first CI-triggered branch run. PR validation runs were left out. The same evidence holds
for them: a `pullRequest` run of `refs/pull/N/merge` tests the merge commit the ref points to when it is queued, and
that ref only moves forward. So a validation run queued before the first `pullRequest` run of the latest snapshot's
preview commit tested an earlier preview.

Decision: this changes the label only ("on earlier revision" instead of "revision unknown"). Whether a failure gets its
own row stays as it is. A validation failure on a recorded earlier preview already keeps its row when it failed while
its preview was current, so the unrecorded case should not differ. The UI fixture row from the PR #184 finding (a
validation run with no run on the newer preview) has no such evidence and correctly stays "revision unknown".

- [x] Test first, seen failing: validation runs on previews P1 (recorded), P2 (unrecorded, queued before P3's first
      run) and P3 (current): P1 and P2 read stale, P3 does not, and the CI summary is P3 alone
- [x] Guard test: a validation run queued after the current preview's first run, or with no run on the current
      preview, stays not stale
- [x] Guard test: a manually queued run of the current preview does not date it
- [x] Guard test (from review): a manually queued earlier validation run is not dated either, since it can pin any commit
- [x] Implement: `firstQueuedCommits` also records `pullRequest` runs of `refs/pull/` refs; `projectCi` looks up the
      latest `previewCommit` for validation runs
- [x] Existing tests pass; the two PR #185 guard cases that pinned validation runs to the old rule are replaced by the
      validation tests above

## 3. Filters and search miss CI runs attached to another row

A status or CI type filter already lists the runs attached to rows (`highlightScope`). Two gaps remain:

- the filter menu is built without those runs, so a status that only an attached run has is never offered;
- search leaves them out, so a pipeline name finds nothing.

- [x] Test first, seen failing: a failed run attached to a PR row offers `status:failed` in the filter menu, and the
      offered filter returns that run
- [x] Test first, seen failing: searching an attached run's pipeline name returns that run
- [x] Test first, seen failing (from review): the menu keeps those choices when a type filter is selected
- [x] Implement: search scope includes attached runs, as the CI filters do; the filter menu adds the kinds and
      statuses of attached runs (not evidence, which their filter would not match)
- [x] UI check: in the running app, the filter menu offers the status and search finds the run (the same check on
      `main` lacks the status in the menu)

## 4. Long Git Graph UI test

"Git Graph shows a merged branch and exact CI links alongside the Activity feed" covers about 370 lines of checks.
Profiled alone it took 16 to 42 s with no single slow step (the largest was about 1.1 s), against the suite's 60 s
limit. It timed out once under full-suite load.

- [x] Give this test its own 120 s timeout, with the reason in a comment
- [x] The test passes alone and in the full UI suite (61.2 s in one full run, past the old limit)

## 5. Usage log rows

`docs/usage-log.md` has empty rows for 2026-11-30 and 2026-12-07.

- [x] Fill the Events column from the local database (events recorded by the end of each day); mark Size as not
      recorded, since a past file size cannot be recovered. Recording times before 2026-11-24 were rewritten (the
      2026-11-21 count reads 0, not 1,982), so the rows are marked reconstructed

## Finish

- [x] `npm run check:types`, `npm run lint`, `npm test`, `npm run test:ui` pass
