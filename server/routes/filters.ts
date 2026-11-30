import { readFilterChange, readNewFilter } from '../saved-activity-filters.ts';
import type { Handlers } from '../http.ts';
import type { AppContext } from './context.ts';

/** Saved Activity and Git Graph filters. */
export function filterRoutes({ savedFilters, savedGraphFilters }: AppContext) {
  return {
    'POST /api/activity-filters': ({ body }) => savedFilters.create(readNewFilter(body)),
    'PATCH /api/activity-filters/:id': ({ params: { id }, body }) => savedFilters.update(id, readFilterChange(body)),
    'DELETE /api/activity-filters/:id': ({ params: { id } }) => {
      savedFilters.remove(id);
      return { ok: true };
    },
    'POST /api/graph-filters': ({ body }) => savedGraphFilters.create(readNewFilter(body, 'graph')),
    'PATCH /api/graph-filters/:id': ({ params: { id }, body }) => savedGraphFilters.update(id, readFilterChange(body, 'graph')),
    'DELETE /api/graph-filters/:id': ({ params: { id } }) => {
      savedGraphFilters.remove(id);
      return { ok: true };
    },
  } satisfies Partial<Handlers>;
}
