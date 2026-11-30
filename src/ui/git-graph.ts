import type {
  GitGraphScope,
  GitHistoryActivity,
  GitHistoryPage,
  GitHistorySearch,
  GraphFilterSet,
  GraphRef,
  Repository,
  SavedGraphFilter,
} from '../contract.ts';
import { joinActivitySearch, splitActivitySearch } from './activity-search.ts';
import { renderSavedFilters } from './saved-filters.ts';
import { graphTypeLabel, isGraphType, layoutGitGraph } from '../git-graph.ts';
import { WIDE_LAYOUT } from './breakpoints.ts';
import { statusLabel, statusTone } from '../activity-text.ts';
import { graphHighlights, parseGraphSearch, type Hits, type Range } from './git-graph-search.ts';
import { ciTime, emptyHtml, fullDateTime, html } from './format.ts';
import { canSwitch, renderCheckoutBar } from './checkout-render.ts';
import type { CheckoutSnapshot } from './checkout.ts';
import { clearedByBrowser, renderSearchHelp, renderSearchInput } from './search-field.ts';
import { all, checked } from './dom.ts';
import type { Actions } from './actions.ts';
import { action } from './actions.ts';

/** A search's terms and names, as the server reads them, with the key that tells one search from another. */
export type GraphSearchQuery = { search: string; people: string; type: string };

/**
 * The search results shown in place of the graph. `limit` is how many matches the reader asked to see; `searching`
 * while a request is reading or about to read history, and `stopped` once the reader stopped it. `changed` says the
 * checkout moved under these results; the unfiltered history keeps its own flag.
 */
type Found = {
  key: string;
  query: GraphSearchQuery;
  result: GitHistorySearch | null;
  limit: number;
  searching: boolean;
  stopped: boolean;
  changed: boolean;
  error: string;
};

type State = {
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
const SEARCH_MAX = 1000;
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

/** Where a click on a graph link left the page, so Back from the detail it opened can put the reader back there. */
type GraphReturn = {
  visit: number;
  repoId: string;
  rowId: string;
  href: string;
  y: number;
  x: number;
  revision: string;
};

const FILTERS_KEY = 'repo-pulse.graph-filters';
const scopeLabel = (scope: GitGraphScope) => (scope === 'local' ? 'All local branches' : 'Current checkout');

/** Whether the current filters differ from a saved filter's, ignoring spaces around the search and names. */
export function isGraphFilterModified(saved: GraphFilterSet | undefined, current: GraphFilterSet) {
  const normalized = (filters: GraphFilterSet | undefined) =>
    filters && [filters.search.trim(), filters.people.trim(), filters.type, filters.scope, filters.repoId];
  return JSON.stringify(normalized(saved)) !== JSON.stringify(normalized(current));
}

const savedFilterText = {
  subtitle: (filters: GraphFilterSet) => `${scopeLabel(filters.scope)} · ${graphTypeLabel(filters.type)}`,
  help: 'Choosing a saved filter also restores its History setting and repository.',
};
type GraphFilters = {
  query: string;
  type: string;
  scope: GitGraphScope;
  filtersOpen: boolean | undefined;
  /** The saved filter last applied or saved, while the reader keeps using it. */
  savedFilterId: string;
  /** The repository the reader picked, if any. */
  repoId: string;
};

/** The filters this browser session last used on Git Graph; defaults when there are none or storage is unavailable. */
function readGraphFilters(): GraphFilters {
  const defaults: GraphFilters = { query: '', type: '', scope: 'checkout', filtersOpen: undefined, savedFilterId: '', repoId: '' };
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(FILTERS_KEY) ?? 'null');
    if (!value || typeof value !== 'object') return defaults;
    const { query, type, scope, filtersOpen, savedFilterId, repoId } = value as Record<string, unknown>;
    return {
      query: typeof query === 'string' ? query : '',
      type: typeof type === 'string' && isGraphType(type) ? type : '',
      scope: scope === 'local' ? 'local' : 'checkout',
      filtersOpen: typeof filtersOpen === 'boolean' ? filtersOpen : undefined,
      savedFilterId: typeof savedFilterId === 'string' ? savedFilterId : '',
      repoId: typeof repoId === 'string' ? repoId : '',
    };
  } catch {
    return defaults;
  }
}

/**
 * The Git Graph page: which repository it shows, the history loaded for it, the search and its current match, and the
 * place a graph link left. Rendering reads this state and starts no request; the history loads when the page is
 * entered, when the reader picks a repository, and when a state answer changes which repository it shows.
 */
