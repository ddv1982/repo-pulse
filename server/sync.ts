import { FIRST_SYNC_MS, iso } from './time.ts';
import { createNormalizer, type Normalizer } from './normalize.ts';
import { createActiveLookups } from './sync-lookups.ts';
import { addUnreadable, warningOf } from './read-warnings.ts';
import { isRecord, recordId, recordsOf, unreadableField } from './azure-records.ts';
import { AZURE_STREAMS } from '../src/contract.ts';
import { isCorruptRow, refreshEnabled } from './store-records.ts';
import type { AzureProvider, AzurePage } from './azure-client.ts';
import type {
  AzureRef,
  UnreadableRecords,
  UnreadableIds,
  StreamWarning,
  StreamWindow,
  StreamState,
  SyncEngineStatus,
  RefreshStatus,
  AzureStream as StreamName,
  PageCursor,
  AzureStreamRecord,
} from '../src/contract.ts';
import type { WatchedRepo, SyncBatch } from './normalize.ts';
import type { AppSettingKey, Entity, EntityData, EntityType, Settings } from './store-records.ts';
import { isAppError, logUnexpected, notFound } from './errors.ts';

type UnreadableLookups = StreamState['unreadableLookups'];
/** A stream while a read is in flight: the window and the refresh generation it answers are fixed. */
type StartedStream = StreamState & { window: StreamWindow; windowGeneration: number; lastAttempt: string; pending: true };
type SyncStore = {
  listRepos: () => WatchedRepo[];
  getSetting: <K extends AppSettingKey, F>(key: K, fallback: F) => Settings[K] | F;
  getBaseline: (repoId: string) => string | undefined;
  setBaseline: (repoId: string, at: string) => void;
  getStreams: () => StreamState[];
  saveStream: (state: StreamState) => void;
  getEntity: <T extends EntityType>(repoId: string, type: T, id: string) => EntityData[T] | undefined;
  listEntities: <T extends EntityType>(repoId: string, type: T) => { id: string; data: EntityData[T] }[];
  commitPage: (page: SyncBatch & { repoId: string; stream: StreamName; state: StreamState }) => void;
};
/** Sync needs `read`; the active-build and PR follow-ups run only when the provider offers them. */
export type SyncProvider = { read: import('./azure-client.ts').StreamRead } & Partial<Pick<AzureProvider, 'buildsById' | 'pullRequest'>>;
type BackgroundKind = 'rewrite' | 'history';

const SNAPSHOT_TTL_MS = 2 * 60000;
const HISTORY_WINDOW_TTL_MS = 10 * 60000;
const BUSY_POLL_MS = 100;
const MAX_IDLE_POLL_MS = 15000;
const FOREGROUND_CHECK_COOLDOWN_MS = 60000;
const RECENT_READ_MS = 30000;
const LIVE_TURNS = 6;
const CLOSED_PR_ACTIVE_MS = 15 * 60000;
const CLOSED_PR_QUIET_MS = 30 * 60000;
const IDLE_ACTIVE_BUILDS_MS = 30 * 60000;
const QUIET_REFS_MS = 30 * 60000;
const LONG_QUIET_REFS_MS = 60 * 60000;

/** Both lists of the readable IDs of records left out, and both counts of those without one. */
function addIds(sum: UnreadableIds | undefined, more: UnreadableIds | undefined): UnreadableIds | undefined {
  if (!sum || !more) return sum || more;
  return { ids: [...sum.ids, ...more.ids], anonymous: sum.anonymous + more.anonymous };
}
/** The readable IDs of the records a page left out, and how many had none, or undefined when it left none out. */
const idsOf = (page: AzurePage): UnreadableIds | undefined =>
  page.unreadable?.count
    ? {
        ids: (page.unreadableIds || []).map(entry => entry.id),
        anonymous: page.unreadable.count - (page.unreadableIds?.length ?? 0),
      }
    : undefined;
/** The count and fields of records that fail their stream's check, or undefined when there are none. */
function unreadableOf(stream: StreamName, records: readonly unknown[]): UnreadableRecords | undefined {
  if (!records.length) return undefined;
  return { count: records.length, fields: [...new Set(records.map(record => unreadableField(stream, record) ?? 'record'))] };
}
/**
 * The refs a refs snapshot has read up to and including `page`; nothing for another stream. A provider that restarted the snapshot at page one (see
 * azure-client.ts refs) invalidates the pages saved so far. Refs saved by a version that did not check them, or
 * checked them less strictly, are checked again, and those that fail are counted.
 */
