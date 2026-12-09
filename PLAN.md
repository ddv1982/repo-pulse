# Repo Pulse roadmap

Repo Pulse helps testers see what changed across watched Azure DevOps repositories and open the source evidence. The app runs locally, uses the existing Azure CLI sign-in, and reads Azure activity.

Branch and push monitoring, PR merge evidence, grouped Activity, saved filters, resumable history import, and verified switching to Activity branches in linked checkouts are implemented. The [coverage guide](docs/COVERAGE.md) describes what the app can establish today.

## Shipped coverage

Repo Pulse records tag changes, checks live branch moves for history rewrites, keeps fork source details and reviewer votes, loads discussion counts and policy evaluations on demand, and shows gaps when reads fail. See the [dated Azure probe results](docs/probe-results.md) for the payload evidence behind this work.

## Product roadmap

1. **Trace deployments to revisions.** Start with whichever mechanism the target organization uses, YAML Environments or classic Releases. Follow a known revision through its run and artifact into a named environment. Verify failed attempts, retries, and rollbacks before presenting deployment evidence.
2. **Add broader build and test context.** Verify how shared pipelines and secondary repositories appear in Azure. Link test results and artifacts when their relationship to the run is known.
3. **Revisit outgoing PR coverage when there is a representative repository.** The project-scoped source filter returned no PRs in either sampled repository. Verify scope with a known fork or cross-project outgoing PR before adding a polling stream. Record which repository and project scopes were tested, denied, or unsupported.

## Deferred follow-ups

- **Database retention.** Decided on 2026-12-09: no retention for now. The live database grew from 1,982 to about 3,000 events in 18 days, which reaches the 25,000 events where a Highlights rebuild costs 15 to 35 ms in about a year (`node scripts/measure-activity.ts`). Revisit at 15,000 events. Any retention rule should preserve unread activity, open PR and build state, and branch baselines.
- **Packaging and shared setup.** Gather feedback from two weeks of daily use and a few testers trying demo and live mode before deciding whether to package Repo Pulse for others.
- **Fork origin for snapshot-discovered branches (optional).** Use PR iterations `commonRefCommit` or merge bases, shown as text only ("shares history with P from `abc1234`"), never a fork line.
- **Local clones as an ancestry accelerator (optional).** Use local objects for zero-call ancestry checks only when they are present, with the existing `checkout-git.ts` guards. Never fetch.
- **Fork re-check when a late pull request arrives.** Skipped after measuring on 2026-11-20: 81 of 93 push creations have a PR, often stored after the creation (up to 25 hours later), and in 81 of 81 its target was already the repository's most common PR target, which the check already takes as a candidate. Revisit when a repository's PRs often target another branch.
- **Already open PRs in collapsed Imported history.** An open PR that predates monitoring and has had no live push since keeps its Already open row in Imported history, which is collapsed when live rows exist. Add an "N already open" note to that group's summary only if the owner still misses these PRs in use. Deferred on 2026-12-07 ([plan](docs/archive/feature-branch-activity-plan.md#4b-conditional)).
- **Read the repository's default branch for the fork check.** Skipped after measuring on 2026-11-20: the most common PR target was `main` in 4 of 4 repositories. Revisit for a repository with no stored PRs.

## Constraints

- Watch whole repositories by default. Filters affect the Activity view and opening an item never marks it seen.
- Keep one Azure request queue with a budget of 60 calls/min and four calls in flight. The queue also handles CLI-backed prerequisite checks. Activity reads are typed Azure DevOps reads sent over REST with an Azure CLI token. Measure with `scripts/measure-budget.ts` before changing the polling model.
- Keep zero runtime npm dependencies and no bundler: Node 26 running TypeScript ES modules directly, `node:sqlite`, strict TypeScript checking (strict JSDoc checking for the one CommonJS Git hook), `SafeHtml` templates, and native `@import` CSS modules. The one exception is browser code copied unchanged into `web/vendor/` (idiomorph, which merges each render into the page); see `docs/MAINTAINING.md`. Browser TypeScript is compiled with `tsc` to `dist/` (`npm run build:web`, which runs automatically before `npm start`, `npm run demo` and the tests).
- Keep status labels readable without color. Preserve keyboard focus, visibility, and scroll across refreshes.
- A successful build or merged PR does not establish deployment. Partial evidence should stay visible as partial evidence.
- Service hooks, audit ingestion, notifications, and packaging can wait for a demonstrated need.

See [Azure API research](docs/FULL-COVERAGE-RESEARCH.md) for endpoints, source references, and proof cases. See [maintainer notes](docs/MAINTAINING.md) for architecture, checks, and local measurements. Open engineering work is listed in the [backlog](docs/BACKLOG.md).

The [completed phase checklist and validation notes](https://github.com/ddv1982/repo-pulse/blob/b8fb8561854d472bcc17543326df5c4644c53cd8/PLAN.md#repository-and-pr-coverage-item-1--complete) are available in Git history.