export function createGraphController({
  request,
  page,
  state,
  scope,
  isActive,
  render,
  checkout,
  readCheckout,
  currentView,
  onRepositoryChoice,
  openMenu,
}: {
  request: typeof import('../api.ts').request;
  page: HTMLElement;
  state: () => { enabledRepos: Repository[]; activityRevision: string; savedGraphFilters: SavedGraphFilter[] };
  /** The Activity repository scope: one repository in it is the graph's first choice. */
  scope: () => string[] | null;
  isActive: () => boolean;
  render: () => void;
  checkout: (repoId: string) => CheckoutSnapshot | undefined;
  /** Reads the shown checkout again after its history changed under the page. */
  readCheckout: () => void;
  currentView: () => () => boolean;
  /** Runs before a repository the reader picked replaces the shown one. */
  onRepositoryChoice: () => void;
  /** The panel ID of the open toolbar menu, if any. */
  openMenu: () => string | undefined;
}) {
  const saved = readGraphFilters();
  let graphScope: GitGraphScope = saved.scope;
  const history = createGitGraph({
    read: (id, cursor, signal) =>
      request('GET /api/repos/:id/graph', {
        params: { id },
        query: { cursor: cursor || undefined, scope: graphScope === 'local' ? graphScope : undefined },
        signal,
      }),
    find: (id, { search, people, type, limit, snapshot }, signal) =>
      request('GET /api/repos/:id/graph/search', {
        params: { id },
        query: {
          search: search || undefined,
          people: people || undefined,
          type: type || undefined,
          limit: String(limit),
          snapshot,
          scope: graphScope === 'local' ? graphScope : undefined,
        },
        signal,
      }),
    render: () => {
      if (isActive()) render();
    },
  });
  /** The repository the reader picked, if any. */
  let chosenId = saved.repoId;
  let query = saved.query;
  let type = saved.type;
  /** Whether the Filters disclosure is open on a phone; wider screens always show the filters. */
  let filtersOpen = saved.filtersOpen;
  let savedFilterId = saved.savedFilterId;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let visit = 0;
  let back: GraphReturn | undefined;
  /** The detail a graph link opened, while it is shown. */
  let detailOrigin = '';
  let probing: { repoId: string; snapshot: string } | undefined;

  function selection() {
    const { enabledRepos: repos } = state();
    const ids = scope();
    const repo =
      repos.find(item => item.id === chosenId) ??
      repos.find(item => ids?.length === 1 && item.id === ids[0]) ??
      repos.find(item => item.localPath) ??
      repos[0];
    return { repos, repo };
  }

  /**
   * The search the filters ask for, or `null` when they show the whole history. While the search text is invalid, only
   * the Type filter applies, so the graph never shows commits the active Type excludes.
   */
  function filters(): GraphSearchQuery | null {
    const parsed = parseGraphSearch(query);
    if (parsed?.error) return type ? { search: '', people: '', type } : null;
    return parsed || type ? { search: parsed?.search ?? '', people: parsed?.people ?? '', type } : null;
  }

  /** The saved filter in use, if it still exists. */
  const selectedSaved = () => state().savedGraphFilters.find(filter => filter.id === savedFilterId);

  /** The filters as a saved filter stores them. */
  function currentFilters(): GraphFilterSet {
    return { ...splitActivitySearch(query), type, scope: graphScope, repoId: selection().repo?.id ?? null };
  }

  /**
   * Applies a saved filter: its search, Type and History, and its repository when that is still watched.
   * @returns whether its repository is unavailable, so the graph stays on the one shown
   */
  function applySavedFilter({ id, filters }: SavedGraphFilter) {
    // A repository without a linked checkout has no history to filter, so the graph stays where it is.
    const repo = state().enabledRepos.find(item => item.id === filters.repoId && item.localPath);
    savedFilterId = id;
    query = joinActivitySearch(filters.search, filters.people);
    type = filters.type;
    const scopeChanged = graphScope !== filters.scope;
    graphScope = filters.scope;
    back = undefined;
    const switching = repo && repo.id !== selection().repo?.id;
    // Remember the saved filter's repository even when it is already shown, so a reload keeps it.
    if (repo) chosenId = repo.id;
    if (switching) {
      onRepositoryChoice();
      sync();
      readCheckout();
    } else if (scopeChanged) void history.reload();
    saveFilters();
    // The saved filter's search replaces the one shown, or clears it when it has none.
    runSearch();
    render();
    return Boolean(filters.repoId) && !repo;
  }

  /** Searches the shown history with the current filters, or shows the whole history when none is set. */
  function runSearch() {
    clearTimeout(searchTimer);
    void history.search(filters());
  }

  /** Remembers the filters for this browser session, as Activity does. */
  function saveFilters() {
    try {
      sessionStorage.setItem(FILTERS_KEY, JSON.stringify({ query, type, scope: graphScope, filtersOpen, savedFilterId, repoId: chosenId }));
    } catch {
      // Storage can be unavailable, as in a private window; the filters still apply to this page.
    }
  }

  /** Loads the history of the repository the page shows, when that is not the one loaded; returns whether it changed. */
  function sync() {
    const changed = history.select(selection().repo);
    if (changed && filters()) runSearch();
    return changed;
  }

  /** Reads the history again from the top, and searches it again when a search is shown. */
  function reloadHistory() {
    void history.reload();
    if (filters()) runSearch();
  }

  /** Checks whether the checkout moved under the loaded history; after a Git action, reloads it instead. */
  async function probe(mutated = false) {
    const { repoId } = history.state;
    const shown = history.snapshot;
    if (!repoId || (!mutated && (!shown || history.stale))) return;
    if (mutated && !shown) {
      reloadHistory();
      return;
    }
    if (!shown || (!mutated && probing?.repoId === repoId && probing.snapshot === shown)) return;
    const current = { repoId, snapshot: shown };
    const checked = { found: history.state.found?.result, page: history.state.page };
    probing = current;
    let latest: string | undefined;
    try {
      ({ snapshot: latest } = await request('GET /api/repos/:id/graph/snapshot', {
        params: { id: repoId },
        query: { scope: graphScope },
      }));
    } catch {
      // A checkout can disappear or become unreadable after the history loaded.
    }
    if (probing !== current) return;
    probing = undefined;
    if (latest === undefined || !isActive() || history.state.repoId !== repoId || history.snapshot !== current.snapshot) return;
    if (latest === current.snapshot) {
      // The shown commits are current; the history behind a search may still be older.
      if (!mutated) history.markOutdated(latest, checked);
    } else if (mutated) {
      reloadHistory();
    } else {
      history.markOutdated(latest, checked);
      readCheckout();
    }
  }

  /** The reader picked a repository: show its history from the top. */
  function selectRepository(id: string) {
    back = undefined;
    chosenId = id;
    saveFilters();
    sync();
    render();
  }

  /** The reader typed in the search box: search once they pause, as Activity does. */
  function search(value: string, debounce = true) {
    query = value;
    saveFilters();
    clearTimeout(searchTimer);
    const next = filters();
    if (!debounce || !next) runSearch();
    else {
      history.prepare(next);
      searchTimer = setTimeout(runSearch, 250);
    }
    render();
  }

  /** Records the place a graph link leaves, before the detail it opens is shown. */
  function followLink(link: HTMLAnchorElement) {
    back = {
      visit: ++visit,
      repoId: history.state.repoId,
      rowId: link.closest('.graph-commit')?.id ?? '',
      href: link.hash,
      y: window.scrollY,
      x: page.querySelector('.graph-commits')?.scrollLeft ?? 0,
      revision: state().activityRevision,
    };
    // Mark the history entry we left, so a fresh click on Git Graph still reads the checkout.
    window.history.replaceState({ ...window.history.state, graphVisit: visit }, '');
  }

  // A plain click on a graph link opens its detail; Back from there returns to this place.
  page.addEventListener('click', event => {
    const link = event.target instanceof Element ? checked(event.target.closest('.graph-link'), HTMLAnchorElement, '.graph-link') : null;
    if (isActive() && link && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) followLink(link);
  });

  return {
    selection,
    get state() {
      return history.state;
    },
    render() {
      const { repos, repo } = selection();
      return renderGitGraph(
        repos,
        repo,
        history.state,
        {
          query,
          type,
          scope: graphScope,
          filtersOpen,
          openMenu: openMenu() ?? '',
          savedFilterId: selectedSaved()?.id ?? '',
          saved: {
            list: state().savedGraphFilters,
            modified: Boolean(selectedSaved() && isGraphFilterModified(selectedSaved()?.filters, currentFilters())),
          },
        },
        repo ? checkout(repo.id) : undefined,
      );
    },
    /**
     * Shows the graph. Coming back from a detail a graph link opened, while the history and Activity are unchanged,
     * keeps the history and puts focus and scrolling back where the link was; otherwise the history loads again.
     * @returns whether the place was restored
     */
    enter(previous: import('./navigation.ts').Route) {
      detailOrigin = '';
      const restore =
        previous === 'event' &&
        back &&
        back.visit === window.history.state?.graphVisit &&
        back.repoId === selection().repo?.id &&
        back.revision === state().activityRevision &&
        !history.state.error
          ? back
          : undefined;
      if (!restore) {
        back = undefined;
        history.reset();
      }
      sync();
      if (!restore) return false;
      // A search the reader was still typing when they left had not started; start it now.
      const found = history.state.found;
      if (filters() && found && !found.result && !found.searching) runSearch();
      void probe();
      const isCurrent = currentView();
      requestAnimationFrame(() => {
        if (!isCurrent()) return;
        const row = document.getElementById(restore.rowId);
        const link = (row ? all('.graph-link', HTMLAnchorElement, row) : []).find(link => link.hash === restore.href);
        (link ?? document.getElementById('graph-search'))?.focus({ preventScroll: true });
        page.querySelector('.graph-commits')?.scrollTo({ left: restore.x, behavior: 'instant' });
        window.scrollTo({ top: restore.y, behavior: 'instant' });
      });
      return true;
    },
    /** A navigation to a page other than the graph. A detail opened from a graph link can go back to it. */
    leave(previous: import('./navigation.ts').Route, destination: Exclude<import('./navigation.ts').Route, 'graph'>) {
      clearTimeout(searchTimer);
      history.stopSearch();
      detailOrigin = previous === 'graph' && destination === 'event' && back ? location.hash : '';
    },
    /** Whether Back on the shown detail returns to the graph that opened it. */
    get returnsHere() {
      return Boolean(detailOrigin) && location.hash === detailOrigin;
    },

    selectRepository,
    /** A state answer listed the saved filters: one deleted elsewhere is no longer in use. */
    reconcileSavedFilters(list: SavedGraphFilter[]) {
      if (!savedFilterId || list.some(filter => filter.id === savedFilterId)) return;
      savedFilterId = '';
      saveFilters();
    },
    /** The graph's saved filters, as the shared saved filter actions use them. */
    savedFilters: {
      shown: () => isActive(),
      list: () => state().savedGraphFilters,
      selectedId: () => selectedSaved()?.id ?? '',
      select(id: string) {
        savedFilterId = id;
        // A filter just saved belongs to the repository shown; remember it so a reload keeps it.
        if (id) chosenId = selection().repo?.id ?? chosenId;
        saveFilters();
      },
      current: currentFilters,
      modified: isGraphFilterModified,
      apply: applySavedFilter,
      summary: (filters: GraphFilterSet) => {
        const repo = state().enabledRepos.find(item => item.id === filters.repoId);
        const search = joinActivitySearch(filters.search, filters.people);
        return `Includes ${repo ? repo.name : 'the shown repository'} · ${scopeLabel(filters.scope)} · ${graphTypeLabel(filters.type)}${search ? ` · Search “${search}”` : ''}`;
      },
    },
    /** `/` on the graph focuses its search box, when the graph shows one. */
    focusSearch() {
      if (document.getElementById('graph-filters')?.hidden) {
        filtersOpen = true;
        saveFilters();
        render();
      }
      const search = document.getElementById('graph-search');
      search?.focus();
      return Boolean(search);
    },
    /** A state answer arrived: the shown repository can change with it. */
    sync,
    /** Checks the shown checkout for changes that make the loaded history stale. */
    refresh: () => probe(),
    /** A Git action changed a checkout: reload its history if it is shown, or forget it. */
    checkoutChanged(repoId: string) {
      if (history.state.repoId !== repoId) return;
      if (isActive()) return void probe(true);
      back = undefined;
      history.reset();
    },
    actions: {
      'reload-graph': () => {
        readCheckout();
        reloadHistory();
      },
      'more-graph': () => {
        void history.more();
      },
      // Clear filter leaves the History scope alone, as Activity's leaves its repository scope.
      'clear-graph-search': () => {
        type = '';
        savedFilterId = '';
        search('', false);
      },
      'choose-graph-type': element => {
        type = element.dataset.graphType ?? '';
        saveFilters();
        runSearch();
        render();
      },
      'toggle-graph-filters': () => {
        filtersOpen = !filtersOpen;
        saveFilters();
        render();
      },
      'more-graph-matches': () => {
        void history.moreMatches();
      },
      'continue-graph-search': () => {
        void history.continueSearch();
      },
      'stop-graph-search': () => {
        // A search still waiting for the reader to pause stops too.
        clearTimeout(searchTimer);
        if (history.stopSearch()) render();
      },
      'search-graph': (element, event) => {
        if (!(element instanceof HTMLInputElement)) return;
        // Clearing the box stops using the saved filter, as Clear filter does, rather than leaving it to be updated.
        const saved = selectedSaved();
        if (
          saved &&
          clearedByBrowser(element, event) &&
          isGraphFilterModified(saved.filters, { ...currentFilters(), search: '', people: '' })
        )
          savedFilterId = '';
        search(element.value);
      },
      'choose-graph-scope': element => {
        if (!(element instanceof HTMLSelectElement)) return;
        graphScope = element.value === 'local' ? 'local' : 'checkout';
        saveFilters();
        back = undefined;
        reloadHistory();
      },
      'choose-graph-repo': element => {
        if (!(element instanceof HTMLSelectElement)) return;
        onRepositoryChoice();
        selectRepository(element.value);
        readCheckout();
      },
    } satisfies Actions<
      | 'reload-graph'
      | 'more-graph'
      | 'clear-graph-search'
      | 'choose-graph-type'
      | 'toggle-graph-filters'
      | 'more-graph-matches'
      | 'continue-graph-search'
      | 'stop-graph-search'
      | 'search-graph'
      | 'choose-graph-scope'
      | 'choose-graph-repo'
    >,
  };
}

