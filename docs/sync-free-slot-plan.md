# Start due streams while another repository is reading

Follow-up to #190. Anything not named here is out of scope.

## Problem

`pump()` in `server/sync.ts` arms the next timer only when it launches no turn and none is running
(`if (!slots && !activeTurns.size) schedule(false)`). Otherwise the next timer comes from a turn that ends. So while
one repository's read is in flight, a stream of another repository that becomes due waits until that read ends,
up to the 30 s read timeout, even though two of the three turn slots are free. #188 introduced this with concurrent
turns; it limits what concurrency 3 buys.

When a timer is armed during a read, `schedule()` uses a flat `pollMs` while any turn runs
(`activeTurns.size ? pollMs : idleDelayMs()`), and `idleDelayMs()` counts the busy repository's own due streams,
which would make it fire every `pollMs` for work that cannot start.

## Phase 1: reproduce

- [x] 1.1 Failing test in `test/sync-scheduler.test.ts` (mocked `setTimeout`, concurrency 3, default `pollMs`):
  repository A's read is held open; repository B's only stream becomes due while it is held. Assert that B's read
  starts within the next `idleDelayMs()` interval while A is still held. Fails on `main` (B waits for A).

## Phase 2: fix

- [x] 2.1 `idleDelayMs()` skips streams of repositories with a read in flight (`inFlight`), so a busy repository's due
  streams do not set the wake time. Check: 1.1 still fails (no timer is armed yet), existing scheduler tests pass.
- [x] 2.2 `pump()` arms the next timer whenever a slot stays free after launching, not only when nothing runs; and
  `schedule()` uses `idleDelayMs()` in place of the flat `pollMs` while turns run (failed turns keep `pollMs`).
  Check: 1.1 passes; in the same test, with only A held and nothing else due, the scheduler wakes at most once per
  `MAX_IDLE_POLL_MS` (count `getStreams` reads through a store wrapper), so a held read does not cause a pump every
  `pollMs`.

## Phase 3: verify

- [x] 3.1 `npm run check:types`, `npm run lint`, `npm test`, `npm run test:ui`.
- [x] 3.2 Start the live app on an empty data folder and stop it cleanly, as for #190.

## Not doing

- A timer per repository or waking on every `nextAt` write: one timer at the earliest startable stream is enough.
- Changing `MAX_IDLE_POLL_MS`, the 30 s read timeout, or sync concurrency.
- Reworking how turns pick streams (`takeLiveTurn`).
