import type { GitGraphScope, GraphFilterSet, Repository, SavedGraphFilter } from '../contract.ts';
import { joinActivitySearch, splitActivitySearch } from './activity-search.ts';
import { graphTypeLabel, isGraphType } from '../git-graph.ts';
import { parseGraphSearch } from './git-graph-search.ts';
import type { CheckoutSnapshot } from './checkout.ts';
import { clearedByBrowser } from './search-field.ts';
import { all, checked } from './dom.ts';
import type { Actions } from './actions.ts';
import { renderGitGraph, scopeLabel, type GraphFilters } from './git-graph.ts';
import { createGitGraph, type GraphSearchQuery } from './git-graph-data.ts';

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

/** Whether the current filters differ from a saved filter's, ignoring spaces around the search and names. */
export function isGraphFilterModified(saved: GraphFilterSet | undefined, current: GraphFilterSet) {
  const normalized = (filters: GraphFilterSet | undefined) =>
    filters && [filters.search.trim(), filters.people.trim(), filters.type, filters.scope, filters.repoId];
  return JSON.stringify(normalized(saved)) !== JSON.stringify(normalized(current));
}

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