const laneX = (index: number) => 10 + 14 * index;
const laneClass = (color: number) => `graph-lane-${color % 6}`;
const mid = 18;

function path(segment: { from: number; to: number; color: number; dashed?: boolean }, top: number, bottom: number) {
  const from = laneX(segment.from);
  const to = laneX(segment.to);
  const middle = (top + bottom) / 2;
  return html`<path class="${laneClass(segment.color)}${segment.dashed ? ' graph-skip' : ''}" d="M ${from} ${top} C ${from} ${middle}, ${to} ${middle}, ${to} ${bottom}"/>`;
}

function graphActivity(item: GitHistoryActivity) {
  const date = item.kind === 'build' ? ciTime(item.time) : emptyHtml;
  const tone = `${statusTone(item.status)}${item.status === 'merged' ? ' merged' : ''}`;
  return html`<a class="graph-link chip status-chip ${tone}" href="#event/${encodeURIComponent(item.id)}" title="${item.kind === 'build' ? `${item.title} · ${fullDateTime(item.time)}` : item.title}">${item.kind === 'build' ? 'CI' : 'PR'} · ${statusLabel(item.status)}${date === emptyHtml ? emptyHtml : html` · ${date}`}</a>`;
}

const scopeText = (scope: GitGraphScope) => (scope === 'local' ? 'Checkout and all local branches' : 'Checkout, upstream and base');
const plural = (count: number, word: string) =>
  `${count.toLocaleString('en')} ${word}${count === 1 ? '' : word.endsWith('h') ? 'es' : 's'}`;

