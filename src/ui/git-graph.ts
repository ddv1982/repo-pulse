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
import { renderSavedFilters } from './saved-filters.ts';
import { graphTypeLabel, layoutGitGraph } from '../git-graph.ts';
import { WIDE_LAYOUT } from './breakpoints.ts';
import { statusLabel, statusTone } from '../activity-text.ts';
import { graphHighlights, parseGraphSearch, type Hits, type Range } from './git-graph-search.ts';
import { ciTime, emptyHtml, fullDateTime, html } from './format.ts';
import { canSwitch, renderCheckoutBar } from './checkout-render.ts';
import type { CheckoutSnapshot } from './checkout.ts';
import { renderSearchHelp, renderSearchInput } from './search-field.ts';
import { action } from './actions.ts';
import { SEARCH_MAX, type Found, type State } from './git-graph-data.ts';

export const scopeLabel = (scope: GitGraphScope) => (scope === 'local' ? 'All local branches' : 'Current checkout');
const savedFilterText = {
  subtitle: (filters: GraphFilterSet) => `${scopeLabel(filters.scope)} · ${graphTypeLabel(filters.type)}`,
  help: 'Choosing a saved filter also restores its History setting and repository.',
};

export type GraphFilters = {
  query: string;
  type: string;
  scope: GitGraphScope;
  filtersOpen: boolean | undefined;
  /** The saved filter last applied or saved, while the reader keeps using it. */
  savedFilterId: string;
  /** The repository the reader picked, if any. */
  repoId: string;
};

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
