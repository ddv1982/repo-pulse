import { activityFilterLabel } from '../activity-text.ts';
import { required } from './dom.ts';
import { isActivity } from './navigation.ts';
import { scopeName } from './repository-scope.ts';
import { createFilterNameDialog, currentActivityFilters, isSavedFilterModified } from './saved-filters.ts';
import type { Actions } from './actions.ts';
import type { GraphFilterSet, SavedActivityFilter } from '../contract.ts';
import type { Shell } from './shell.ts';

const busy = 'A saved filter change is still being saved. Try again when it finishes.';

/**
 * One page's saved filters, as the shared actions use them: which one is selected, the page's current filters, how to
 * apply one, and the routes that store them.
 */
export type SavedFilterPage<F> = {
  /** The page's name in headings, such as Activity or Git Graph. */
  label: string;
  /** Whether the page is the one shown. */
  shown: () => boolean;
  list: () => { id: string; name: string; filters: F }[];
  selectedId: () => string;
  select: (id: string) => void;
  current: () => F;
  modified: (saved: F, current: F) => boolean;
  apply: (filter: { id: string; name: string; filters: F }) => void;
  /** What the name dialog says the filter includes. */
  summary: (filters: F) => string;
  create: (name: string, filters: F) => Promise<{ id: string; name: string }>;
  update: (id: string, change: { name: string } | { filters: F }) => Promise<unknown>;
  remove: (id: string) => Promise<unknown>;
};

/**
 * Saving, applying, renaming, updating and deleting saved filters, and the dialog that names one. Activity and Git Graph
 * share the controls; each action works on the saved filters of the page shown.
 */
export function createSavedFilterActions(
  shell: Shell,
  applySavedFilter: (filter: SavedActivityFilter) => void,
  graph: SavedFilterPage<GraphFilterSet>,
) {
  const { ui, state, request, load, renderPage, feedback, commands, confirm } = shell;
  const filterName = createFilterNameDialog(required('#filter-name-dialog', HTMLDialogElement));
  const activity: SavedFilterPage<SavedActivityFilter['filters']> = {
    label: 'Activity',
    shown: () => isActivity(ui.route),
    list: () => state().savedFilters,
    selectedId: () => ui.savedFilterId,
    select: id => {
      ui.savedFilterId = id;
    },
    current: () => currentActivityFilters(ui),
    modified: (saved, current) => isSavedFilterModified(saved, current, state().allRepos),
    apply: applySavedFilter,
    summary: filters =>
      `Includes ${filters.view === 'all' ? 'All activity' : 'Unread only'} · ${scopeName(state(), filters)} · ${activityFilterLabel(filters.kind)}${ui.search ? ` · Search “${ui.search}”` : ''}`,
    create: (name, filters) => request('POST /api/activity-filters', { body: { name, filters } }),
    update: (id, body) => request('PATCH /api/activity-filters/:id', { params: { id }, body }),
    remove: id => request('DELETE /api/activity-filters/:id', { params: { id } }),
  };
  // Widening only: each page's functions take and return its own filters, which this module passes through unread.
  const pageShown = () => (ui.route === 'graph' ? graph : activity) as SavedFilterPage<unknown>;
  const selected = (page: SavedFilterPage<unknown>) => page.list().find(filter => filter.id === page.selectedId());
  return {
    'apply-saved-filter': element => {
      const page = pageShown();
      const preset = page.list().find(filter => filter.id === element.dataset.preset);
      if (preset) page.apply(preset);
      else renderPage();
    },
    'save-filter': () => {
      const page = pageShown();
      const filters = page.current();
      filterName.show(
        selected(page) ? 'Save as new filter' : `Save ${page.label} filter`,
        '',
        commands.holding('saved-filters', busy, async name => {
          const preset = await page.create(name, filters);
          await load({ force: true });
          if (page.shown() && page.list().some(filter => filter.id === preset.id)) {
            page.select(preset.id);
            renderPage();
          }
          feedback.toast(`Filter “${preset.name}” saved.`);
        }),
        page.summary(filters),
      );
    },
    'restore-filter': () => {
      const page = pageShown();
      const preset = selected(page);
      if (preset) page.apply(preset);
    },
    'detach-filter': () => {
      pageShown().select('');
      renderPage();
      document.getElementById('saved-filter-toggle')?.focus({ preventScroll: true });
    },
    'rename-filter': () => {
      const page = pageShown();
      const preset = selected(page);
      if (!preset) return;
      filterName.show(
        `Rename ${page.label} filter`,
        preset.name,
        commands.holding('saved-filters', busy, async name => {
          await page.update(preset.id, { name });
          await load({ force: true });
          feedback.toast('Filter renamed.');
        }),
      );
    },
    'update-filter': async () => {
      const page = pageShown();
      const preset = selected(page);
      if (!preset) return;
      const filters = page.current();
      if (!page.modified(preset.filters, filters)) return;
      await page.update(preset.id, { filters });
      await load({ force: true });
      feedback.toast('Saved filter updated.');
    },
    'delete-filter': () => {
      const page = pageShown();
      const preset = selected(page);
      if (!preset) return;
      confirm(
        'Delete saved filter?',
        `Your current ${page.label} filters will stay applied.`,
        async () => {
          await page.remove(preset.id);
          if (page.selectedId() === preset.id) page.select('');
          await load({ force: true });
          feedback.toast('Saved filter deleted.');
        },
        'Delete filter',
        { subject: preset.name, destructive: true, resource: 'saved-filters' },
      );
    },
  } satisfies Actions<
    'apply-saved-filter' | 'save-filter' | 'restore-filter' | 'detach-filter' | 'rename-filter' | 'update-filter' | 'delete-filter'
  >;
}