/** What the results cover: how many commits matched and were searched, and whether the search is still reading. */
function foundStatus({ result, searching, stopped, limit }: Found, scope: GitGraphScope) {
  if (!result) return searching ? 'Searching Git history…' : stopped ? 'Search stopped' : '';
  const parts = [
    // A full window shows the newest matches of any term; older ones follow with Load older matches.
    result.more && !searching
      ? `${result.commits.length >= limit ? 'Newest ' : ''}${plural(result.commits.length, 'match')} shown`
      : plural(result.commits.length, 'match'),
    `${plural(result.searched, 'commit')} searched`,
    scopeText(scope),
  ];
  if (result.more && !searching && limit >= SEARCH_MAX && result.commits.length >= SEARCH_MAX)
    parts.push(`Showing the newest ${plural(SEARCH_MAX, 'match')}; refine the search to see others`);
  if (searching) parts.push('Searching older commits…');
  else if (result.complete) parts.push('End of available history');
  else if (result.capped) parts.push(`Searched the most recent ${plural(result.searched, 'commit')}`);
  else if (stopped) parts.push('Search stopped');
  if (result.shallow) parts.push('Shallow checkout');
  if (result.bodiesMissing) parts.push('Some message bodies could not be searched');
  if (result.commits.some(commit => commit.links.some(link => link.skipped))) parts.push('Dashed lines skip commits that don’t match');
  return parts.join(' · ');
}

