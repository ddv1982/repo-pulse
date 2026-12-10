# Council review fixes

Source: council review of `main` at 71b1ea4 (Claude Opus 5.5, GPT Sol 6.1, Gemini 4 Neon).

Scope is the confirmed bugs and the diagnostics gap. Retiring the full-feed mode, flipping test fixtures to Highlights,
retention, and the git-graph split are owner decisions and stay out of this plan.

## 1. Seen no longer invalidates Highlights

- [x] Proof (benchmark, not a kept test): a read after marking an event seen reuses the Highlights projection.
- [x] Failing test: Load more on a filtered `all` Highlights feed still works after marking a row seen (no `ACTIVITY_CHANGED`).
- [x] Add a `contentRevision` counter bumped by every content write; `acknowledge` bumps only `activityRevision` and the
      seen revision. Highlights cache and filtered cursors key on `contentRevision`.
- [x] `scripts/measure-activity.ts` also measures Highlights mode, including a read after marking one event seen.

## 2. Unexpected errors keep a trace

- [x] Failing test: an unexpected request error logs its message and stack to stderr, not only its name.
- [x] Log unexpected route errors and unexpected sync failures (no code) with message and stack to stderr. Responses stay
      unchanged.

## 3. Smaller sync bugs

- [x] Failing test: a repository whose Azure default branch changed gets the new branch on a later lookup.
- [x] Re-resolve the default branch of each enabled repository once per app start.

Dropped after reading the code: the 45 second `builds`/`activeBuilds` cache is deliberate (it coalesces overlapping
same-repository windows, per the comment in `azure-client.ts`), and removing it trades request budget for freshness.
Retiring PRs answered `NOT_FOUND`/`WRONG_REPOSITORY` costs at most three lookups per turn today and needs a decision on
what a vanished PR becomes in the feed. Both are left for the owner.

## 4. Checks

- [x] `npm run check:types`, `npm run lint`, `npm test`, `npm run test:ui` pass.