function snapshotRefs(
  state: StreamState,
  page: AzurePage,
): { refs?: AzureRef[]; unreadable?: UnreadableRecords | undefined; unreadableIds?: UnreadableIds | undefined } {
  if (state.stream !== 'refs') return {};
  const saved: readonly unknown[] = page.restarted ? [] : state.pendingItems || [];
  const failed = saved.filter(item => unreadableField('refs', item) !== null);
  const names = failed.flatMap(item => recordId('refs', item) ?? []);
  return {
    refs: [...recordsOf('refs', saved), ...recordsOf('refs', page.items)],
    unreadable: unreadableOf('refs', failed),
    unreadableIds: failed.length ? { ids: names, anonymous: failed.length - names.length } : undefined,
  };
}
/** The IDs of the active PRs or builds a page lists. */
const listedIds = (stream: 'prs' | 'activeBuilds', items: readonly AzureStreamRecord[]) =>
  stream === 'prs'
    ? recordsOf('prs', items).map(item => String(item.pullRequestId))
    : recordsOf('activeBuilds', items).map(item => String(item.id));

/** The streams that traverse a current listing instead of reading a fixed time range. */
function isSnapshot(stream: StreamName) {
  return stream === 'refs' || stream === 'prs' || stream === 'activeBuilds';
}

/** Reuse the fields that belong to a read only while continuing that read. */
function startPage(state: StreamState, at: number, overlapMs: number, continuing: boolean): StartedStream {
  const start = { lastAttempt: iso(at), pending: true } as const;
  if (state.window && state.cursor) {
    const snapshot = isSnapshot(state.stream);
    // Time-windowed reads can keep paging as long as they make progress within the limit.
    const cursorAgeFrom = snapshot || state.error ? state.window.until : (state.lastAttempt ?? state.window.until);
    const maxAge = snapshot ? SNAPSHOT_TTL_MS : HISTORY_WINDOW_TTL_MS;
    if (continuing || at - Date.parse(cursorAgeFrom) < maxAge) {
      return { ...state, ...start, window: state.window, windowGeneration: state.windowGeneration ?? 0 };
    }
  }

  // Start over at the same lower bound, including for an interrupted first import.
  const since = state.window?.since ?? iso(state.lastSuccess ? Date.parse(state.lastSuccess) - overlapMs : at - FIRST_SYNC_MS);
  return {
    ...state,
    ...start,
    window: { since, until: start.lastAttempt },
    windowGeneration: state.refreshGeneration ?? 0,
    cursor: undefined,
    pendingItems: undefined,
    activeIds: undefined,
    unreadable: undefined,
    unreadableIds: undefined,
  };
}

/**
 * Stores the cursor for the next page of the same window. `latest` is the stored state,
 * whose refresh request may be newer than the one this page started with. What this read has
 * left out so far goes into `unreadable`; the warning of the last completed read stays as it is.
 */
function nextPage(
  state: StartedStream,
  latest: StreamState,
  {
    at,
    cursor,
    pendingItems,
    activeIds,
    unreadable,
    unreadableIds,
  }: {
    at: number;
    cursor: PageCursor | null;
    pendingItems?: AzureRef[] | undefined;
    activeIds?: string[] | undefined;
    unreadable: UnreadableRecords | undefined;
    unreadableIds: UnreadableIds | undefined;
  },
): StreamState {
  return {
    ...state,
    refreshGeneration: latest.refreshGeneration,
    manual: latest.manual,
    cursor,
    pendingItems,
    activeIds,
    unreadable,
    unreadableIds,
    nextAt: iso(at),
    error: null,
  };
}

/**
 * Ends a read. The window, cursor and per-read fields are dropped. A refresh requested
 * after the window opened schedules another read now and keeps its manual flag. This is the only
 * place the warning changes: it becomes what this read left out, or is cleared when it left none out.
 */
function completePage(
  state: StartedStream,
  latest: StreamState,
  {
    at,
    delayMs,
    catchUp,
    quietCycles,
    warning,
    unreadableLookups,
    initialized,
  }: {
    at: number;
    delayMs: number;
    catchUp: boolean;
    quietCycles: number;
    warning: StreamWarning | undefined;
    unreadableLookups: UnreadableLookups;
    initialized: boolean;
  },
): StreamState {
  const refreshDue = (latest.refreshGeneration || 0) > state.windowGeneration;
  return {
    repoId: state.repoId,
    stream: state.stream,
    initialized,
    lastSuccess: state.window.until,
    lastAttempt: iso(at),
    nextAt: iso(at + (refreshDue || catchUp ? 0 : delayMs)),
    quietCycles,
    error: null,
    pending: false,
    failures: 0,
    refreshGeneration: latest.refreshGeneration,
    ...(refreshDue ? { manual: latest.manual } : {}),
    ...(warning ? { warning } : {}),
    ...(unreadableLookups?.length ? { unreadableLookups } : {}),
  };
}

/**
 * Records a failed read and backs off. A manual request ends with its failure; retrying
 * is left to the user while automatic checks are off. A refresh requested after the window
 * opened stays due as a manual request, and the retry restarts at page one of a window that keeps the
 * old lower bound and ends at this failure, after the request. The warning of the last completed read stays.
 */
