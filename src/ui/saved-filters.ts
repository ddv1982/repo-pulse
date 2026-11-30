import { required } from './dom.ts';
import { createDialog } from './dialog.ts';
import { createToolbarMenu } from './toolbar-menu.ts';
import type { MenuManager } from './menus.ts';
import { canonicalActivityFilter } from '../activity-text.ts';
import { splitActivitySearch } from './activity-search.ts';
import { emptyHtml, html } from './format.ts';
import type { SavedActivityFilter } from '../contract.ts';
import { action, type ActionName } from './actions.ts';

export type ActivityFilters = SavedActivityFilter['filters'];

export function savedRepositoryScope(ids: string[] | null, watched: { id: string }[]) {
  return ids?.filter(id => watched.some(repo => repo.id === id)) ?? null;
}

export function currentActivityFilters({
  search,
  activityFilter,
  repoIds,
  unseenOnly,
}: {
  search: string;
  activityFilter: string;
  repoIds: string[] | null;
  unseenOnly: boolean;
}): ActivityFilters {
  // A saved filter stores the type filter under its first name, kind.
  return { ...splitActivitySearch(search), kind: activityFilter, repoIds, view: unseenOnly ? 'new' : 'all' };
}

export function isSavedFilterModified(saved: ActivityFilters, current: ActivityFilters, watched: { id: string }[]) {
  const normalized = ({ search, people, kind, repoIds, view }: ActivityFilters) => {
    const scope = savedRepositoryScope(repoIds, watched);
    return [search.trim(), people.trim(), canonicalActivityFilter(kind), scope === null ? null : [...new Set(scope)].sort(), view];
  };
  return JSON.stringify(normalized(saved)) !== JSON.stringify(normalized(current));
}

/** How a page describes its saved filters: a line under each name, and what choosing one restores. */
type SavedFilterText<F> = { subtitle: (filters: F) => string; help: string };
const activityText: SavedFilterText<ActivityFilters> = {
  subtitle: filters => (filters.view === 'all' ? 'All activity' : 'Unread only'),
  help: 'Choosing a saved filter also restores its unread setting and repository scope.',
};

export function renderSavedFilters<F = ActivityFilters>(
  filters: { id: string; name: string; filters: F }[],
  selectedId: string,
  modified: boolean,
  openMenu: string = '',
  text: SavedFilterText<F> = activityText as unknown as SavedFilterText<F>,
) {
  const panel = (id: string) => (openMenu === id ? emptyHtml : html`hidden`);
  const selected = filters.find(filter => filter.id === selectedId);
  const title = selected?.name ?? 'Saved filters';
  const label = selected ? `Saved filter: ${title}${modified ? ', modified' : ''}` : title;
  return html`<div class="saved-filters">
    ${
      filters.length
        ? html`<div class="menu saved-filter-menu">
      <button class="control saved-filter-toggle" id="saved-filter-toggle" type="button" aria-haspopup="listbox"
        aria-expanded="${openMenu === 'saved-filter-panel'}" aria-controls="saved-filter-panel" aria-describedby="saved-filter-help" aria-label="${label}" title="${title}"><span>${title}</span>${modified ? html`<small>Modified</small>` : emptyHtml} ▾</button>
      <span class="sr" id="saved-filter-help">${text.help}</span>
      <div class="menu-panel type-panel saved-filter-panel" id="saved-filter-panel" role="listbox" aria-label="Saved filters" ${panel('saved-filter-panel')}>
        ${filters.map(
          filter => html`<button class="type-option" type="button" role="option" id="saved-filter-option-${filter.id}" aria-selected="${filter.id === selected?.id}"
          ${action('apply-saved-filter')} data-preset="${filter.id}" tabindex="-1"><span class="type-check" aria-hidden="true">${filter.id === selected?.id ? '✓' : ''}</span><span>${filter.name}<small class="help">${text.subtitle(filter.filters)}</small></span></button>`,
        )}
      </div>
    </div>`
        : emptyHtml
    }
    ${
      !selected
        ? html`<button id="save-filter" class="btn" type="button" ${action('save-filter')}>Save filter…</button>`
        : html`${modified ? html`<button id="update-filter" class="btn saved-filter-update" type="button" ${action('update-filter')} title="Update “${title}”">Update “${title}”</button>` : emptyHtml}
        <div class="menu saved-filter-actions">
          <button id="saved-filter-actions-toggle" class="btn" type="button" aria-label="More saved filter actions"
            aria-haspopup="menu" aria-expanded="${openMenu === 'saved-filter-actions-panel'}" aria-controls="saved-filter-actions-panel">More ▾</button>
          <div class="menu-panel type-panel saved-filter-actions-panel" id="saved-filter-actions-panel" role="menu" aria-label="Saved filter actions" ${panel('saved-filter-actions-panel')}>
            ${modified ? filterAction('restore-filter', 'Restore saved version') : emptyHtml}
            ${filterAction('save-filter', 'Save as new…')}
            ${filterAction('rename-filter', 'Rename…')}
            ${filterAction('detach-filter', 'Stop using filter')}
            ${filterAction('delete-filter', 'Delete…')}
          </div>
        </div>`
    }
  </div>`;
}

function filterAction(name: ActionName, label: string) {
  return html`<button class="type-option" role="menuitem" type="button" ${action(name)} tabindex="-1">${label}</button>`;
}

/** The saved filter list, a listbox, and the selected filter's command menu. */
export function createSavedFilterMenus(menus: MenuManager) {
  return {
    list: createToolbarMenu({
      menus,
      toggleId: 'saved-filter-toggle',
      panelId: 'saved-filter-panel',
      itemSelector: '[data-preset]',
      choosing: 'one',
    }),
    commands: createToolbarMenu({
      menus,
      toggleId: 'saved-filter-actions-toggle',
      panelId: 'saved-filter-actions-panel',
      itemSelector: '[role="menuitem"]',
      choosing: 'one',
    }),
  };
}

export function createFilterNameDialog(dialog: HTMLDialogElement) {
  const form = required('form', HTMLFormElement, dialog);
  const title = required('#filter-name-title', HTMLElement, dialog);
  const input = required('#filter-name', HTMLInputElement, dialog);
  const scope = required('#filter-name-scope', HTMLElement, dialog);
  const submit = required('button[type="submit"]', HTMLButtonElement, dialog);
  let save: ((name: string) => Promise<void>) | undefined;
  // The name stays editable while it saves; only Save waits.
  const modal = createDialog(dialog, {
    busy: () => [submit],
    replacement: id => document.getElementById(id) ?? document.getElementById('saved-filter-toggle'),
    onClose: () => {
      save = undefined;
    },
  });
  const submitName = async (event: SubmitEvent) => {
    event.preventDefault();
    const callback = save;
    if (!callback) return;
    if (await modal.submit(() => callback(input.value))) modal.close();
  };
  // A failed save shows in the dialog's alert, so this promise does not reject.
  form.addEventListener('submit', event => void submitName(event));

  return {
    show(heading: string, name: string, callback: (name: string) => Promise<void>, summary: string = '') {
      title.textContent = heading;
      scope.hidden = !summary;
      scope.textContent = summary;
      input.value = name;
      save = callback;
      modal.show();
      input.select();
    },
  };
}
