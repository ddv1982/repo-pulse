import { conflict, invalid, notInDemo } from '../errors.ts';
import { PEOPLE_LIMIT_MESSAGE, parseSearchTerms, peopleNames } from '../../src/search-terms.ts';
import { NOT_IN_DEMO } from '../demo.ts';
import { withCommitActivity } from '../git-history.ts';
import type { Handlers } from '../http.ts';
import type { AppContext } from './context.ts';

function graphScope(query: URLSearchParams) {
  const scope = query.get('scope') ?? 'checkout';
  if (scope !== 'checkout' && scope !== 'local') throw invalid('Invalid Git history scope.');
  return scope;
}

/** Imports of older Azure activity, and the local Git history the graph shows. */
export function historyRoutes({ store, historyImporter, checkoutGit, reset }: AppContext) {
  return {
    'POST /api/repos/:id/backfill': ({ params: { id }, body }) => {
      if (!historyImporter) throw notInDemo(NOT_IN_DEMO['POST /api/repos/:id/backfill']);
      const repo = store.getRepo(id);
      const days = body.days;
      if (days !== 30 && days !== 90 && days !== 'all') throw invalid('Choose 30 days, 90 days or all available history.');
      // Checked after the body arrives: the reset would delete the job this request creates.
      if (reset.running) throw conflict('Starting from scratch is in progress. Try again in a moment.');
      return historyImporter.start(repo.id, days);
    },
    'GET /api/repos/:id/graph': async ({ params: { id }, query }) => {
      const repo = store.getEnabledRepo(id);
      const page = await checkoutGit.history(repo, query.get('cursor'), store.listBranches(repo), graphScope(query));
      return withCommitActivity(
        page,
        store.commitActivity(
          repo.id,
          page.commits.map(commit => commit.id),
        ),
      );
    },
    'GET /api/repos/:id/graph/search': async ({ params: { id }, query }) => {
      const repo = store.getEnabledRepo(id);
      const search = query.get('search') ?? '';
      if (search.length > 300) throw invalid('Enter up to 300 characters in Git Graph search.');
      const names = peopleNames(query.get('people') ?? '');
      if (!names) throw invalid(PEOPLE_LIMIT_MESSAGE);
      const limit = Number(query.get('limit') || 50);
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw invalid('Choose a result count from 1 to 1000.');
      const snapshot = query.get('snapshot') ?? '';
      if (snapshot && !/^[0-9a-f]{64}$/.test(snapshot)) throw invalid('Invalid Git history snapshot.');
      const result = await checkoutGit.searchHistory(
        repo,
        { needles: parseSearchTerms(search), names },
        { scope: graphScope(query), limit, ...(snapshot ? { snapshot } : {}), branches: store.listBranches(repo) },
      );
      return withCommitActivity(
        result,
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