type FilterView = Omit<GraphFilters, 'repoId'> & { openMenu: string; saved: { list: SavedGraphFilter[]; modified: boolean } };

/** The Type menu: one choice, as in Activity's Type menu, from the types this repository's history can match. */
function graphTypeMenu(value: string, options: string[], open: boolean) {
  const choices = [...new Set(['', ...options, value])];
  return html`<div class="menu graph-type-menu"><button class="control" id="graph-type-toggle" type="button" data-active="${Boolean(value)}" aria-label="Commit type: ${graphTypeLabel(value)}" aria-haspopup="listbox" aria-expanded="${open}" aria-controls="graph-type-panel">${graphTypeLabel(value)} ▾</button><div class="menu-panel type-panel" id="graph-type-panel" role="listbox" aria-label="Commit type" ${open ? emptyHtml : html`hidden`}>${choices.map(key => html`<button class="type-option" type="button" role="option" id="graph-type-option-${key.replace(':', '-') || 'all'}" aria-selected="${value === key}" ${action('choose-graph-type')} data-graph-type="${key}" tabindex="-1"><span class="type-check" aria-hidden="true">${value === key ? '✓' : ''}</span>${graphTypeLabel(key)}</button>`)}</div></div>`;
}

/** What the shown commits cover: the search results' coverage, or how much unfiltered history is loaded. */
function filterStatus({ page, found }: State, error: string, scope: GitGraphScope) {
  // Invalid search text leaves any Type filter applied, so its results' coverage still shows after the error.
  if (found) return [error, foundStatus(found, scope)].filter(Boolean).join(' · ');
  if (error) return error;
  if (!page) return '';
  return `${plural(page.commits.length, 'commit')} loaded · ${scopeText(scope)}${page.nextCursor ? ' · More history available' : ''}${page.shallow ? ' · Shallow checkout' : ''}`;
}

