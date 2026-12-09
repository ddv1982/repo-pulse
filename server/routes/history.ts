import type { GitHistoryPage } from '../../src/contract.ts';
import type { ActivityEvent } from '../../src/activity.ts';
import { activityStatusId } from '../../src/activity-text.ts';
import { isGraphType } from '../../src/git-graph.ts';
import { conflict, invalid, notInDemo } from '../errors.ts';
import { PEOPLE_LIMIT_MESSAGE, parseSearchTerms, peopleNames } from '../../src/search-terms.ts';
import { NOT_IN_DEMO } from '../demo.ts';
import { withCommitActivity } from '../git-history.ts';
import type { Handlers } from '../http.ts';
import type { AppContext } from './context.ts';

/** For each commit with a linked pull request or CI run, the Type filter values it has. */
function linkedTypes(activity: { sha: string; event: ActivityEvent }[]) {
  const linked = new Map<string, Set<string>>();
  for (const { sha, event } of activity) {
    if (event.kind !== 'pr' && event.kind !== 'build') continue;
    const types = linked.get(sha) ?? new Set<string>();
    types.add(event.kind).add(`status:${activityStatusId(event)}`);
    linked.set(sha, types);
  }
  return linked;
}

/** The Type filter values the graph offers: linked kinds and statuses that occur, then the graph's own columns. */
function filterOptions(linked: Map<string, Set<string>>) {
  const present = new Set([...linked.values()].flatMap(types => [...types]));
  const statuses = [...present].filter(type => type.startsWith('status:')).sort();
  return [...['pr', 'build'].filter(kind => present.has(kind)), ...statuses, 'tag', 'branch', 'merge'];
}

function graphScope(query: URLSearchParams) {
  const scope = query.get('scope') ?? 'checkout';
  if (scope !== 'checkout' && scope !== 'local') throw invalid('Invalid Git history scope.');
  return scope;
}

/** Imports of older Azure activity, and the local Git history the graph shows. */
export function historyRoutes({ store, historyImporter, checkoutGit, sync, reset }: AppContext) {
  return {
    'POST /api/repos/:id/backfill': ({ params: { id }, body }) => {
      if (!historyImporter) throw notInDemo(NOT_IN_DEMO['POST /api/repos/:id/backfill']);
      const repo = store.getRepo(id);
      const days = body.days;
      if (days !== 30 && days !== 90 && days !== 'all') throw invalid('Choose 30 days, 90 days or all available history.');
      // Checked after the body arrives: the reset would delete the job this request creates.
      if (reset.running) throw conflict('Starting from scratch is in progress. Try again in a moment.');
      const job = historyImporter.start(repo.id, days);
      sync.wake?.();
      return job;
    },
    'GET /api/repos/:id/graph': async ({ params: { id }, query }) => {
      const repo = store.getEnabledRepo(id);
      const cursor = query.get('cursor');
      const page: GitHistoryPage = await checkoutGit.history(repo, cursor, store.listBranches(repo), graphScope(query));
      const allActivity = !cursor ? store.commitActivity(repo.id) : undefined;
      if (allActivity) page.filterOptions = filterOptions(linkedTypes(allActivity));
      const pageIds = new Set(page.commits.map(commit => commit.id.toLowerCase()));
      return withCommitActivity(
        page,
        allActivity ? allActivity.filter(item => pageIds.has(item.sha)) : store.commitActivity(repo.id, [...pageIds]),
      );
    },
    'GET /api/repos/:id/graph/search': async ({ params: { id }, query, signal }) => {
      const repo = store.getEnabledRepo(id);
      const search = query.get('search') ?? '';
      if (search.length > 300) throw invalid('Enter up to 300 characters in Git Graph search.');
      const names = peopleNames(query.get('people') ?? '');
      if (!names) throw invalid(PEOPLE_LIMIT_MESSAGE);
      const limit = Number(query.get('limit') || 50);
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw invalid('Choose a result count from 1 to 1000.');
      const type = query.get('type') ?? '';
      if (!isGraphType(type)) throw invalid('Choose a commit type from the list.');
      const snapshot = query.get('snapshot') ?? '';
      if (snapshot && !/^[0-9a-f]{64}$/.test(snapshot)) throw invalid('Invalid Git history snapshot.');
      const scope = graphScope(query);
      // PR, CI and status types match the repository's linked activity; the badges show the same read, so a CI run that
      // finishes during the search cannot leave a row whose badges disagree with the filter.
      const activity = type && !['tag', 'branch', 'merge'].includes(type) ? store.commitActivity(repo.id) : undefined;
      const result = await checkoutGit.searchHistory(
        repo,
        {
          needles: parseSearchTerms(search),
          names,
          ...(type ? { type } : {}),
          ...(activity ? { linked: linkedTypes(activity) } : {}),
        },
        { scope, limit, ...(snapshot ? { snapshot } : {}), branches: store.listBranches(repo), signal },
      );
      return withCommitActivity(
        result,
        activity ??
          store.commitActivity(
            repo.id,
            result.commits.map(commit => commit.id),
          ),
      );
    },
    'GET /api/repos/:id/graph/snapshot': async ({ params: { id }, query }) => {
      const repo = store.getEnabledRepo(id);
      return await checkoutGit.historySnapshot(repo, graphScope(query));
    },
  } satisfies Partial<Handlers>;
}
