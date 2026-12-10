// A seeded randomized run of the sync scheduler against the invariants named in server/sync.ts: random operations,
// latencies and failures on a simulated clock, then a drain and a stop. Each seed records every invariant it breaks,
// with its operation trace, so one run shows all of them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../server/store.ts';
import { createSync } from '../server/sync.ts';
import { AZURE_STREAMS } from '../src/contract.ts';
import type { AzureStream } from '../src/contract.ts';
import { repo as baseRepo } from './fixtures/repository.ts';

const MAX_IDLE_POLL_MS = 15000;
const POLL_MS = 1000;
const MAX_LATENCY_MS = 30000;
// Longer than any drain bound, so a stream read during the drain is not due again within it.
const LONG_MS = 30 * 86400000;
const BASE = Date.parse('2026-12-10T09:00:00Z');
const OPERATIONS = 60;
const SEEDS = Array.from({ length: 40 }, (_, i) => i + 1);

/** mulberry32: a small seeded generator, so a failing seed replays exactly. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(list: T[]) => list[Math.floor(next() * list.length)] as T,
  };
}

type Violation = { invariant: string; at: number; detail: string };
type Timer = { at: number; seq: number; fn: () => void; cleared: boolean; unref: () => Timer };

async function run(seed: number, t: import('node:test').TestContext) {
  const rnd = random(seed);
  const violations: Violation[] = [];
  const trace: string[] = [];
  let time = BASE;
  const violate = (invariant: string, detail: string) => violations.push({ invariant, at: time - BASE, detail });

  // One simulated clock for the wall clock, the monotonic clock and every timer.
  let seq = 0;
  const timers: Timer[] = [];
  t.mock.method(Date, 'now', () => time);
  t.mock.method(performance, 'now', () => time - BASE);
  t.mock.method(globalThis, 'setTimeout', ((fn: () => void, delay = 0) => {
    const timer: Timer = { at: time + Math.max(0, delay), seq: seq++, fn, cleared: false, unref: () => timer };
    timers.push(timer);
    return timer;
  }) as unknown as typeof setTimeout);
  t.mock.method(globalThis, 'clearTimeout', ((timer?: Timer) => {
    if (timer) timer.cleared = true;
  }) as unknown as typeof clearTimeout);
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  };
  const unhandled = (error: unknown) => violate('no-uncaught', `unhandled rejection: ${String(error)}`);
  process.on('unhandledRejection', unhandled);
  t.after(() => process.off('unhandledRejection', unhandled));
  t.mock.method(console, 'error', () => {});

  const concurrency = seed % 2 ? 3 : 1;
  const repos = Array.from({ length: rnd.int(1, 5) }, (_, i) => ({
    ...baseRepo,
    id: `r${i}`,
    name: `R${i}`,
    azureId: `a${i}`,
    webUrl: `https://dev.azure.com/org/P/_git/R${i}`,
  }));
  const pages = new Map<string, number>();
  for (const repo of repos) for (const stream of AZURE_STREAMS) pages.set(`${repo.id}:${stream}`, rnd.int(1, 3));
  const pagesOf = (repoId: string, stream: AzureStream) => pages.get(`${repoId}:${stream}`) ?? 1;

  const raw = createStore();
  for (const repo of repos) raw.saveRepo(repo);
  // Store throws come in bursts of consecutive calls.
  let storeThrows = 0;
  const failing = () => {
    if (storeThrows <= 0) return;
    storeThrows--;
    throw new Error('database is locked');
  };
  const store = Object.assign(Object.create(raw) as typeof raw, {
    getStreams: () => (failing(), raw.getStreams()),
    listRepos: () => (failing(), raw.listRepos()),
  });

  let failures = true;
  let draining = false;
  let started = false;
  let stopped = false;
  let stopResolved = false;
  let resetPending = false;
  let resetResolvedAt = -Infinity;
  let failuresStoppedAt = Infinity;
  const generations = new Map<string, number>();
  const generationOf = (repoId: string) => generations.get(repoId) ?? 0;
  const readsInFlight = new Map<string, number>();
  let turns = 0;
  const enterTurn = () => {
    turns++;
    if (turns > concurrency) violate('concurrency', `${turns} turns in flight, concurrency ${concurrency}`);
  };
  // Per repository: when the work-conserving conditions began holding without a read starting, when its last read
  // ended and when it was added again.
  const waitingSince = new Map<string, number>();
  const freeSince = new Map<string, number>();

  const sync = createSync({
    store,
    now: () => time,
    intervalMs: LONG_MS,
    refsIntervalMs: LONG_MS,
    pollMs: POLL_MS,
    concurrency,
    provider: {
      async read(azure, stream, options) {
        // The scheduler passes the watched repository; the provider type names only its Azure fields.
        const target = azure as typeof azure & { id: string };
        if (stopResolved) violate('read-after-stop', `${target.id}:${stream}`);
        const key = `${target.id}#${generationOf(target.id)}`;
        const reading = (readsInFlight.get(key) ?? 0) + 1;
        readsInFlight.set(key, reading);
        if (reading > 1) violate('one-read-per-repository', `${reading} reads of ${key}, now ${stream}`);
        checkStart(target.id);
        enterTurn();
        try {
          await sleep(rnd.int(0, MAX_LATENCY_MS));
          if (failures && rnd.next() < 0.15) {
            throw rnd.next() < 0.5 ? Object.assign(new Error('Azure is unavailable'), { code: 'UNAVAILABLE' }) : new Error('unexpected');
          }
          const page = options?.cursor?.skip ?? 0;
          return { items: [], nextCursor: page + 1 < pagesOf(target.id, stream) ? { skip: page + 1 } : null };
        } finally {
          readsInFlight.set(key, (readsInFlight.get(key) ?? 1) - 1);
          freeSince.set(target.id, time);
          turns--;
        }
      },
    },
    background: Object.fromEntries(
      (['rewrite', 'history'] as const).map(kind => [
        kind,
        async () => {
          if (draining) return false;
          enterTurn();
          try {
            await sleep(rnd.int(0, MAX_LATENCY_MS));
            return rnd.next() < 0.3;
          } finally {
            turns--;
          }
        },
      ]),
    ),
  });

  const enabledRepos = () => raw.listRepos().filter(repo => !repo.disabled);
  const dueAtOf = (repoId: string) => {
    const due = raw.getStreams().filter(state => state.repoId === repoId && Date.parse(state.nextAt) <= time);
    return due.length ? Math.min(...due.map(state => Date.parse(state.nextAt))) : undefined;
  };
  const readingNow = (repoId: string) => (readsInFlight.get(`${repoId}#${generationOf(repoId)}`) ?? 0) > 0;
  // The time from which the conditions other than a due stream have held, or undefined while one does not.
  let globalSince: number | undefined;
  let turnsFreeSince: number | undefined;
  function evaluate() {
    const global = started && !stopped && !resetPending && !failures;
    globalSince = global ? (globalSince ?? Math.max(time, resetResolvedAt, failuresStoppedAt)) : undefined;
    turnsFreeSince = turns < concurrency ? (turnsFreeSince ?? time) : undefined;
    for (const repo of enabledRepos()) {
      const dueAt = dueAtOf(repo.id);
      if (globalSince === undefined || turnsFreeSince === undefined || dueAt === undefined || readingNow(repo.id)) {
        waitingSince.delete(repo.id);
        continue;
      }
      const since = waitingSince.get(repo.id) ?? Math.max(globalSince, turnsFreeSince, dueAt, freeSince.get(repo.id) ?? -Infinity);
      waitingSince.set(repo.id, since);
      if (time - since > MAX_IDLE_POLL_MS + POLL_MS) {
        violate('work-conserving', `${repo.id} due and free since ${since - BASE}, no read by ${time - BASE}`);
        waitingSince.delete(repo.id);
      }
    }
    for (const repo of [...waitingSince.keys()]) if (!enabledRepos().some(entry => entry.id === repo)) waitingSince.delete(repo);
  }
  function checkStart(repoId: string) {
    const since = waitingSince.get(repoId);
    if (since !== undefined && time - since > MAX_IDLE_POLL_MS + POLL_MS) {
      violate('work-conserving', `${repoId} due and free since ${since - BASE}, read only at ${time - BASE}`);
    }
    waitingSince.delete(repoId);
  }

  async function fireNext(until: number) {
    const live = timers.filter(timer => !timer.cleared && timer.at <= until).sort((a, b) => a.at - b.at || a.seq - b.seq);
    const next = live[0];
    if (!next) return false;
    timers.splice(timers.indexOf(next), 1);
    time = Math.max(time, next.at);
    evaluate();
    try {
      next.fn();
    } catch (error) {
      violate('no-uncaught', `timer callback threw: ${String(error)}`);
    }
    await settle();
    evaluate();
    return true;
  }
  async function advance(ms: number) {
    const until = time + ms;
    while (await fireNext(until));
    time = until;
    evaluate();
  }
  const attempt = (name: string, action: () => void) => {
    trace.push(`${time - BASE} ${name}`);
    try {
      action();
    } catch {
      // A synchronous throw from a scheduler call is the caller's to handle, as the routes do.
    }
  };

  const removed: typeof repos = [];
  function operate() {
    const kind = rnd.int(0, 9);
    const present = repos.filter(repo => !removed.includes(repo));
    if (kind === 0) attempt('refresh', () => sync.refresh(rnd.next() < 0.5 ? undefined : [rnd.pick(repos).id]));
    else if (kind === 1) attempt('wake', () => sync.wake());
    else if (kind === 2) attempt('checkOnForeground', () => sync.checkOnForeground());
    else if (kind === 3 && present.length) {
      const repo = rnd.pick(present);
      attempt(`forget ${repo.id}`, () => {
        raw.removeRepo(repo.id);
        removed.push(repo);
        generations.set(repo.id, generationOf(repo.id) + 1);
        sync.forget(repo.id);
      });
    } else if (kind === 4 && removed.length) {
      const repo = removed.shift() as (typeof repos)[number];
      attempt(`re-add ${repo.id}`, () => {
        raw.saveRepo(repo);
        freeSince.set(repo.id, time);
        sync.refresh([repo.id]);
      });
    } else if (kind === 5 && !resetPending) {
      const throws = failures && rnd.next() < 0.3;
      trace.push(`${time - BASE} reset${throws ? ' (clear throws)' : ''}`);
      resetPending = true;
      sync
        .reset(() => {
          if (throws) throw new Error('database is locked');
          raw.resetActivity();
        })
        .then(
          () => {
            try {
              sync.refresh();
            } catch {
              // The route that resets logs this and leaves the next turn to create the streams.
            }
          },
          () => {},
        )
        .finally(() => {
          resetPending = false;
          resetResolvedAt = time;
        });
    } else if (kind === 6) {
      // Stands in for cadence and backoff expiry, which the long intervals rule out.
      const states = raw.getStreams().filter(state => !state.pending);
      if (states.length) {
        const state = rnd.pick(states);
        trace.push(`${time - BASE} due ${state.repoId}:${state.stream}`);
        raw.saveStream({ ...state, nextAt: new Date(time + rnd.int(1000, 60000)).toISOString() });
      }
    } else if (kind === 7 && failures) {
      storeThrows = rnd.int(1, 3);
      trace.push(`${time - BASE} store throws ${storeThrows}`);
    }
  }
  // Drain: from Q, after the last operation and failure and any pending reset, every owed read finishes in the bound.
  async function drain() {
    while (resetPending && (await fireNext(Infinity)));
    draining = true;
    const q = time;
    trace.push(`${q - BASE} drain`);
    const streams = raw.getStreams();
    const enabled = new Set(enabledRepos().map(repo => repo.id));
    const required: { key: string; from: number }[] = [];
    let owed = 0;
    for (const state of streams) {
      if (!enabled.has(state.repoId)) continue;
      const full = pagesOf(state.repoId, state.stream);
      const dueAt = Date.parse(state.nextAt);
      if (dueAt <= q) {
        owed += full;
        if (state.window && (state.refreshGeneration || 0) > (state.windowGeneration || 0)) owed += full;
        required.push({ key: `${state.repoId}:${state.stream}`, from: q });
      } else if (state.error) {
        owed += full;
        required.push({ key: `${state.repoId}:${state.stream}`, from: dueAt });
      }
    }
    for (const id of enabled) {
      if (streams.some(state => state.repoId === id)) continue;
      for (const stream of AZURE_STREAMS) {
        owed += pagesOf(id, stream);
        required.push({ key: `${id}:${stream}`, from: q });
      }
    }
    const bound = MAX_IDLE_POLL_MS + (turns + owed) * (MAX_LATENCY_MS + POLL_MS);
    const finished = new Map<string, number>();
    const done = () => {
      for (const { key } of required) {
        if (finished.has(key)) continue;
        const state = raw.getStreams().find(entry => `${entry.repoId}:${entry.stream}` === key);
        if (state && !state.error && Date.parse(state.nextAt) > time && Date.parse(state.lastAttempt ?? '') >= q) finished.set(key, time);
      }
    };
    const end = Math.max(q, ...required.map(entry => entry.from)) + bound;
    while (await fireNext(end)) done();
    time = end;
    done();
    for (const { key, from } of required) {
      const at = finished.get(key);
      if (at === undefined || at > from + bound)
        violate('drain', `${key} owed from ${from - BASE}, bound ${bound}, finished ${at === undefined ? 'never' : at - BASE}`);
    }
  }
  async function stopNow() {
    trace.push(`${time - BASE} stop`);
    stopped = true;
    evaluate();
    const stopping = Promise.resolve(sync.stop()).then(() => {
      stopResolved = true;
    });
    while (!stopResolved && (await fireNext(Infinity)));
    await stopping;
  }

  sync.start();
  started = true;
  sync.refresh();
  const failuresEnd = rnd.int(OPERATIONS * 0.3, OPERATIONS * 0.7);
  for (let op = 0; op < OPERATIONS; op++) {
    if (op === failuresEnd) {
      failures = false;
      storeThrows = 0;
      failuresStoppedAt = time;
      trace.push(`${time - BASE} failures stop`);
    }
    operate();
    await settle();
    evaluate();
    await advance(rnd.int(0, 20000));
  }

  if (rnd.next() < 0.25) {
    // stop() as the last operation, possibly while a reset is pending.
    await stopNow();
  } else {
    await drain();
    await stopNow();
  }
  // No read starts after stop() resolves.
  stopResolved = true;
  await advance(10 * 60000);
  raw.close();
  return { violations, trace };
}

test('the sync scheduler keeps its invariants across seeded random operations, failures and a drain', async t => {
  const report: string[] = [];
  for (const seed of SEEDS) {
    await t.test(`seed ${seed}`, async st => {
      const { violations, trace } = await run(seed, st);
      if (violations.length) {
        const names = [...new Set(violations.map(entry => entry.invariant))].join(', ');
        report.push(`seed ${seed}: ${names}`);
        st.diagnostic(`seed ${seed} violations:\n${violations.map(v => `  ${v.invariant} at ${v.at}: ${v.detail}`).join('\n')}`);
        st.diagnostic(`trace:\n  ${trace.join('\n  ')}`);
      }
      assert.deepEqual(
        violations.map(entry => entry.invariant),
        [],
      );
    });
  }
  if (report.length) t.diagnostic(`violated invariants by seed:\n${report.join('\n')}`);
});