/** The one search action that applies now: stop a running search, load more matches, or continue a stopped one. */
function searchAction(found: Found) {
  const { result } = found;
  if (found.searching)
    return html`<button type="button" class="btn" id="graph-stop-search" ${action('stop-graph-search')}>Stop search</button>`;
  if (result && result.commits.length >= found.limit)
    return result.more && found.limit < SEARCH_MAX
      ? html`<button type="button" class="btn" id="graph-more-matches" ${action('more-graph-matches')}>Load older matches</button>`
      : emptyHtml;
  return !result || result.more || found.error
    ? html`<button type="button" class="btn" id="graph-continue-search" ${action('continue-graph-search')}>${found.error ? 'Retry search' : 'Continue search'}</button>`
    : emptyHtml;
}

/** Activity's filter bar for the graph: search, Type and History, folded into the Filters disclosure on phones. */
function graphFilters(state: State, view: FilterView, options: string[]) {
  const { found } = state;
  const { query, type, scope } = view;
  const changed = found ? found.changed : state.changed;
  const error = parseGraphSearch(query)?.error ?? '';
  const status = filterStatus(state, error, scope);
  const next = !found || changed ? emptyHtml : searchAction(found);
  const desktop = globalThis.matchMedia?.(WIDE_LAYOUT).matches ?? true;
  const active = Number(Boolean(query)) + Number(Boolean(type));
  // Clear filter leaves the History scope alone, so only the Filters count includes it.
  const count = active + Number(scope === 'local');
  const open = desktop || view.filtersOpen === true;
  return html`<div class="graph-search">
    <div class="activity-filter-bar graph-filter-bar">
      <button class="btn filters-toggle" id="graph-filters-toggle" ${action('toggle-graph-filters')} type="button"
        aria-expanded="${open}" aria-controls="graph-filters">Filters${count ? ` · ${count}` : ''}</button>
      <div class="filters-box" id="graph-filters" ${open ? emptyHtml : html`hidden`}>
        <div class="toolbar">${renderSearchInput('graph-search', 'Search commits', 'Search message, author, ref or SHA…', query, 'search-graph')}
          <div class="filter-actions">
            ${graphTypeMenu(type, options, view.openMenu === 'graph-type-panel')}
            <select class="control graph-scope-select" id="graph-scope" aria-label="History" data-active="${scope === 'local'}" ${action('choose-graph-scope')}>
              <option value="checkout" ${scope === 'checkout' ? html`selected` : emptyHtml}>Current checkout</option>
              <option value="local" ${scope === 'local' ? html`selected` : emptyHtml}>All local branches</option>
            </select>
            ${active ? html`<button type="button" class="btn" id="graph-clear-filters" ${action('clear-graph-search')}>Clear filter</button>` : emptyHtml}
            ${next}
          </div>
        </div>${renderSearchHelp('graph-search', 'author names')}
      </div>
      ${renderSavedFilters(view.saved.list, view.savedFilterId, view.saved.modified, view.openMenu, savedFilterText)}
    </div>
    <div role="status" class="help graph-match-status">${status}</div>
  </div>`;
}

/** The matcher returns offsets in the original field, so its text still goes through SafeHtml escaping. */
function highlight(text: string, ranges: Range[] | undefined) {
  if (!ranges?.length) return text;
  const parts = [];
  let end = 0;
  const sorted = ranges.slice().sort(([a], [b]) => a - b);
  for (const [start, stop] of sorted) {
    if (stop <= end || start >= text.length) continue;
    parts.push(text.slice(end, start), html`<mark>${text.slice(Math.max(start, end), stop)}</mark>`);
    end = stop;
  }
  return html`${parts}${text.slice(end)}`;
}

