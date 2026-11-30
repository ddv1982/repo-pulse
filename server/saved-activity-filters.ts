import { randomUUID } from 'node:crypto';
import { canonicalActivityFilter } from '../src/activity-text.ts';
import { PEOPLE_LIMIT_MESSAGE, peopleNames } from '../src/search-terms.ts';
import { isGraphType } from '../src/git-graph.ts';
import type { ActivityFilters, GraphFilterSet } from '../src/contract.ts';
import { invalid, notFound } from './errors.ts';

function filterName(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80) {
    throw invalid('Enter a filter name of 1 to 80 characters.');
  }
  return value.trim();
}

function readFilters(value: unknown): ActivityFilters {
  if (!value || typeof value !== 'object') throw invalid('Choose Activity filters to save.');
  const { search, people, kind, repoIds, view } = value as Record<string, unknown>;
  if (
    typeof search !== 'string' ||
    search.length > 300 ||
    typeof people !== 'string' ||
    typeof kind !== 'string' ||
    kind.length > 80 ||
    (view !== 'new' && view !== 'all')
  ) {
    throw invalid('Invalid Activity filters.');
  }
  if (repoIds !== null && (!Array.isArray(repoIds) || repoIds.some(id => typeof id !== 'string' || !id || id.includes(',')))) {
    throw invalid('Invalid repository selection.');
  }
  if (!peopleNames(people)) throw invalid(PEOPLE_LIMIT_MESSAGE, 'BAD_REQUEST');
  return { search, people, kind: canonicalActivityFilter(kind), repoIds: repoIds === null ? null : [...new Set(repoIds)], view };
}

function readGraphFilters(value: unknown): GraphFilterSet {
  if (!value || typeof value !== 'object') throw invalid('Choose Git Graph filters to save.');
  const { search, people, type, scope, repoId } = value as Record<string, unknown>;
  if (
    typeof search !== 'string' ||
    search.length > 300 ||
    typeof people !== 'string' ||
    typeof type !== 'string' ||
    !isGraphType(type) ||
    (scope !== 'checkout' && scope !== 'local') ||
    (repoId !== null && (typeof repoId !== 'string' || !repoId))
  ) {
    throw invalid('Invalid Git Graph filters.');
  }
  if (!peopleNames(people)) throw invalid(PEOPLE_LIMIT_MESSAGE, 'BAD_REQUEST');
  return { search, people, type, scope, repoId };
}

/** How each page's saved filters are named in messages, stored, and checked. */
const kinds = {
  activity: { label: 'Activity', setting: 'savedActivityFilters', read: readFilters },
  graph: { label: 'Git Graph', setting: 'savedGraphFilters', read: readGraphFilters },
} as const;
type Kind = keyof typeof kinds;
type FiltersOf<K extends Kind> = ReturnType<(typeof kinds)[K]['read']>;

/** A new saved filter as a request sends it, read once at the route. */
export function readNewFilter<K extends Kind = 'activity'>(input: Record<string, unknown>, kind: K = 'activity' as K) {
  return { name: filterName(input.name), filters: kinds[kind].read(input.filters) as FiltersOf<K> };
}

/** A change to a saved filter: a new name, new filters, or both. */
export type FilterChange<F = ActivityFilters> = { name?: string; filters?: F };

export function readFilterChange<K extends Kind = 'activity'>(
  input: Record<string, unknown>,
  kind: K = 'activity' as K,
): FilterChange<FiltersOf<K>> {
  if (input.name === undefined && input.filters === undefined) throw invalid('Choose a name or filters to update.');
  return {
    ...(input.name === undefined ? {} : { name: filterName(input.name) }),
    ...(input.filters === undefined ? {} : { filters: kinds[kind].read(input.filters) as FiltersOf<K> }),
  };
}

type SettingsStore = Pick<ReturnType<typeof import('./store.ts').createStore>, 'getSetting' | 'setSetting'>;

/** One page's saved filters, kept in its own settings entry. */
function createSavedFilters<K extends Kind>(store: SettingsStore, kind: K) {
  type Saved = { id: string; name: string; filters: FiltersOf<K> };
  const { label, setting } = kinds[kind];
  // The settings entry is written only here. Read and write synchronously on the server's SQLite connection.
  const list = (): Saved[] => store.getSetting(setting, []) as Saved[];
  const write = (presets: Saved[]) => store.setSetting(setting, presets as never);
  return {
    list,
    create({ name, filters }: { name: string; filters: FiltersOf<K> }) {
      const presets = list();
      if (presets.length >= 25) throw invalid(`You can save up to 25 ${label} filters.`);
      const preset = { id: randomUUID(), name, filters };
      write([...presets, preset]);
      return preset;
    },
    update(id: string, { name, filters }: FilterChange<FiltersOf<K>>) {
      const presets = list();
      const preset = presets.find(item => item.id === id);
      if (!preset) throw notFound('Saved filter is no longer available.');
      if (name !== undefined) preset.name = name;
      if (filters !== undefined) preset.filters = filters;
      write(presets);
      return preset;
    },
    remove(id: string) {
      write(list().filter(item => item.id !== id));
    },
  };
}

export const createSavedActivityFilters = (store: SettingsStore) => createSavedFilters(store, 'activity');
export const createSavedGraphFilters = (store: SettingsStore) => createSavedFilters(store, 'graph');