function failPage(state: StartedStream, latest: StreamState, at: number, error: unknown, intervalMs: number): StreamState {
  const failures = (state.failures || 0) + 1;
  const delay = Math.min(30 * 60000, intervalMs * 2 ** Math.min(failures - 1, 4));
  // Caught values are untyped; provider errors carry a user-facing message only when they have a code.
  const { code, message } = error as { code?: string; message: string };
  const failed = {
    ...state,
    manual: false,
    failures,
    error: { code: code || 'SYNC_FAILED', message: code ? message : 'Could not refresh this Azure activity stream.' },
    nextAt: iso(at + delay),
  };
  if ((latest.refreshGeneration || 0) <= state.windowGeneration) return failed;
  const restarted = {
    window: { since: state.window.since, until: iso(at) },
    windowGeneration: latest.refreshGeneration || 0,
    cursor: undefined,
    pendingItems: undefined,
    activeIds: undefined,
    unreadable: undefined,
    unreadableIds: undefined,
  };
  // Marked manual so the request still runs if automatic checks were turned off after it was made.
  return { ...failed, ...restarted, refreshGeneration: latest.refreshGeneration, manual: true };
}

/**
 * Asks for a read now. The generation lets a read already in flight tell that it started too early.
 */
function requestRefresh(state: StreamState, at: number, manual: boolean): StreamState {
  return { ...state, nextAt: iso(at), refreshGeneration: (state.refreshGeneration || 0) + 1, manual };
}

/**
 * Every tick does one bounded page, so busy streams cannot monopolize catch-up.
 *
 * Scheduler invariants, checked over seeded random runs by test/sync-invariants.test.ts: at most one read in flight per
 * repository within a watch; turns in flight never exceed `concurrency`; no exception or rejection escapes a timer;
 * work-conserving (a due stream of an idle repository starts within MAX_IDLE_POLL_MS plus pollMs while a turn is free);
 * owed reads drain within a bound once operations stop; no read starts after stop() resolves.
 */
