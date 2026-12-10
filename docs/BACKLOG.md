# Backlog

The open work for Repo Pulse, in one list. Add an item when it is agreed and remove it when it ships. Finished plans are kept in [archive/](archive/) as a record.

## Product

The product roadmap and the product follow-ups that wait for a decision are in [PLAN.md](../PLAN.md): see [Product roadmap](../PLAN.md#product-roadmap) and [Deferred follow-ups](../PLAN.md#deferred-follow-ups).

## Working agreement

From the [improvement plan](archive/IMPROVEMENT-PLAN.md#phase-3-working-agreement). Both rules are written in [MAINTAINING.md](MAINTAINING.md#match-review-to-risk); they stay open until pull requests show them applied.

- Copy, CSS and layout changes get CI plus one review round; changes to `server/git.ts` and `server/checkout-*.ts`, `server/store-migrations.ts` and the per-repository key list in `server/store-state.ts`, `server/sync.ts` and `server/sync-lookups.ts`, and `server/azure-*.ts` keep the full cross-model review. Done when the next three copy or layout PRs took one review round.
- For a wording or default change, agree one representative row and any search trade-off before coding. Done when the PR description states the agreed row.

## When the code is next touched

From the [post-migration plan](archive/post-migration-plan.md#when-the-code-is-next-touched). Do each one as part of a change that already touches the code, not on its own.

- `EventData` as a union on `kind` instead of optional fields (`src/activity.ts`). Stored rows from older versions still need lenient reads. About 2 to 3 days.
- `request()` in `src/api.ts` trusts the response body to match the route map; validating it before returning is still open.
- New tests use narrow typed fakes instead of `stub<T>()`, which asserts a partial object as a complete one (`test/fixtures/typed.ts`).

## Only if use shows it

From the [improvement plan](archive/IMPROVEMENT-PLAN.md#fix-only-if-use-shows-it) and the [post-migration plan](archive/post-migration-plan.md#only-if-use-shows-it).

- A checkout refused over harmless local config such as `http.postBuffer` (`server/checkout-status.ts`): allowlist that one key when it happens.
- The cost of `ls-files --stage` on each status read (`server/checkout-status.ts`).
- `refs/pull/*` pages read and then discarded (`server/azure-client.ts`): measure with `scripts/measure-budget.ts` first.
- The delete guard hook copied to the temp folder fails where that folder forbids execution (`server/checkout-branches.ts`).
- Recovery refs under `refs/repo-pulse/` are never cleaned up.
- Cached history can mix if the Azure account changes, because repository IDs carry no account identity.
- SQLite JSON scans: `people:` search parses JSON per row (`server/activity-query.ts`) and `branchTipsBefore` expands every prior push (`server/store-queries.ts`). Revisit with the retention decision.
- Pull can fast-forward the wrong branch if a terminal switches branches at the wrong moment. This is documented in [MAINTAINING.md](MAINTAINING.md#local-git-actions), and Pull reports the outcome as unclear.
- Browser workflow tests run only on Linux in CI; Windows runs the rendered DOM suite. Add a Windows browser run only if a Windows-only UI bug appears.
