import type { EventData } from '../../src/activity.ts';
import type { TagBranch, TagContents } from '../../src/contract.ts';
import { objectId } from '../azure-tag-records.ts';
import { conflict, invalid, isAppError, notFound } from '../errors.ts';
import type { Handlers } from '../http.ts';
import type { AppContext } from './context.ts';

const tagPrefix = 'refs/tags/';
const stableVersion = /^((?:.*[^\d.])?)(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Search only the same naming prefix and major/minor line. */
function suggestedBase(target: string, names: string[]) {
  const version = stableVersion.exec(target);
  if (!version) return;
  const patch = BigInt(version[4]!);
  let best: bigint | undefined;
  let suggestion: string | undefined;
  for (const name of names) {
    const candidate = stableVersion.exec(name);
    if (!candidate || candidate.slice(1, 4).some((part, index) => part !== version[index + 1])) continue;
    const number = BigInt(candidate[4]!);
    if (number >= patch) continue;
    if (best === undefined || number > best) {
      best = number;
      suggestion = name;
    }
  }
  return suggestion;
}

function recordedObject(data: EventData) {
  const object = data.change === 'deleted' ? data.oldObjectId : data.newObjectId;
  return objectId(object) ?? objectId(data.objectId);
}

function requiredId(query: URLSearchParams, key: 'target' | 'base') {
  const id = objectId(query.get(key));
  if (!id) throw invalid(`Choose a valid ${key} commit.`);
  return id;
}

function pageOffset(query: URLSearchParams) {
  const skip = Number(query.get('skip') ?? 0);
  if (!Number.isSafeInteger(skip) || skip < 0 || skip > Number.MAX_SAFE_INTEGER - 100) throw invalid('Invalid page offset.');
  return skip;
}

/** Tag metadata, comparisons, and each list are requested explicitly from the tag's Activity detail. */
export function tagContentsRoutes({ store, provider, demo }: Pick<AppContext, 'store' | 'provider' | 'demo'>) {
  function tagEvent(id: string) {
    const event = store.getEvent(id);
    const data = event?.data;
    if (event?.kind !== 'tag' || !data?.name?.startsWith(tagPrefix)) throw notFound('Tag activity not found.');
    const repo = store.getEnabledRepo(event.repoId);
    return { data, repo, name: data.name };
  }

  function refCommit(repo: ReturnType<typeof tagEvent>['repo'], name: string, object: string, peeled?: string) {
    const ref = store.getEntity(repo.id, 'ref', name);
    const cached = objectId(ref?.objectId) === object ? objectId(ref?.peeledObjectId) : undefined;
    return provider.tagCommit(repo, peeled ?? cached ?? object);
  }

  function resolveTarget({ data, repo, name }: ReturnType<typeof tagEvent>) {
    const object = recordedObject(data);
    if (!object) return { unavailable: 'This activity has no recorded tag revision.' };
    return refCommit(repo, name, object, objectId(data.peeledObjectId));
  }

  async function pinnedTarget(id: string, query: URLSearchParams) {
    const entry = tagEvent(id);
    const target = requiredId(query, 'target');
    const revision = await resolveTarget(entry);
    if ('unavailable' in revision) throw notFound(revision.unavailable);
    if (revision.commit !== target) throw conflict('The recorded tag revision could not be confirmed. Reload tag contents.');
    return { ...entry, target };
  }

  async function resolveBase(repo: ReturnType<typeof tagEvent>['repo'], ref: string) {
    const entry = store.getEntity(repo.id, 'ref', ref);
    const object = objectId(entry?.objectId);
    if (!ref.startsWith(tagPrefix) || entry?.active !== true || !object) throw notFound('The comparison tag is no longer available.');
    const revision = await refCommit(repo, ref, object);
    if ('unavailable' in revision) throw notFound(revision.unavailable);
    return revision.commit;
  }

  return {
    'GET /api/activity/:id/tag': async ({ params: { id } }): Promise<TagContents> => {
      const entry = tagEvent(id);
      if (demo) return { unavailable: 'Demo tags do not have an Azure DevOps snapshot.' };
      const revision = await resolveTarget(entry);
      if ('unavailable' in revision) return revision;
      const { name, repo } = entry;
      const bases = store
        .listEntities(repo.id, 'ref')
        .filter(ref => ref.id.startsWith(tagPrefix) && ref.id !== name && ref.data.active === true && objectId(ref.data.objectId))
        .map(ref => ref.id)
        .sort();
      const candidate = suggestedBase(name, bases);
      const snapshot: TagContents = { target: { name, commit: revision.commit }, bases, suggested: null };
      if (!candidate) return snapshot;
      try {
        const base = await resolveBase(repo, candidate);
        const files = await provider.tagFiles(repo, base, revision.commit, 0);
        if (files.comparison.common === base && base !== revision.commit) snapshot.suggested = { name: candidate, files };
      } catch (error) {
        // A failed suggestion should still leave the exact snapshot and the manual base picker available.
        if (!isAppError(error)) throw error;
      }
      return snapshot;
    },
    'GET /api/activity/:id/tag/base': async ({ params: { id }, query }) => {
      const { repo } = tagEvent(id);
      const name = query.get('ref');
      if (!name?.startsWith(tagPrefix)) throw invalid('Choose a comparison tag.');
      return { name, commit: await resolveBase(repo, name) };
    },
    'GET /api/activity/:id/tag/files': async ({ params: { id }, query }) => {
      const skip = pageOffset(query);
      const base = requiredId(query, 'base');
      const { repo, target } = await pinnedTarget(id, query);
      return await provider.tagFiles(repo, base, target, skip);
    },
    'GET /api/activity/:id/tag/commits': async ({ params: { id }, query }) => {
      const skip = pageOffset(query);
      const base = requiredId(query, 'base');
      const { repo, target } = await pinnedTarget(id, query);
      return await provider.tagCommits(repo, base, target, skip);
    },
    'GET /api/activity/:id/tag/branch': async ({ params: { id }, query }): Promise<TagBranch> => {
      const { repo, target } = await pinnedTarget(id, query);
      const current = provider.repositoryInfo
        ? await provider.repositoryInfo(repo, { fresh: true })
        : await provider.resolveRepository({
            organization: repo.organization,
            project: repo.projectId || repo.project,
            repoName: repo.azureId,
          });
      if (current.azureId.toLowerCase() !== repo.azureId.toLowerCase()) throw conflict('Azure DevOps returned a different repository.');
      const name = current.defaultBranch;
      if (!name) return { unavailable: 'Azure DevOps has no configured default branch.' };
      const base = await provider.tagBranchTip(repo, name);
      if (!base) return { unavailable: 'The default branch could not be resolved.' };
      const { comparison } = await provider.tagFiles(repo, base, target, 0, 1);
      return { name, comparison };
    },
  } satisfies Partial<Handlers>;
}
