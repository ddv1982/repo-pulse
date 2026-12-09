import type { GitHistoryPage, GitHistorySearch, Repository } from '../contract.ts';

/** A search's terms and names, as the server reads them, with the key that tells one search from another. */
export type GraphSearchQuery = { search: string; people: string; type: string };

/**
 * The search results shown in place of the graph. `limit` is how many matches the reader asked to see; `searching`
 * while a request is reading or about to read history, and `stopped` once the reader stopped it. `changed` says the
 * checkout moved under these results; the unfiltered history keeps its own flag.
 */
export type Found = {
  key: string;
  query: GraphSearchQuery;
  result: GitHistorySearch | null;
  limit: number;
  searching: boolean;
  stopped: boolean;
  changed: boolean;
  error: string;
};

export type State = {
  repoId: string;
  path: string | undefined;
  page: GitHistoryPage | null;
  /** The Type choices this repository's history offered on its last first page, kept across pages and reloads. */
  options: string[];
  loading: boolean;
  error: string;
  changed?: boolean | undefined;
  found?: Found;
};

type Options = {
  read: (id: string, cursor: string | null, signal: AbortSignal) => Promise<GitHistoryPage>;
  find: (id: string, query: GraphSearchQuery & { limit: number; snapshot?: string }, signal: AbortSignal) => Promise<GitHistorySearch>;
  render: () => void;
};

/** One page of search results; Load older matches asks for this many more, up to the most one answer can hold. */
export const SEARCH_PAGE = 50;
export const SEARCH_MAX = 1000;
const isChanged = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'GRAPH_CHANGED';
const message = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);

export function createGitGraph({ read, find, render }: Options) {
  const empty: State = { repoId: '', path: undefined, page: null, options: [], loading: false, error: '' };
  let state = empty;
  let reading: AbortController | undefined;
  let finding: AbortController | undefined;

  async function load(cursor: string | null, reportPending = true) {
    if (!state.repoId || (cursor && (state.loading || state.changed))) return;
    reading?.abort();
    const controller = new AbortController();
    reading = controller;
    const pending = { ...state, page: cursor ? state.page : null, loading: true, error: '', changed: false };
    state = pending;
    if (reportPending) render();
    try {
      const result = await read(pending.repoId, cursor, controller.signal);
      if (controller.signal.aborted) return;
      const page = cursor && pending.page ? { ...result, commits: [...pending.page.commits, ...result.commits] } : result;
      state = { ...state, page, options: result.filterOptions ?? state.options, loading: false };
      render();
    } catch (error) {
      if (controller.signal.aborted) return;
      const changed = isChanged(error);
      state = {
        ...state,
        loading: false,
        changed: changed || state.changed,
        error: changed ? '' : message(error, 'Could not load Git history.'),
      };
      render();
    } finally {
      if (reading === controller) reading = undefined;
    }
  }

  /**
   * Searches the history for `query` until it has `limit` matches or has read the whole history, asking the server
   * again while it reports more history to read. Each answer replaces the shown results, so matches appear as they are
   * found. A continued search keeps the snapshot it started from, so results from changed refs are not mixed in.
   */
  async function search(query: GraphSearchQuery, limit: number, resume = false) {
    if (!state.repoId) return;
    finding?.abort();
    const controller = new AbortController();
    finding = controller;
    const key = JSON.stringify([query.search, query.people, query.type]);
    // A continued search keeps showing what it found; a new one starts empty, as Activity does.
    const previous = resume && state.found?.key === key ? state.found.result : null;
    let snapshot = previous?.snapshot;
    let pending: Found = { key, query, result: previous, limit, searching: true, stopped: false, changed: false, error: '' };
    state = { ...state, found: pending };
    render();
    try {
      for (;;) {
        const result = await find(state.repoId, { ...query, limit, ...(snapshot ? { snapshot } : {}) }, controller.signal);
        if (state.found !== pending) return;
        snapshot = result.snapshot;
        const searching = !result.complete && !result.capped && result.commits.length < limit;
        pending = { ...pending, result, searching };
        state = { ...state, found: pending };
        render();
        if (!searching) return;
      }
    } catch (error) {
      if (state.found !== pending) return;
      const changed = isChanged(error);
      pending = { ...pending, searching: false, changed, error: changed ? '' : message(error, 'Could not search Git history.') };
      state = { ...state, found: pending };
      render();
    } finally {
      if (finding === controller) finding = undefined;
    }
  }

  return {
    get state() {
      return state;
    },
    /**
     * The snapshot the shown commits came from: the search results while a search is shown, none before its first
     * answer, otherwise the loaded history. A check against older history cannot mark a newer search stale.
     */
    get snapshot() {
      return state.found ? state.found.result?.snapshot : state.page?.snapshot;
    },
    /** @returns whether the shown repository or its checkout changed */
    select(repo: Repository | undefined) {
      if (state.repoId === (repo?.id ?? '') && state.path === repo?.localPath) return false;
      reading?.abort();
      finding?.abort();
      state = { repoId: repo?.id ?? '', path: repo?.localPath, page: null, options: [], loading: false, error: '' };
      if (repo?.localPath) void load(null, false);
      return true;
    },
    reset() {
      reading?.abort();
      finding?.abort();
      state = empty;
    },
    /**
     * The checkout's history is now at `latest`: the search results and the unfiltered history behind them are each
     * stale if they came from another snapshot.
     */
    markOutdated(latest: string, checked: { found: GitHistorySearch | null | undefined; page: GitHistoryPage | null }) {
      const { found } = state;
      let marked = false;
      // Only views still showing what the check compared: a view that reloaded meanwhile is checked next time.
      if (found?.result && found.result === checked.found && found.result.snapshot !== latest && !found.changed) {
        finding?.abort();
        state = { ...state, found: { ...found, searching: false, changed: true } };
        marked = true;
      }
      if (state.page && state.page === checked.page && state.page.snapshot !== latest && !state.changed) {
        reading?.abort();
        state = { ...state, loading: false, changed: true, error: '' };
        marked = true;
      }
      if (marked) render();
    },
    /** Whether the checkout moved under the shown commits. */
    get stale() {
      return state.found ? state.found.changed : Boolean(state.changed);
    },
    reload: () => load(null),
    more: () => {
      if (state.page?.nextCursor) return load(state.page.nextCursor);
    },
    /**
     * Shows that a search for `query` is about to start: earlier results and requests end now, so nothing from them
     * appears while the reader is still typing.
     */
    prepare(query: GraphSearchQuery) {
      finding?.abort();
      const key = JSON.stringify([query.search, query.people, query.type]);
      state = {
        ...state,
        found: { key, query, result: null, limit: SEARCH_PAGE, searching: true, stopped: false, changed: false, error: '' },
      };
    },
    search: (query: GraphSearchQuery | null) => {
      if (query) return search(query, SEARCH_PAGE);
      finding?.abort();
      if (!state.found) return;
      state = { ...state };
      delete state.found;
      render();
    },
    /** Shows more matches, reading further history if the search needs it. */
    moreMatches() {
      const found = state.found;
      if (found?.result && !found.searching && found.limit < SEARCH_MAX)
        return search(found.query, Math.min(found.limit + SEARCH_PAGE, SEARCH_MAX), true);
    },
    /** Continues a stopped search from where it stopped. */
    continueSearch() {
      const found = state.found;
      if (found && !found.searching) return search(found.query, found.limit, true);
    },
    stopSearch() {
      if (!state.found?.searching) return false;
      finding?.abort();
      state = { ...state, found: { ...state.found, searching: false, stopped: true } };
      return true;
    },
  };
}
