# Usage log

The [usage period](BACKLOG.md#usage-period) from the [improvement plan](archive/IMPROVEMENT-PLAN.md#phase-4-use-then-decide): two weeks of daily use, then the retention and packaging decisions in [PLAN.md](../PLAN.md). Add one dated line per friction point: what you were trying to do, what went wrong or was missing, and whether it was fixed.

## Database size

| Date       | Size    | Events | Note                                       |
| ---------- | ------- | ------ | ------------------------------------------ |
| 2026-11-21 | 10.1 MB | 1,982  | Last write before the improvement plan     |
| 2026-11-30 |         |        | After one week                             |
| 2026-12-07 |         |        | After two weeks                            |
| 2026-12-09 | 10.2 MB | 3,006  | Retention decision recorded in PLAN.md     |

## Friction

- 2026-11-29: Wanted to switch branches straight from a Git Graph branch label, as in VS Code's Git Graph. Added as an owner-approved exception to the usage period: branch labels switch through the existing verified switch; no commit or detached HEAD checkout.
- 2026-11-29: "Read-only" no longer described the checkout actions. Replaced it with the follow-only rule in MAINTAINING.md and README, owner-approved during the usage period, and removed the one action that broke it: carrying follow-up commits by cherry-pick. Review still lists those commits.