function messageExcerpt(body: string | undefined, ranges: Range[] | undefined) {
  if (!ranges?.length) return emptyHtml;
  const text = body ?? '';
  const first = Math.min(...ranges.map(([start]) => start));
  const start = Math.max(0, first - 48);
  const end = Math.min(text.length, start + 180);
  return html`<span class="graph-match-detail graph-match-body"><span class="sr">Message body: </span>${start > 0 ? '…' : ''}${highlight(
    text.slice(start, end),
    ranges.filter(([, to]) => to > start).map(([from, to]) => [Math.max(0, from - start), to - start]),
  )}${end < text.length ? '…' : ''}</span>`;
}

/** Where a branch label may switch the checkout: the shown repository and its checkout path, or none. */
type SwitchTarget = { repoId: string; path: string } | null;

/**
 * A ref label. A watched branch the switch accepts is a button that asks to switch to it; the checked-out branch, its
 * upstream, tags and other refs are plain labels.
 */
function graphRef(ref: GraphRef, page: Pick<GitHistoryPage, 'branch' | 'upstreamRef'>, target: SwitchTarget, ranges: Range[] | undefined) {
  const current = page.branch !== null && ref.fullName === `refs/heads/${page.branch}`;
  const tone = current ? ' graph-ref-current' : ref.fullName === page.upstreamRef ? ' graph-ref-upstream' : '';
  const kind = ref.kind === 'tag' ? html`<span class="sr">Tag </span>` : emptyHtml;
  const label = highlight(ref.label, ranges);
  if (current)
    return html`<span class="graph-ref${tone}" title="${ref.label} · checked out">${label}<span class="sr"> (checked out)</span></span>`;
  if (!ref.branch || !target || ref.branch === page.branch)
    return html`<span class="graph-ref graph-ref-${ref.kind}${tone}" title="${ref.label}">${kind}${label}</span>`;
  return html`<button type="button" class="graph-ref graph-ref-${ref.kind} graph-ref-switch${tone}" id="graph-ref-${ref.fullName}" title="Switch to ${ref.branch}" aria-label="Switch to ${ref.branch} (${ref.label})" ${action('switch-checkout-branch')} data-repo-id="${target.repoId}" data-branch="${ref.branch}" data-path="${target.path}">${label}</button>`;
}

/** Branch labels switch only while the loaded refs are current and the checkout can switch. */
const switchTarget = (repo: Repository, changed: boolean | undefined, checkout: CheckoutSnapshot | undefined): SwitchTarget =>
  repo.localPath && !changed && canSwitch(checkout) ? { repoId: repo.id, path: repo.localPath } : null;

type Row = GitHistoryPage['commits'][number] & { links?: GitHistorySearch['commits'][number]['links'] };
type Shown = Pick<GitHistoryPage, 'head' | 'branch' | 'upstreamRef'> & { commits: Row[] };