export function createSync({
  store,
  provider,
  now = Date.now,
  intervalMs = 180000,
  isForeground = () => true,
  refsIntervalMs = 600000,
  pollMs = 1000,
  overlapMs = 120000,
  concurrency = 3,
  background = {},
  normalizer = createNormalizer({ store, now }),
}: {
  store: SyncStore;
  provider: SyncProvider;
  /** The normalizer the app composes once and shares with history import. A sync built alone makes its own. */
  normalizer?: Normalizer;
  now?: () => number;
  intervalMs?: number;
  isForeground?: () => boolean;
  refsIntervalMs?: number;
  pollMs?: number | undefined;
  overlapMs?: number;
  concurrency?: number;
  background?: Partial<Record<BackgroundKind, () => unknown>>;
}) {
  const { normalize, reconcileRefs } = normalizer;
  const maxConcurrent = Math.max(1, Math.floor(concurrency));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const activeTurns = new Set<Promise<boolean | undefined>>();
  const inFlight = new Map<string, { repoId: string; stream: StreamName }>();
  // `stopped` is whether stop() asked the scheduler to end; `resetting` only pauses it, so a stop during a reset still wins.
  let stopped = false;
  let resetting = false;
  const halted = () => stopped || resetting;
  const refreshedAt: Map<string, number> = new Map();
  const signInRetriedAt = new Map<string, number>();
  let foregroundCheckedAt = -Infinity;
  /**
   * User refreshes not yet answered, by `repoId:stream`, with the refresh generation each asked for.
   * Kept here because the persisted manual flag only marks them while automatic checks are off.
   */
  const requested: Map<string, { repoId: string; stream: StreamName; generation: number }> = new Map();
  let lastKey: string | undefined;
  let liveTurns = 0;
  // A healthy snapshot can outlast the expiry while it stays due and shares turns with other streams.
  const continuingSnapshots = new Map<string, string>();
  let nextBackground: BackgroundKind = 'rewrite';
  const lastTurn: Partial<Record<BackgroundKind | 'live', string>> = {};
  const counters = { pages: 0, errors: 0 };
  const backgroundProblems: SyncEngineStatus['backgroundProblems'] = {};
  const lookups = createActiveLookups({ store, provider });
  /**
   * How many times each repository stopped being watched. A read keeps the count it started under and commits only
   * while it is unchanged, so a read of a removed repository cannot write into the watch that re-adds it.
   * Kept in memory: no read and no cooldown outlives the process.
   */
  const watches: Map<string, number> = new Map();
  const watchOf = (repoId: string) => watches.get(repoId) ?? 0;

  function ensureStreams() {
    const current = store.getStreams();
    const repos = store.listRepos();
    // A repository removed and added again starts its lookup order afresh.
    const watched = new Set(repos.map(repo => repo.id));
    lookups.prune(watched);
    for (const repo of repos) {
      if (store.getBaseline(repo.id) === undefined) store.setBaseline(repo.id, iso(now()));
      for (const stream of AZURE_STREAMS) {
        if (!current.some(state => state.repoId === repo.id && state.stream === stream)) {
          store.saveStream({ repoId: repo.id, stream, initialized: false, nextAt: iso(now()), error: null });
        }
      }
    }
  }
  /**
   * Rewrite checks and history import alternate, so neither queue can take every background turn.
   * History import is explicit, so it also runs while automatic checks are off; rewrite checks wait for them.
   */
  let backgroundRunning = false;
  async function runBackground(automatic: boolean) {
    // Concurrent turns share one background worker; a second turn must not start the same job again.
    if (backgroundRunning) return false;
    backgroundRunning = true;
    try {
      return await runBackgroundOnce(automatic);
    } finally {
      backgroundRunning = false;
    }
  }
  async function runBackgroundOnce(automatic: boolean) {
    const other: BackgroundKind = nextBackground === 'rewrite' ? 'history' : 'rewrite';
    for (const kind of [nextBackground, other]) {
      if (kind === 'rewrite' && !automatic) continue;
      let ran = false;
      try {
        ran = Boolean(await background[kind]?.());
        delete backgroundProblems[kind];
        if (!ran) continue;
      } catch (error) {
        counters.errors++;
        if (!isAppError(error) && !(isRecord(error) && error.code)) logUnexpected(`Background ${kind} failed`, error);
        backgroundProblems[kind] = isCorruptRow(error)
          ? error.message
          : kind === 'history'
            ? 'Could not run history import.'
            : 'Could not check branch rewrites and fork origins.';
      }
      nextBackground = kind === 'rewrite' ? 'history' : 'rewrite';
      liveTurns = 0;
      if (ran) lastTurn[kind] = iso(now());
      // A failed worker gives live reads a turn and the other worker first choice next time.
      return ran;
    }
    return false;
  }
  function watching(repo: WatchedRepo, watch: number) {
    return !halted() && watchOf(repo.id) === watch && store.listRepos().some(entry => entry.id === repo.id && !entry.disabled);
  }
  // Least recently attempted first, limited to enabled repositories and, with automatic refresh off, manual requests.
  function dueStreams(automatic: boolean) {
    const repos = new Map(
      store
        .listRepos()
        .filter(repo => !repo.disabled)
        .map(repo => [repo.id, repo]),
    );
    // Streams of one repository write the same entities, so they read one at a time; other repositories run alongside.
    const busyRepos = new Set([...inFlight.values()].map(entry => entry.repoId));
    const ready = store
      .getStreams()
      .filter(state => repos.has(state.repoId) && (automatic || state.manual) && Date.parse(String(state.nextAt || 0)) <= now());
    if (!(now() - Date.parse(lastTurn.live ?? '') < SNAPSHOT_TTL_MS)) continuingSnapshots.clear();
    // A snapshot waiting only because its repository is busy still continues.
    if (continuingSnapshots.size) {
      const dueKeys = new Set(ready.map(state => `${state.repoId}:${state.stream}`));
      for (const key of continuingSnapshots.keys()) if (!dueKeys.has(key)) continuingSnapshots.delete(key);
    }
    const due = ready.filter(state => !busyRepos.has(state.repoId));
    due.sort((a, b) => (Date.parse(String(a.lastAttempt || 0)) || 0) - (Date.parse(String(b.lastAttempt || 0)) || 0));
    return { due, repos };
  }
  function takeLiveTurn(first: StreamState, second: StreamState | undefined, repos: Map<string, WatchedRepo>) {
    liveTurns = Math.min(liveTurns + 1, LIVE_TURNS);
    lastTurn.live = iso(now());
    // Rotating equal-priority entries avoids repeatedly selecting a multi-page first stream.
    const state = second && `${first.repoId}:${first.stream}` === lastKey ? second : first;
    // `due` only holds streams of enabled repositories in `repos`.
    const repo = repos.get(state.repoId) as WatchedRepo;
    lastKey = `${state.repoId}:${state.stream}`;
    return { state, repo };
  }
  /**
   * Reads one page plus, on the last page of a snapshot stream, the entities it no longer lists.
   * Returns null when the repository stopped being watched during a read.
   */
  async function readPage(repo: WatchedRepo, state: StartedStream, watch: number) {
    const page = await provider.read(repo, state.stream, { ...state.window, cursor: state.cursor || null });
    if (!page || !Array.isArray(page.items)) throw new Error('Azure returned an invalid page.');
    // Removal while the provider was in flight must not resurrect a local watch or write into the one that re-adds it.
    if (!watching(repo, watch)) return null;
    const complete = !page.nextCursor;
    // A record Azure lists but this code cannot read is still active, so it is neither missing nor looked up again.
    const activeIds: string[] | undefined =
      state.stream === 'prs' || state.stream === 'activeBuilds'
        ? [...(state.activeIds || []), ...listedIds(state.stream, page.items), ...(page.unreadableIds || []).map(entry => entry.id)]
        : undefined;
    let items: AzureStreamRecord[] = page.items;
    // A provider that restarted the snapshot at page one invalidates what the pages read so far left out.
    let unreadable = addUnreadable(page.restarted ? undefined : state.unreadable, page.unreadable);
    let gone: Entity[] = [];
    let unreadableLookups: UnreadableLookups;
    const snapshot = snapshotRefs(state, page);
    unreadable = addUnreadable(unreadable, snapshot.unreadable);
    const unreadableIds = addIds(addIds(page.restarted ? undefined : state.unreadableIds, idsOf(page)), snapshot.unreadableIds);
    if (complete && state.stream === 'activeBuilds') {
      const builds = await lookups.builds(repo, activeIds || [], state.unreadableLookups, unreadableIds?.anonymous ?? 0);
      items = [...items, ...builds.items];
      unreadable = addUnreadable(unreadable, builds.unreadable);
      gone = builds.gone;
      unreadableLookups = builds.unreadableLookups;
    }
    if (complete && state.stream === 'prs' && provider.pullRequest) {
      const prs = await lookups.prs(repo, activeIds || [], state.unreadableLookups, unreadableIds?.anonymous ?? 0, () =>
        watching(repo, watch),
      );
      if (!prs) return null;
      items = [...items, ...prs.items];
      gone = prs.gone;
      unreadable = addUnreadable(unreadable, prs.unreadable);
      unreadableLookups = prs.unreadableLookups;
    }
    return { page, complete, activeIds, items, gone, unreadable, unreadableIds, unreadableLookups, pendingItems: snapshot.refs };
  }
  function commitRead(repo: WatchedRepo, state: StreamState, working: StartedStream, read: Awaited<ReturnType<typeof readPage>> & {}) {
    const { page, complete, activeIds, pendingItems } = read;
    // A refs snapshot that left out unreadable records is incomplete (see reconcileRefs).
    const incomplete = state.stream === 'refs' && Boolean(read.unreadable?.count);
    const output: SyncBatch =
      state.stream !== 'refs'
        ? normalize(repo, state.stream, read.items, working)
        : complete
          ? reconcileRefs(repo, pendingItems || [], working, { incomplete, unreadableIds: read.unreadableIds })
          : { events: [], entities: [] };
    output.entities = [...output.entities, ...read.gone];
    // A refresh requested after this window opened must survive the commit of a page read before it.
    const latest = store.getStreams().find(entry => entry.repoId === repo.id && entry.stream === state.stream) || state;
    const quietCycles = output.events.some(event => !event.imported) ? 0 : (state.quietCycles || 0) + 1;
    const foreground = isForeground();
    const cadence = foreground
      ? quietCycles >= 4
        ? Math.max(intervalMs, 600000)
        : quietCycles >= 2
          ? Math.max(intervalMs, 300000)
          : intervalMs
      : quietCycles >= 6
        ? Math.max(intervalMs, 1200000)
        : quietCycles >= 4
          ? Math.max(intervalMs, 600000)
          : Math.max(intervalMs, 300000);
    const nextInitialized = working.initialized || !incomplete;
    const hasActiveBuild = () => {
      const statuses = new Map(store.listEntities(repo.id, 'build').map(entry => [entry.id, entry.data.status]));
      for (const entity of output.entities) {
        if (entity.type === 'build') statuses.set(entity.id, entity.data.status);
      }
      return [...statuses.values()].some(status => status !== 'completed');
    };
    const delayForStream = () => {
      if (state.stream === 'refs') {
        if (foreground && quietCycles < 4) return refsIntervalMs;
        return quietCycles >= 8 || (!foreground && quietCycles >= 4)
          ? Math.max(refsIntervalMs, LONG_QUIET_REFS_MS)
          : Math.max(refsIntervalMs, QUIET_REFS_MS);
      }
      if (state.stream === 'closedPrs' && nextInitialized && (working.initialized || intervalMs >= 60000)) {
        return foreground && quietCycles < 2 ? Math.max(cadence, CLOSED_PR_ACTIVE_MS) : Math.max(cadence, CLOSED_PR_QUIET_MS);
      }
      if (state.stream === 'activeBuilds' && nextInitialized && (working.initialized || intervalMs >= 60000)) {
        return hasActiveBuild() || Boolean(read.unreadableLookups?.length) ? cadence : Math.max(cadence, IDLE_ACTIVE_BUILDS_MS);
      }
      return cadence;
    };
    const at = now();
    const interval = state.stream === 'refs' ? refsIntervalMs : intervalMs;
    const next = complete
      ? completePage(working, latest, {
          at,
          delayMs: delayForStream(),
          catchUp: at - Date.parse(working.window.until) > interval && refreshEnabled(store),
          quietCycles,
          warning: warningOf(state.stream, read.unreadable),
          unreadableLookups: read.unreadableLookups,
          // An incomplete refs snapshot is no baseline: until a snapshot reads every ref, the stream stays uninitialized
          // (and reconcileRefs writes no tag baseline and saves no new ref), so the first complete snapshot records the
          // refs, including one that was unreadable, without a "first seen" event. The warning the incomplete snapshot
          // leaves shows this.
          initialized: nextInitialized,
        })
      : nextPage(working, latest, {
          at,
          cursor: page.nextCursor,
          pendingItems,
          activeIds,
          unreadable: read.unreadable,
          unreadableIds: read.unreadableIds,
        });
    store.commitPage({ repoId: repo.id, stream: state.stream, state: next, ...output });
    // If builds just saw a running/queued build, wake activeBuilds from its long idle sweep.
    if (state.stream === 'builds' && output.entities.some(entity => entity.type === 'build' && entity.data.status !== 'completed')) {
      const activeStream = store.getStreams().find(entry => entry.repoId === repo.id && entry.stream === 'activeBuilds');
      const wakeAt = at + intervalMs;
      if (activeStream && !activeStream.error && !activeStream.pending && Date.parse(activeStream.nextAt) > wakeAt) {
        store.saveStream({ ...activeStream, nextAt: iso(wakeAt) });
      }
    }
    counters.pages++;
    const key = `${repo.id}:${state.stream}`;
    if (!complete && isSnapshot(state.stream)) continuingSnapshots.set(key, working.window.until);
    if (complete && (requested.get(key)?.generation ?? 0) <= working.windowGeneration) requested.delete(key);
    return next;
  }
  async function runPage() {
    if (halted()) return;
    ensureStreams();
    const automatic = refreshEnabled(store);
    let { due, repos } = dueStreams(automatic);
    // Pending background work asks for a quick next turn; idleDelayMs() only sees live streams.
    if (!due.length) return runBackground(automatic);
    if (liveTurns >= LIVE_TURNS) {
      if (await runBackground(automatic)) return true;
      if (halted()) return;
      // A background turn can yield while the watch or its streams change.
      ({ due, repos } = dueStreams(refreshEnabled(store)));
    }
    const [first, second] = due;
    if (!first) return;
    const { state, repo } = takeLiveTurn(first, second, repos);
    const key = `${repo.id}:${state.stream}`;
    const continuing = Boolean(state.window && continuingSnapshots.get(key) === state.window.until);
    // Only a successful partial read puts the snapshot back in the queue.
    continuingSnapshots.delete(key);
    const working = startPage(state, now(), overlapMs, continuing);
    const reservation = { repoId: state.repoId, stream: state.stream };
    inFlight.set(key, reservation);
    const watch = watchOf(repo.id);
    try {
      const read = await readPage(repo, working, watch);
      // No await separates this check from the synchronous commit, so the watch cannot change in between.
      if (!read || !watching(repo, watch)) return;
      const next = commitRead(repo, state, working, read);
      return due.length > 1 || Date.parse(next.nextAt) <= now();
    } catch (error) {
      if (halted() || (isRecord(error) && error.code === 'CLOSED')) return;
      if (watchOf(repo.id) !== watch || !store.listRepos().some(entry => entry.id === repo.id)) return;
      // A refresh requested while this read was in flight is not answered by its failure.
      const latest = store.getStreams().find(entry => entry.repoId === repo.id && entry.stream === state.stream) || state;
      // Provider errors with a code are expected answers from Azure; anything else is a fault worth a trace.
      if (!isRecord(error) || !error.code) logUnexpected(`Sync failed: ${state.stream}`, error);
      store.saveStream(failPage(working, latest, now(), error, intervalMs));
      if ((requested.get(key)?.generation ?? 0) <= working.windowGeneration) requested.delete(key);
      counters.errors++;
    } finally {
      // forget() may have handed this key to a newer read of a re-added repository; that reservation stays.
      if (inFlight.get(key) === reservation) inFlight.delete(key);
    }
  }
  function idleDelayMs() {
    if (pollMs < 1000 || pollMs >= MAX_IDLE_POLL_MS) return pollMs;
    const automatic = refreshEnabled(store);
    const enabled = new Set(
      store
        .listRepos()
        .filter(repo => !repo.disabled)
        .map(repo => repo.id),
    );
    // A repository with a read in flight starts nothing until that read ends, and its end schedules the next turn.
    const busy = new Set([...inFlight.values()].map(entry => entry.repoId));
    let earliest = Infinity;
    const current = now();
    for (const state of store.getStreams()) {
      if (!enabled.has(state.repoId) || busy.has(state.repoId) || (!automatic && !state.manual)) continue;
      const dueAt = Date.parse(String(state.nextAt || 0));
      if (Number.isFinite(dueAt) && dueAt < earliest) earliest = dueAt;
    }
    if (!Number.isFinite(earliest)) return MAX_IDLE_POLL_MS;
    return Math.min(MAX_IDLE_POLL_MS, Math.max(pollMs, earliest - current));
  }
  // Due streams normally start within seconds; one full budget minute late means the shared CLI queue is behind.
  function lag() {
    const automatic = refreshEnabled(store);
    const enabled = new Set(
      store
        .listRepos()
        .filter(repo => !repo.disabled)
        .map(repo => repo.id),
    );
    const delays = store
      .getStreams()
      .filter(state => enabled.has(state.repoId) && (automatic || state.manual))
      .map(state => now() - Date.parse(String(state.nextAt || 0)))
      .filter(delay => delay > 60000);
    return { overdueStreams: delays.length, maxDelayMs: delays.length ? Math.max(...delays) : 0 };
  }
  /** One turn now, or the one already running; tests drive the scheduler through this. */
  function tick() {
    return activeTurns.values().next().value ?? launchTurn();
  }
  function launchTurn() {
    const turn = runPage().finally(() => activeTurns.delete(turn));
    activeTurns.add(turn);
    return turn;
  }
  function pump() {
    if (halted()) return;
    if (activeTurns.size >= maxConcurrent) return;
    let slots: number;
    try {
      ensureStreams();
      const { due } = dueStreams(refreshEnabled(store));
      // Only one stream per repository reads at a time, so a turn per due repository, not per due stream.
      const ready = new Set(due.map(state => state.repoId)).size;
      slots = ready ? Math.min(maxConcurrent - activeTurns.size, ready) : activeTurns.size === 0 ? 1 : 0;
    } catch (error) {
      // This runs in a timer callback, where a throw would end the process; a store error is a failed turn.
      counters.errors++;
      logUnexpected('Sync turn failed', error);
      schedule(false, true);
      return;
    }
    for (let i = 0; i < slots; i++) {
      launchTurn()
        .then(more => schedule(Boolean(more)))
        .catch((error: unknown) => {
          counters.errors++;
          logUnexpected('Sync turn failed', error);
          schedule(false, true);
        });
    }
    // A free slot waits for the next stream of a repository that is not reading; a running turn's end may come later.
    if (activeTurns.size < maxConcurrent) schedule(false);
  }
  // idleDelayMs() reads the store. Its callers include timer callbacks and reset(), where a throw would end the
  // process or leave no timer armed, so a store error counts as a failure and the next check waits pollMs.
  function guardedIdleDelayMs() {
    try {
      return idleDelayMs();
    } catch (error) {
      counters.errors++;
      logUnexpected('Sync turn failed', error);
      return pollMs;
    }
  }
  // When the armed timer fires, on performance.now()'s clock; Infinity once it fired or was cleared.
  let timerDueAt = Infinity;
  function schedule(fast = false, failed = false) {
    if (halted()) return;
    // A failed turn must not reject unobserved (that would end the process) or stop polling. After a failure the
    // store may still be unreadable, so the retry waits pollMs instead of reading it for idleDelayMs().
    const delay = fast ? Math.min(BUSY_POLL_MS, pollMs) : failed ? pollMs : guardedIdleDelayMs();
    // A monotonic clock: after a laptop sleep the wall clock has jumped but timers have not, and a wall-clock due
    // time would make a wake ask for later than the idle timer already armed.
    const dueAt = performance.now() + delay;
    // Concurrent turns each schedule as they end; a later answer never postpones a turn another one asked for sooner.
    // The turn that a reset waited for can finish after the reset has already scheduled the next one.
    if (timer && timerDueAt <= dueAt) return;
    clearTimeout(timer);
    timerDueAt = dueAt;
    timer = setTimeout(() => {
      timerDueAt = Infinity;
      pump();
    }, delay);
    timer.unref?.();
  }
  function wake() {
    if (halted() || !timer) return;
    schedule(true);
  }
  return {
    start() {
      if (timer) return;
      stopped = false;
      ensureStreams();
      schedule(false);
    },
    stop() {
      stopped = true;
      continuingSnapshots.clear();
      clearTimeout(timer);
      timer = undefined;
      timerDueAt = Infinity;
      return activeTurns.size ? Promise.allSettled(activeTurns).then(() => undefined) : undefined;
    },
    tick,
    wake,
    checkOnForeground() {
      const at = now();
      if (halted() || inFlight.size || !refreshEnabled(store) || at - foregroundCheckedAt < FOREGROUND_CHECK_COOLDOWN_MS) return;
      const { due, repos } = dueStreams(true);
      // Streams already due, as after a laptop sleep, start now rather than when the idle timer fires.
      if (due.length) return wake();
      const streams = store.getStreams().filter(state => repos.has(state.repoId));
      if (streams.some(state => at - Date.parse(state.lastAttempt ?? '') < RECENT_READ_MS)) return;
      // Advance one healthy push stream. A due read or existing backoff keeps its normal place in the queue.
      const candidate = streams
        .filter(state => state.stream === 'pushes' && !state.error && !state.pending)
        .sort((a, b) => Date.parse(a.nextAt) - Date.parse(b.nextAt))[0];
      if (!candidate) return;
      store.saveStream({ ...candidate, nextAt: iso(at) });
      foregroundCheckedAt = at;
      wake();
    },
    /**
     * Runs `clear` with no turn in flight, then forgets the refreshes and rotation the cleared data asked for.
     */
    async reset(clear: () => void) {
      const scheduled = Boolean(timer);
      resetting = true;
      clearTimeout(timer);
      timer = undefined;
      timerDueAt = Infinity;
      // A page in flight sees `resetting` and drops its result instead of writing it after `clear`.
      if (activeTurns.size) await Promise.allSettled(activeTurns);
      try {
        clear();
        delete backgroundProblems.rewrite;
        delete backgroundProblems.history;
      } finally {
        requested.clear();
        continuingSnapshots.clear();
        refreshedAt.clear();
        signInRetriedAt.clear();
        lookups.clear();
        lastKey = undefined;
        liveTurns = 0;
        resetting = false;
        if (scheduled) schedule();
      }
    },
    /**
     * Ends the watch of a removed repository: a read still in flight for it is dropped when it completes, and none of
     * its in-memory state (cooldown, PR and build lookup order, stream rotation, unanswered refreshes) carries over to a
     * later re-add, even one made before the next turn would see the repository gone.
     */
    forget(repoId: string) {
      watches.set(repoId, watchOf(repoId) + 1);
      for (const stream of AZURE_STREAMS) inFlight.delete(`${repoId}:${stream}`);
      refreshedAt.delete(repoId);
      signInRetriedAt.delete(repoId);
      lookups.forget(repoId);
      for (const stream of AZURE_STREAMS) continuingSnapshots.delete(`${repoId}:${stream}`);
      for (const [key, entry] of requested) if (entry.repoId === repoId) requested.delete(key);
      if (AZURE_STREAMS.some(stream => lastKey === `${repoId}:${stream}`)) lastKey = undefined;
    },
    refresh(repoIds?: string[], authOnly = false): RefreshStatus {
      const repos = store.listRepos();
      if (repoIds && repoIds.some(id => !repos.some(repo => repo.id === id))) throw notFound('Repository is not watched.', 'NOT_FOUND');
      // Batch additions must register every repository even when refresh requests coalesce.
      ensureStreams();
      // Cooldown is per repository so a second added repository still gets its initial import.
      const enabled = repos.filter(repo => !repo.disabled).map(repo => repo.id);
      const streams = store.getStreams().filter(state => !authOnly || state.error?.code === 'AUTH_REQUIRED');
      const requestedRepos = (repoIds || enabled).filter(id => enabled.includes(id));
      const retryable = authOnly ? requestedRepos.filter(id => streams.some(state => state.repoId === id)) : requestedRepos;
      if (!retryable.length) return { scheduled: false };
      const cooldowns = authOnly ? signInRetriedAt : refreshedAt;
      const targets = retryable.filter(id => !(now() - (cooldowns.get(id) ?? NaN) < 30000));
      if (!targets.length) return { scheduled: false, cooldown: true };
      for (const id of targets) cooldowns.set(id, now());
      for (const state of streams) {
        const repo = repos.find(entry => entry.id === state.repoId);
        if (!repo || !targets.includes(repo.id)) continue;
        const next = requestRefresh(state, now(), !refreshEnabled(store));
        store.saveStream(next);
        requested.set(`${next.repoId}:${next.stream}`, {
          repoId: next.repoId,
          stream: next.stream,
          generation: next.refreshGeneration || 0,
        });
      }
      wake();
      return { scheduled: true };
    },
    status(): SyncEngineStatus {
      // The page in flight and unanswered user refreshes are not visible in the persisted streams.
      const inProgress: { repoId: string; stream: StreamName }[] = [];
      const enabled = new Set(
        store
          .listRepos()
          .filter(repo => !repo.disabled)
          .map(repo => repo.id),
      );
      const streams = store.getStreams();
      for (const [key, { repoId, stream, generation }] of requested) {
        const state = streams.find(entry => entry.repoId === repoId && entry.stream === stream);
        // A removed, re-added or disabled repository's streams never answer the generation this refresh asked for.
        if (!enabled.has(repoId) || (state?.refreshGeneration || 0) < generation) requested.delete(key);
        else inProgress.push({ repoId, stream });
      }
      for (const entry of inFlight.values()) inProgress.push({ ...entry });
      return {
        running: activeTurns.size > 0,
        stopped,
        ...counters,
        streams: store.getStreams().length,
        lastTurn: { ...lastTurn },
        backgroundProblems: { ...backgroundProblems },
        lag: lag(),
        inProgress: halted() ? [] : inProgress,
      };
    },
  };
}
