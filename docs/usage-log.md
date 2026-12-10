# Usage log

The usage period from the [improvement plan](archive/IMPROVEMENT-PLAN.md#phase-4-use-then-decide), 2026-11-23 to 2026-12-07 and now closed: two weeks of daily use, then the retention and packaging decisions in [PLAN.md](../PLAN.md). Add one dated line per friction point: what you were trying to do, what went wrong or was missing, and whether it was fixed.

## Database size

| Date       | Size    | Events | Note                                       |
| ---------- | ------- | ------ | ------------------------------------------ |
| 2026-11-21 | 10.1 MB | 1,982  | Last write before the improvement plan     |
| 2026-11-30 | n/a     | 2,003  | After one week (reconstructed)             |
| 2026-12-07 | n/a     | 2,806  | After two weeks (reconstructed)            |
| 2026-12-09 | 10.2 MB | 3,006  | Retention decision recorded in PLAN.md     |

The 2026-11-30 and 2026-12-07 rows were filled in on 2026-12-09 from the events still in the database, counted by the
time each was recorded. A past file size cannot be recovered, so Size is left out for them.

## Friction

- 2026-11-29: Wanted to switch branches straight from a Git Graph branch label, as in VS Code's Git Graph. Added as an owner-approved exception to the usage period: branch labels switch through the existing verified switch; no commit or detached HEAD checkout.
- 2026-11-29: "Read-only" no longer described the checkout actions. Replaced it with the follow-only rule in MAINTAINING.md and README, owner-approved during the usage period, and removed the one action that broke it: carrying follow-up commits by cherry-pick. Review still lists those commits.