/** Graph rows. Search results draw their lines to the nearest older match, dashed where they pass hidden commits. */
function historyRows(shown: Shown, search: { needles: string[]; names: string[] } | null, target: SwitchTarget) {
  const graph = layoutGitGraph(
    shown.commits.map(({ id, parents, links }) =>
      links ? { id, parents: links.map(link => link.id), skipped: links.map(link => link.skipped) } : { id, parents },
    ),
  );
  const width = laneX(graph.width);
  return html`<div class="graph-columns" aria-hidden="true"><span>Commit history</span><span>Refs and activity</span></div>
    <ol class="graph-commits">${shown.commits.map((commit, index) => {
      const row = graph.rows[index];
      if (!row) return emptyHtml;
      const current = commit.id === shown.head;
      const merge = commit.parents.length > 1;
      const match: Hits | undefined = search ? graphHighlights(commit, search.needles, search.names) : undefined;
      return html`<li class="graph-commit ${laneClass(row.color)}${merge ? ' graph-merge' : ''}${match ? ' graph-match' : ''}" id="commit-${commit.id}" ${current ? html`aria-current="true"` : emptyHtml}>
      <span class="graph-rail" aria-hidden="true">
        <svg class="graph-edges" width="${width}" height="36" viewBox="0 0 ${width} 36" preserveAspectRatio="none">
          ${row.through.map(edge => path(edge, 0, 36))}
          ${row.incoming.map(edge => path(edge, 0, mid))}
          ${row.outgoing.map(edge => path(edge, mid, 36))}
        </svg>
        <svg class="graph-node" width="${width}" height="14"><circle class="${laneClass(row.color)} ${current || merge ? 'graph-ring' : ''}" cx="${laneX(row.slot)}" cy="7" r="${current ? 5 : 4}"/></svg>
      </span>
      <div class="graph-entry">
        <code class="graph-sha" title="${commit.id}">${highlight(commit.id.slice(0, 9), match?.get('sha'))}</code>
        <span class="graph-subject" title="${commit.subject}">${highlight(commit.subject || '(No commit message)', match?.get('subject'))}</span>
        <span class="graph-author" title="${commit.author}">${highlight(commit.author, match?.get('author'))}</span>
        <div class="graph-badges">${current ? html`<span class="graph-ref graph-ref-current">HEAD</span>` : emptyHtml}${commit.refs.map(ref => graphRef(ref, shown, target, match?.get(`ref:${ref.fullName}`)))}${commit.activity.map(graphActivity)}</div>
        ${match?.has('email') ? html`<span class="graph-match-detail"><span class="sr">Author email: </span>${highlight(commit.authorEmail ?? '', match.get('email'))}</span>` : emptyHtml}
        ${messageExcerpt(commit.body, match?.get('body'))}
      </div>
    </li>`;
    })}</ol>`;
}
function graphHeader(
  repos: Repository[],
  repo: Repository | undefined,
  { page, loading, changed }: State,
  checkout: CheckoutSnapshot | undefined,
) {
  return html`<header class="graph-toolbar">
      <div class="graph-heading"><h1>Git Graph</h1>${page && (changed || !checkout || checkout.branch !== page.branch || checkout.head !== page.head || page.shallow) ? html`<p class="graph-scope"><span class="graph-branch">${page.branch ?? (page.head ? 'Detached HEAD' : 'No commits yet')}</span>${page.upstream ? html` · <code>${page.upstream}</code>` : emptyHtml}${page.shallow ? ' · Shallow checkout' : ''}</p>` : emptyHtml}</div>
      ${repos.length ? html`<label class="graph-repo" for="graph-repo"><span>Repository</span><select class="control" id="graph-repo" ${action('choose-graph-repo')}>${repos.map(item => html`<option value="${item.id}" ${item.id === repo?.id ? html`selected` : emptyHtml}>${item.name} · ${item.project}</option>`)}</select></label>` : emptyHtml}
      ${repo?.localPath ? html`<button type="button" id="graph-reload" class="btn" ${action('reload-graph')} ${loading ? html`disabled` : emptyHtml}>Reload graph</button>` : emptyHtml}
    </header>`;
}

export function renderGitGraph(
  repos: Repository[],
  repo: Repository | undefined,
  state: State,
  filters: Partial<FilterView> & { query: string },
  checkout?: CheckoutSnapshot,
) {
  const view: FilterView = {
    type: '',
    scope: 'checkout',
    filtersOpen: undefined,
    openMenu: '',
    savedFilterId: '',
    saved: { list: [], modified: false },
    ...filters,
  };
  const { query } = view;
  const { page, loading, error, found } = state;
  const changed = found ? found.changed : state.changed;
  const parsed = parseGraphSearch(query);
  const search = parsed && !parsed.error ? parsed : null;
  const target = repo ? switchTarget(repo, changed, checkout) : null;
  const results = found?.result;
  const body = found
    ? html`${results?.commits.length ? historyRows(results, search, target) : emptyHtml}
      ${results && !results.commits.length && !found.searching && !found.error ? html`<p class="graph-status graph-empty" role="status">No commits match these filters${results.complete ? '' : ' in the history searched so far'}.</p>` : emptyHtml}
      ${found.error ? html`<p class="graph-status" role="alert">${found.error}</p>` : emptyHtml}`
    : html`${page?.commits.length ? historyRows(page, null, target) : emptyHtml}
      ${loading ? html`<p class="graph-status" role="status">Loading Git history…</p>` : emptyHtml}
      ${error ? html`<p class="graph-status" role="alert">${error}</p>` : emptyHtml}
      ${page?.nextCursor ? html`<div class="foot"><button type="button" id="graph-more" class="btn" ${action('more-graph')} ${loading || changed ? html`disabled` : emptyHtml}>${error ? 'Retry loading commits' : 'Load more commits'}</button></div>` : emptyHtml}`;
  return html`<section class="card git-graph" aria-label="Git Graph">
    ${graphHeader(repos, repo, state, checkout)}
    ${repo?.localPath ? renderCheckoutBar(repo.id, checkout) : emptyHtml}
    ${changed ? html`<p class="graph-status" role="status">Checkout changed. Reload the graph to see the current history.</p>` : emptyHtml}
    ${
      repo?.localPath
        ? html`${graphFilters(state, view, state.options)}${body}`
        : html`<p class="graph-status">Link a local checkout in <a href="#repositories">Repositories</a> to view its commit history.</p>`
    }
  </section>`;
}
