import type { PushCommit, TagBranch, TagComparison, TagContents, TagFile, TagFiles, TagPage, TagRevision } from '../contract.ts';
import type { Actions } from './actions.ts';
import type { Shell } from './shell.ts';

type Read<T> = { busy: true } | { error: string } | { value: T };
export type TagList<T> = TagPage<T> & { busy?: boolean; error?: string | undefined };
type ReleaseComparison = {
  base: TagRevision;
  relation?: TagComparison;
  commits: TagList<PushCommit>;
  files: TagList<TagFile>;
};
export type TagContentsView = {
  id: string;
  snapshot: Read<TagContents>;
  branch?: Read<TagBranch>;
  selected: string;
  baseError?: string | undefined;
  comparison?: ReleaseComparison | undefined;
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createTagContentsController({ ui, request, renderPage }: Shell) {
  let view: TagContentsView | undefined;
  const shown = () => (ui.route === 'event' && view?.id === ui.eventId ? view : undefined);
  const update = (model: TagContentsView) => {
    if (model === shown()) renderPage();
  };
  const targetOf = (model: TagContentsView) =>
    'value' in model.snapshot && 'target' in model.snapshot.value ? model.snapshot.value.target.commit : undefined;

  async function loadPage<T>(model: TagContentsView, list: TagList<T>, read: (skip: number) => Promise<TagPage<T>>) {
    if (list.busy || list.nextSkip === null) return;
    list.busy = true;
    list.error = undefined;
    update(model);
    try {
      const page = await read(list.nextSkip);
      list.items.push(...page.items);
      list.nextSkip = page.nextSkip;
    } catch (error) {
      list.error = errorText(error);
    } finally {
      list.busy = false;
      update(model);
    }
  }

  async function loadCommits(model: TagContentsView) {
    const target = targetOf(model);
    const comparison = model.comparison;
    if (!target || !comparison) return;
    await loadPage(model, comparison.commits, skip =>
      request('GET /api/activity/:id/tag/commits', {
        params: { id: model.id },
        query: { target, base: comparison.base.commit, skip: String(skip) },
      }),
    );
  }

  async function loadFiles(model: TagContentsView) {
    const target = targetOf(model);
    const comparison = model.comparison;
    if (!target || !comparison) return;
    await loadPage(model, comparison.files, async skip => {
      const page = await request('GET /api/activity/:id/tag/files', {
        params: { id: model.id },
        query: { target, base: comparison.base.commit, skip: String(skip) },
      });
      comparison.relation = page.comparison;
      return page;
    });
  }

  async function loadBranch(model: TagContentsView) {
    const target = targetOf(model);
    if (!target || (model.branch && 'busy' in model.branch)) return;
    model.branch = { busy: true };
    update(model);
    try {
      model.branch = { value: await request('GET /api/activity/:id/tag/branch', { params: { id: model.id }, query: { target } }) };
    } catch (error) {
      model.branch = { error: errorText(error) };
    }
    update(model);
  }

  function setBase(model: TagContentsView, base: TagRevision, files?: TagFiles) {
    model.comparison = {
      base,
      commits: { items: [], nextSkip: 0 },
      files: files ? { items: [...files.items], nextSkip: files.nextSkip } : { items: [], nextSkip: 0 },
      ...(files ? { relation: files.comparison } : {}),
    };
  }

  let selection: object | undefined;
  async function chooseBase(ref: string) {
    const model = shown();
    if (!model || !targetOf(model)) return;
    const token = (selection = {});
    model.selected = ref;
    model.comparison = undefined;
    model.baseError = undefined;
    update(model);
    if (!ref) return;
    try {
      const base = await request('GET /api/activity/:id/tag/base', { params: { id: model.id }, query: { ref } });
      if (model !== view || selection !== token) return;
      setBase(model, base);
    } catch (error) {
      if (model !== view || selection !== token) return;
      model.baseError = errorText(error);
      update(model);
      return;
    }
    await Promise.all([loadCommits(model), loadFiles(model)]);
  }

  return {
    shown,
    clear() {
      view = undefined;
    },
    actions: {
      'load-tag-contents': async () => {
        const id = ui.eventId;
        if (ui.route !== 'event' || !id) return;
        const model: TagContentsView = (view = { id, snapshot: { busy: true }, selected: '' });
        update(model);
        try {
          const value = await request('GET /api/activity/:id/tag', { params: { id } });
          model.snapshot = { value };
          if ('suggested' in value && value.suggested) {
            const { name, files } = value.suggested;
            model.selected = name;
            setBase(model, { name, commit: files.comparison.base }, files);
          }
        } catch (error) {
          model.snapshot = { error: errorText(error) };
        }
        update(model);
        if (model === shown()) {
          void loadBranch(model);
          void loadCommits(model);
        }
      },
      'choose-tag-base': async element => {
        if (element instanceof HTMLSelectElement) await chooseBase(element.value);
      },
      'retry-tag-base': async () => {
        const model = shown();
        if (model) await chooseBase(model.selected);
      },
      'more-tag-commits': async () => {
        const model = shown();
        if (model) await loadCommits(model);
      },
      'more-tag-files': async () => {
        const model = shown();
        if (model) await loadFiles(model);
      },
      'load-tag-branch': async () => {
        const model = shown();
        if (model) await loadBranch(model);
      },
    } satisfies Actions<
      'load-tag-contents' | 'choose-tag-base' | 'retry-tag-base' | 'more-tag-commits' | 'more-tag-files' | 'load-tag-branch'
    >,
  };
}
