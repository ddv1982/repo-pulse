# Feature branch activity plan

Archived on 2026-12-07. One item is open: the Imported history note (4B), moved to [Deferred follow-ups](../../PLAN.md#deferred-follow-ups). Shipped in #177 (Phase 1), #178 (Phase 3) and #179 (Phase 4A). The Highlights rules are described in [MAINTAINING.md](../MAINTAINING.md#activity-rows).

Goal: work on an open feature branch (its open PR, pushes and branch CI) is visible in Repo Pulse,
not only merged work. Fixtures use generic placeholder names only.

Decisions taken for the full-send run:

- Unread stays a Highlights concept. Full activity is a browsable log without its own unread triage.
- Live pushes to an open PR stay quiet in Highlights (deferred to Phase 4).

## Phase 1: Highlights show open PRs and their branch CI (PR 1)

- [x] A PR whose latest stored state is active and not draft, with no live milestone, gets one `open` highlight on its latest imported snapshot
- [x] The `open` highlight retires when a live milestone exists or the latest state is draft, completed or abandoned
- [x] Feed labels the `open` highlight "Already open"
- [x] Branch CI (`individualCI`/`batchedCI`) on a same-repo, non-fork, non-default branch with exactly one active PR links to that PR row, matched against `sourceCommit`
- [x] A verified current-revision branch CI failure keeps its own highlight row with a `ciHost` link, and does not fold into an imported PR row
- [x] PR detail (`relatedActivity`) lists branch CI runs of the PR's source branch
- [x] Unit tests cover: imported open PR, draft excluded, later merged without duplicate, two PRs on one branch, fork exclusion, stale SHA
- [x] `npm run check:types`, `npm run lint`, `npm test` pass
- [x] App run against a fixture database shows the open PR with its branch CI

## Phase 2: dropped

Dropped by the user after Phase 1 merged: Highlights plus PR detail already cover the feature-branch case,
so a Highlights / Full activity toggle is not needed.

## Phase 3: Git Graph open PR badges and checkout bridge (PR 3)

- [x] `commitActivity` ranks the latest PR state per PR first and badges `sourceCommit` as Open PR only when the latest state is active
- [x] The checked-out branch offers Open PR: met by the Git Graph badge on the checkout's pushed head, which opens the PR detail (separate checkout-panel link dropped as redundant)
- [x] Tests and checks pass; app run shows the badge and its link

## Phase 4: live revisions of open PRs

Council (Opus 5.5, Sol 6.2) reviewed 2026-12-07. Design: a live PR snapshot whose `sourceCommit` differs from the
previous snapshot's gets a `new-revision` highlight, and only the newest one per PR keeps it. The highlight moves
to the newest snapshot instead of folding snapshots into one row, so the row shows the PR's current title, head and
votes, and paging, counts and acknowledgement in `activity-query.ts` stay untouched. No schema or sync change: the
source commit is already in the PR fingerprint (`server/normalize.ts`), so every push stores a new live snapshot.

### 4.0 Owner decisions (before any code)

- [x] Representative row agreed via full-send (placeholder data only): label `New revision` on the existing PR row (`PR 640 · Example open change`, `feature/example-change → main`). Deviation: the proposed `head abc1234` was dropped because PR rows have no head token; the head stays in PR detail and the Git Graph badge. Row is dated at observation time, never worded "pushed at"; the actor shown is the PR author, not the pusher
- [x] Scope agreed: every active, non-draft, same-repo PR in monitored repos (not limited to the checked-out branch or the reader's own PRs)
- [x] Retirement agreed: merge, abandon or a switch to draft retires the revision row; the first live revision retires "Already open"
- [x] Force-push agreed: the "History rewritten" push row and the revision row both stay

### 4A: projection and feed (one PR)

- [x] Test first, seen failing: a live active non-draft snapshot whose `sourceCommit` differs (case-insensitive) from the previous snapshot gets `new-revision`
- [x] Snapshots that change only `previewCommit`, votes, title, or a previously missing `sourceCommit` get nothing
- [x] After A→B→C only the C snapshot keeps `new-revision`; A→B→A highlights the last A snapshot
- [x] A reason `prReason` already gives the snapshot (review-ready, reopened, retargeted, review votes) wins over `new-revision`
- [x] A draft PR's revisions stay quiet; merge, abandon or draft retires the revision row
- [x] On a PR open before monitoring, the first live revision retires "Already open" (no Phase 1 test needed changing: none had a live source change)
- [x] The revision highlight is added in history order so `latestHosts` stays correct: current-revision branch CI folds into the revision row, and an approval after the revision remains the host
- [x] A live CI failure before any live revision still stays its own row (fold guard unchanged)
- [x] `new-revision` added to `HighlightReason` with the agreed label in `src/ui/feed.ts`
- [x] e2e: a PR with two live revisions shows one Unread row with the agreed label and row text
- [x] `npm run check:types`, `npm run lint` (complexity of `recordPrHighlights` at most 30), `npm test`, `npm run test:ui` pass
- [x] App run on a fixture database: two revisions give one Unread row at the top; output shown
- [x] One check against a real PR (local only, never committed) that Azure updates `lastMergeSourceCommit` after a push, including with merge conflicts. Verified on a local copy of the live database: 114 live source changes across 66 PRs, giving one revision row per PR. The merge-conflict case could not be isolated in that data
- [x] Review fix (Sol): fork PR pushes stay out of `new-revision`, using the same-repository check as the active PR index
- [x] Review fix (Codex, Sentry): a draft or closed state clears an earlier revision, so draft → ready or abandon → reopen does not bring back an old revision row

### 4B: conditional

- [ ] Only if the owner still misses untouched pre-monitoring PRs after 4A: an "N already open" note in the collapsed Imported history summary, keeping the reader's disclosure choice

Out of scope: read-time grouping of PR snapshots, one row per push, highlights on push rows, naming the pusher,
per-reader or checkout scoping, fork PRs, Azure iteration polling, schema changes, Full activity.
