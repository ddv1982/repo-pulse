import { normalizeOrganization, parseRemote, repositoryKey } from './repositories.ts';
import { safeAzureUrl } from '../src/events.ts';
import { cliError } from './azure-cli.ts';
import { azureRead, type AzureArea, type AzureRead, type AzureResource } from './azure-reads.ts';
import { isRecord, readRecord, recordId, unreadableField } from './azure-records.ts';
import { objectId, tagFilesOf } from './azure-tag-records.ts';
import { isAppError } from './errors.ts';
import type {
  AzureRepo,
  AzureStream,
  AzureStreamRecord,
  AzureBuild,
  AzurePullRequest,
  UnreadableRecords,
  PageCursor,
  ConnectionStatus,
  PullRequestReview,
  PushCommit,
  TagPage,
} from '../src/contract.ts';

/**
 * `restarted` marks a first page read in place of the saved cursor's page. `unreadable` counts the records left out
 * of `items` because a field they need is missing or malformed; it is absent when there were none. `unreadableIds`
 * names the pull requests and builds among them whose ID could still be read, with the field each could not be read
 * for, so sync knows Azure listed them.
 */
export type AzurePage<T = AzureStreamRecord> = {
  items: T[];
  nextCursor: PageCursor | null;
  restarted?: boolean;
  unreadable?: UnreadableRecords;
  unreadableIds?: { id: string; field: string }[];
};
/** One page of a stream, as sync and history import read it. */
export type StreamRead = (repo: AzureRepo, stream: AzureStream, options?: ReadOptions) => Promise<AzurePage>;
export type ReadOptions = { since?: string; until?: string; cursor?: PageCursor | null };
export type CheckoutPull = {
  id: number;
  source: string;
  target: string;
  sourceId: string;
  targetId: string;
  head?: string;
  result?: string | undefined;
  strategy?: string;
  url: string;
};
/** A completed PR from the source branch whose fields checkout uses cannot be read, named by the first such field. */
export type UnreadableCheckoutPull = { unreadable: string };

export type ResolvedRepository = {
  id: string;
  organization: string;
  project: string;
  projectId: string;
  azureId: string;
  name: string;
  webUrl: string;
  defaultBranch: string | null;
  disabled: false;
};
export type RepositoryInput = { organization: string; project: string; repoName?: string; name?: string };
/** The Azure queue the client reads through (see createAzureCli): az commands with `run`, REST reads with `read`. */
export type AzureClientCli = { run: (args: string[]) => Promise<unknown>; read: (request: AzureRead) => Promise<unknown> };
/** The provider contract. Sync and history import type their provider as the subset of it they call. */
export type AzureProvider = ReturnType<typeof createAzureClient>;

const RESOLVED = new Set(['fixed', 'wontFix', 'closed', 'byDesign']);
export function reviewOf(threads: unknown, evaluations: unknown): PullRequestReview {
  if (!Array.isArray(threads) || !Array.isArray(evaluations))
    throw cliError('INVALID_RESPONSE', 'Azure returned no pull request review data.');
  const discussion = threads.filter(thread => !thread?.isDeleted && !thread?.properties?.CodeReviewThreadType);
  const resolved = discussion.filter(thread => RESOLVED.has(thread.status)).length;
  return {
    threads: { open: discussion.length - resolved, resolved },
    policies: evaluations
      .filter(item => item?.configuration?.isEnabled !== false && !item?.configuration?.isDeleted)
      .map(item => ({
        name: String(item.configuration?.type?.displayName || 'Policy'),
        status: String(item.status || 'unknown'),
        blocking: Boolean(item.configuration?.isBlocking),
      })),
  };
}

const PAGE = 100;
const IMMUTABLE_TTL_MS = 60 * 60_000;
const iso = (value: string | undefined) => {
  if (!value) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid sync date');
  return date.toISOString();
};
const bucket = (value: string | undefined, round: 'floor' | 'ceil') =>
  // A non-empty value always yields a date string (or throws).
  value ? new Date(Math[round](new Date(iso(value) as string).getTime() / 300_000) * 300_000).toISOString() : undefined;

/**
 * The records of one list response as `read` reads them. The rest are counted with the fields `field` names, so
 * a record Azure returns in a changed shape is reported instead of failing the page or disappearing; `idOf` names
 * those whose ID can still be read. A skip-paged read counts every record Azure returned, so a page with unreadable
 * records still pages on.
 */
function pageOf<T>(
  response: unknown,
  read: (value: unknown) => T | undefined,
  field: (value: unknown) => string | null,
  { skip = 0, mode, idOf }: { skip?: number; mode?: 'skip' | 'token'; idOf?: (value: unknown) => string | undefined },
): AzurePage<T> {
  const list: unknown = Array.isArray(response) ? response : isRecord(response) ? response.value : undefined;
  if (!Array.isArray(list)) throw cliError('INVALID_RESPONSE', 'Azure CLI did not return an activity list.');
  const token = isRecord(response) ? response.continuation_token || response.continuationToken : undefined;
  const continuation = typeof token === 'string' || typeof token === 'number' ? String(token) : null;
  if (mode !== 'skip' && token && continuation === null)
    throw cliError('INVALID_RESPONSE', 'Azure CLI returned an invalid continuation token.');
  const items: T[] = [];
  const fields: Set<string> = new Set();
  const unreadableIds: { id: string; field: string }[] = [];
  let skipped = 0;
  for (const item of list) {
    const record = read(item);
    if (record !== undefined) {
      items.push(record);
      continue;
    }
    skipped++;
    const fault = field(item) ?? 'record';
    fields.add(fault);
    const id = idOf?.(item);
    if (id !== undefined) unreadableIds.push({ id, field: fault });
  }
  return {
    items,
    nextCursor:
      mode === 'skip' ? (list.length === PAGE ? { skip: skip + PAGE } : null) : token && continuation ? { token: continuation } : null,
    ...(skipped ? { unreadable: { count: skipped, fields: [...fields] } } : {}),
    ...(unreadableIds.length ? { unreadableIds } : {}),
  };
}
/** Pages whose items the caller checks itself. */
const everyItem = (value: unknown) => value;
const noField = () => null;
/** A field of a response that is not an object reads as absent. */
const fieldOf = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);
const textOf = (value: unknown) => (typeof value === 'string' ? value : undefined);
/** The text at `path` below `value`: undefined when a step is absent, null when a step or the text has another type. */
function textAt(value: unknown, path: readonly string[]): string | undefined | null {
  let current = value;
  for (const key of path) {
    if (current === undefined || current === null) return undefined;
    if (!isRecord(current)) return null;
    current = current[key];
  }
  if (current === undefined || current === null) return undefined;
  return typeof current === 'string' ? current : null;
}
/**
 * A completed PR from `source` within this repository as checkout advice reads it, or undefined for a PR of another
 * status, source or repository. It reads only the fields checkout uses, so a field only the activity stream reads
 * cannot hide a candidate. A candidate whose ID, target, head, merge result or strategy cannot be read may be another
 * target, so it is returned as unreadable rather than left out.
 */
function checkoutPullOf(repo: AzureRepo, source: string, pr: unknown): CheckoutPull | UnreadableCheckoutPull | undefined {
  const targetId = fieldOf(fieldOf(pr, 'repository'), 'id');
  const fork = fieldOf(pr, 'forkSource');
  const sourceId = fork ? fieldOf(fieldOf(fork, 'repository'), 'id') : targetId;
  if (
    fieldOf(pr, 'status') !== 'completed' ||
    fieldOf(pr, 'sourceRefName') !== source ||
    typeof targetId !== 'string' ||
    typeof sourceId !== 'string' ||
    targetId.toLowerCase() !== repo.azureId.toLowerCase() ||
    sourceId.toLowerCase() !== repo.azureId.toLowerCase()
  )
    return undefined;
  const id = fieldOf(pr, 'pullRequestId');
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return { unreadable: 'pullRequestId' };
  const target = textAt(pr, ['targetRefName']);
  if (typeof target !== 'string') return { unreadable: 'targetRefName' };
  const head = textAt(pr, ['lastMergeSourceCommit', 'commitId']);
  const result = textAt(pr, ['lastMergeCommit', 'commitId']);
  const strategy = textAt(pr, ['completionOptions', 'mergeStrategy']);
  if (head === null) return { unreadable: 'lastMergeSourceCommit.commitId' };
  if (result === null) return { unreadable: 'lastMergeCommit.commitId' };
  if (strategy === null) return { unreadable: 'completionOptions.mergeStrategy' };
  return {
    id,
    source,
    target,
    sourceId,
    targetId,
    // A field Azure did not send stays absent.
    ...(head === undefined ? {} : { head }),
    ...(result === undefined ? {} : { result }),
    ...(strategy === undefined ? {} : { strategy }),
    url: safeAzureUrl(fieldOf(fieldOf(fieldOf(pr, '_links'), 'web'), 'href'), `${repo.webUrl}/pullrequest/${encodeURIComponent(id)}`),
  };
}

export function createAzureClient({ cli, now = Date.now }: { cli?: AzureClientCli; now?: () => number } = {}) {
  if (!cli?.run) throw new Error('Azure CLI is required');
  const cache: Map<string, { expires: number; promise: Promise<unknown> }> = new Map();
  function cached(key: string, work: () => Promise<unknown>, ttl = 30_000): Promise<unknown> {
    const found = cache.get(key);
    if (found && found.expires > now()) return found.promise;
    const promise = Promise.resolve().then(work);
    cache.set(key, { expires: now() + ttl, promise });
    promise.catch(() => {
      if (cache.get(key)?.promise === promise) cache.delete(key);
    });
    if (cache.size > 500) {
      const current = now();
      for (const [entry, value] of cache) if (value.expires <= current) cache.delete(entry);
      while (cache.size > 500) cache.delete(cache.keys().next().value ?? '');
    }
    return promise;
  }
  /** A read of this repository's project, and of the repository itself for a Git resource. Absent query values are left out. */
  const invoke = <A extends Exclude<AzureArea, 'location'>>(
    repo: AzureRepo,
    area: A,
    resource: AzureResource<A>,
    query: Record<string, string | number | null | undefined> = {},
    route: AzureRead['route'] = {},
    shared: boolean | number = false,
  ): Promise<unknown> => {
    const request = azureRead(area, resource, {
      organization: normalizeOrganization(repo.organization),
      route: { project: repo.projectId || repo.project, ...route, ...(area === 'git' ? { repositoryId: repo.azureId } : {}) },
      query: Object.fromEntries(
        Object.entries(query).flatMap(([key, value]) => (value === undefined || value === null ? [] : [[key, String(value)]])),
      ),
      // Policy evaluations exist only as a preview API.
      apiVersion: area === 'policy' ? '7.1-preview.1' : '7.1',
    });
    const ttl = typeof shared === 'number' ? shared : shared ? 45_000 : 0;
    return ttl > 0 ? cached(JSON.stringify(request), () => cli.read(request), ttl) : cli.read(request);
  };
  const range = (repo: AzureRepo, base: string, target: string, skip: number, limit = PAGE) =>
    invoke(
      repo,
      'git',
      'commits',
      {
        'searchCriteria.$top': limit,
        'searchCriteria.$skip': skip,
        'searchCriteria.compareVersion.version': target,
        'searchCriteria.compareVersion.versionType': 'commit',
        'searchCriteria.itemVersion.version': base,
        'searchCriteria.itemVersion.versionType': 'commit',
      },
      {},
      IMMUTABLE_TTL_MS,
    );
  return {
    /** Resolve immutable object IDs without reading the current value of a historical tag name. */
    async tagCommit(repo: AzureRepo, object: string): Promise<{ commit: string } | { unavailable: string }> {
      let candidate = object;
      const visited = new Set<string>();
      while (visited.size < 8 && !visited.has(candidate)) {
        visited.add(candidate);
        try {
          const commit = await invoke(repo, 'git', 'commits', { changeCount: 0 }, { commitId: candidate }, IMMUTABLE_TTL_MS);
          if (objectId(fieldOf(commit, 'commitId')) !== candidate)
            throw cliError('INVALID_RESPONSE', 'Azure returned a different commit than requested.');
          return { commit: candidate };
        } catch (error) {
          if (!isAppError(error, 'not-found')) throw error;
        }
        let tag;
        try {
          tag = await invoke(repo, 'git', 'annotatedtags', {}, { objectId: candidate }, IMMUTABLE_TTL_MS);
        } catch (error) {
          if (!isAppError(error, 'not-found')) throw error;
          return { unavailable: 'The recorded Git object is unavailable in Azure DevOps or does not point to a commit.' };
        }
        const tagged = fieldOf(tag, 'taggedObject');
        const type = fieldOf(tagged, 'objectType');
        const next = objectId(fieldOf(tagged, 'objectId'));
        if (objectId(fieldOf(tag, 'objectId')) !== candidate || !next || typeof type !== 'string')
          throw cliError('INVALID_RESPONSE', 'Azure returned an invalid annotated tag.');
        if (type.toLowerCase() === 'commit') return { commit: next };
        if (type.toLowerCase() !== 'tag') return { unavailable: 'The recorded tag points to a Git object other than a commit.' };
        candidate = next;
      }
      return { unavailable: 'The recorded tag could not be resolved to a commit.' };
    },
    async tagBranchTip(repo: AzureRepo, ref: string) {
      const raw = await invoke(repo, 'git', 'refs', { filter: ref.slice('refs/'.length) });
      const page = pageOf(raw, everyItem, noField, { mode: 'token' });
      return objectId(
        fieldOf(
          page.items.find(item => fieldOf(item, 'name') === ref),
          'objectId',
        ),
      );
    },
    async tagFiles(repo: AzureRepo, base: string, target: string, skip: number, limit = PAGE) {
      if (base === target) return { comparison: { base, target, common: base, ahead: 0, behind: 0 }, items: [], nextSkip: null };
      const raw = await invoke(
        repo,
        'git',
        'diffs',
        {
          baseVersion: base,
          baseVersionType: 'commit',
          targetVersion: target,
          targetVersionType: 'commit',
          diffCommonCommit: 'false',
          $top: limit,
          $skip: skip,
        },
        {},
        IMMUTABLE_TTL_MS,
      );
      return tagFilesOf(raw, base, target, skip);
    },
    async tagCommits(repo: AzureRepo, base: string, target: string, skip: number): Promise<TagPage<PushCommit>> {
      if (base === target) return { items: [], nextSkip: null };
      const page = pageOf(await range(repo, base, target, skip), everyItem, noField, { mode: 'skip', skip });
      const items = page.items.map(item => {
        const commitId = objectId(fieldOf(item, 'commitId'));
        if (!commitId) throw cliError('INVALID_RESPONSE', 'Azure returned an invalid commit in the comparison.');
        const comment = textOf(fieldOf(item, 'comment'));
        return { commitId, ...(comment !== undefined ? { comment } : {}) };
      });
      return { items, nextSkip: page.nextCursor?.skip ?? null };
    },
    async checkConnection(organization?: string, repository?: AzureRepo): Promise<ConnectionStatus> {
      const result: ConnectionStatus = {
        available: true,
        signedIn: false,
        message:
          'Azure CLI and the DevOps extension are already installed. Existing CLI credentials will be used when you add a repository.',
      };
      try {
        // account show reads local account metadata only; it never acquires, prints or returns a token.
        const versionPromise = cached('cli-version', () => cli.run(['version']), 300_000);
        const accountPromise = Promise.resolve()
          .then(() => cli.run(['account', 'show']))
          .catch(() => undefined);
        const [version, account] = await Promise.all([versionPromise, accountPromise]);
        result.version = textOf(fieldOf(version, 'azure-cli'));
        const name = textOf(fieldOf(fieldOf(account, 'user'), 'name'))?.trim();
        if (name) {
          result.signedIn = true;
          result.account = { name };
          result.message = 'Existing Azure CLI sign-in detected. No additional setup is needed; choose repositories to watch.';
        }
        const bundledExt = textOf(fieldOf(fieldOf(version, 'extensions'), 'azure-devops'));
        if (bundledExt) {
          result.extension = bundledExt;
        } else {
          const extension = await cached('cli-extension', () => cli.run(['extension', 'show', '--name', 'azure-devops']), 300_000);
          result.extension = textOf(fieldOf(extension, 'version'));
        }
        if (repository || organization) {
          const org = normalizeOrganization(repository?.organization ?? organization);
          const verify = async () => {
            const data = await cli.run(
              repository
                ? [
                    'repos',
                    'show',
                    '--repository',
                    repository.azureId,
                    '--project',
                    repository.projectId || repository.project,
                    '--organization',
                    org,
                    '--detect',
                    'false',
                  ]
                : ['devops', 'project', 'list', '--organization', org, '--top', '1', '--detect', 'false'],
            );
            if (repository && fieldOf(data, 'id') !== repository.azureId)
              throw cliError('INVALID_RESPONSE', 'Azure CLI did not verify the watched repository.');
            // Activity reads use the Azure CLI's Entra token, which the extension's own credentials do not prove.
            if (repository) await invoke(repository, 'git', 'refs', { filter: 'heads/', $top: 1 });
            return new Date(now()).toISOString();
          };
          try {
            // The cache holds what verify() returned, which is always the time as a string.
            const checkedAt = repository ? await verify() : String(await cached(`connection:${org}`, verify, 120_000));
            result.access = { status: 'ok', checkedAt };
            if (!repository) {
              result.capabilities = { organizationRead: true };
              result.message = 'Existing Azure CLI access works for this organization.';
            }
          } catch (caught) {
            // Caught values are untyped; CLI failures are errors that may carry a code.
            const error = caught as { code?: string; message: string };
            result.access = {
              status: 'failed',
              checkedAt: new Date(now()).toISOString(),
              code: error.code || 'CLI_ERROR',
              message: error.message,
            };
          }
        }
        return result;
      } catch (caught) {
        const error = caught as { code?: string; message: string };
        return { ...result, available: false, code: error.code || 'CLI_ERROR', message: error.message };
      }
    },
    /** Reads repository metadata (including default branch) over REST without spawning az. */
    async repositoryInfo(repo: AzureRepo, { fresh = false }: { fresh?: boolean } = {}): Promise<ResolvedRepository> {
      const organization = normalizeOrganization(repo.organization);
      const raw = await invoke(repo, 'git', 'repository', {}, {}, fresh ? false : 300_000);
      const id = textOf(fieldOf(raw, 'id')),
        resolved = textOf(fieldOf(raw, 'name')),
        projectName = textOf(fieldOf(fieldOf(raw, 'project'), 'name')),
        projectId = textOf(fieldOf(fieldOf(raw, 'project'), 'id'));
      if (!id || !resolved || !projectName || projectId === undefined)
        throw cliError('INVALID_RESPONSE', 'Azure DevOps did not return repository metadata.');
      const defaultBranch = textOf(fieldOf(raw, 'defaultBranch'));
      return {
        id: repositoryKey(organization, id),
        organization,
        project: projectName,
        projectId,
        azureId: id,
        name: resolved,
        webUrl: `${organization}/${encodeURIComponent(projectName)}/_git/${encodeURIComponent(resolved)}`,
        defaultBranch: defaultBranch?.startsWith('refs/heads/') && defaultBranch.length > 'refs/heads/'.length ? defaultBranch : null,
        disabled: false,
      };
    },
    async resolveRepository(input: string | RepositoryInput): Promise<ResolvedRepository> {
      const parsed = typeof input === 'string' ? parseRemote(input) : input;
      const organization = normalizeOrganization(parsed.organization);
      const project = parsed.project,
        name = parsed.repoName || parsed.name;
      if (typeof project !== 'string' || typeof name !== 'string' || !project || !name || /^[-@]/.test(project) || /^[-@]/.test(name))
        throw new Error('Choose a valid Azure repository.');
      const raw = await cli.run([
        'repos',
        'show',
        '--repository',
        name,
        '--project',
        project,
        '--organization',
        organization,
        '--detect',
        'false',
      ]);
      const id = textOf(fieldOf(raw, 'id')),
        resolved = textOf(fieldOf(raw, 'name')),
        projectName = textOf(fieldOf(fieldOf(raw, 'project'), 'name')),
        projectId = textOf(fieldOf(fieldOf(raw, 'project'), 'id'));
      if (!id || !resolved || !projectName || projectId === undefined)
        throw cliError('INVALID_RESPONSE', 'Azure CLI did not resolve this repository.');
      const defaultBranch = textOf(fieldOf(raw, 'defaultBranch'));
      return {
        id: repositoryKey(organization, id),
        organization,
        project: projectName,
        projectId,
        azureId: id,
        name: resolved,
        webUrl: `${organization}/${encodeURIComponent(projectName)}/_git/${encodeURIComponent(resolved)}`,
        defaultBranch: defaultBranch?.startsWith('refs/heads/') && defaultBranch.length > 'refs/heads/'.length ? defaultBranch : null,
        disabled: false,
      };
    },
    async read(repo: AzureRepo, stream: AzureStream, { since, until, cursor }: ReadOptions = {}): Promise<AzurePage> {
      const skip = Number(cursor?.skip || 0);
      if (!Number.isSafeInteger(skip) || skip < 0) throw new Error('Invalid page cursor');
      const pageOfStream = (response: unknown, options: { skip?: number; mode?: 'skip' | 'token' }) =>
        pageOf(
          response,
          (value): AzureStreamRecord | undefined => readRecord(stream, value),
          value => unreadableField(stream, value),
          { ...options, idOf: value => recordId(stream, value) },
        );
      let response: unknown,
        mode: 'skip' | 'token' = 'token';
      switch (stream) {
        case 'pushes':
          response = await invoke(repo, 'git', 'pushes', {
            $top: PAGE,
            $skip: skip,
            'searchCriteria.fromDate': iso(since),
            'searchCriteria.toDate': iso(until),
            'searchCriteria.includeRefUpdates': 'true',
          });
          mode = 'skip';
          break;
        case 'refs': {
          // A token saved by the branch-only query used before tags pages a different list, so that snapshot restarts.
          response = await invoke(repo, 'git', 'refs', {
            peelTags: 'true',
            $top: 1000,
            continuationToken: cursor?.allRefs ? cursor.token : undefined,
          });
          const page = pageOfStream(response, { skip, mode });
          if (page.nextCursor) page.nextCursor.allRefs = true;
          if (cursor?.token && !cursor.allRefs) page.restarted = true;
          return page;
        }
        case 'prs':
          response = await invoke(repo, 'git', 'pullrequests', {
            $top: PAGE,
            $skip: skip,
            'searchCriteria.status': 'active',
            'searchCriteria.repositoryId': repo.azureId,
          });
          mode = 'skip';
          break;
        case 'closedPrs':
          response = await invoke(repo, 'git', 'pullrequests', {
            $top: PAGE,
            $skip: skip,
            'searchCriteria.status': 'all',
            'searchCriteria.repositoryId': repo.azureId,
            'searchCriteria.queryTimeRangeType': 'closed',
            'searchCriteria.minTime': iso(since),
            'searchCriteria.maxTime': iso(until),
          });
          mode = 'skip';
          break;
        case 'builds': {
          // Coarse overlapping windows coalesce same-repository reads without project-wide history scans.
          const from = cursor?.from || bucket(since, 'floor'),
            to = cursor?.to || bucket(until, 'ceil');
          response = await invoke(
            repo,
            'build',
            'builds',
            {
              $top: PAGE,
              continuationToken: cursor?.token,
              minTime: from,
              maxTime: to,
              repositoryId: repo.azureId,
              repositoryType: 'TfsGit',
              queryOrder: 'queueTimeDescending',
            },
            {},
            true,
          );
          const page = pageOfStream(response, { skip, mode });
          if (page.nextCursor) Object.assign(page.nextCursor, { from, to });
          return page;
        }
        case 'activeBuilds':
          response = await invoke(
            repo,
            'build',
            'builds',
            {
              $top: PAGE,
              continuationToken: cursor?.token,
              statusFilter: 'notStarted,inProgress,cancelling,postponed',
              repositoryId: repo.azureId,
              repositoryType: 'TfsGit',
              queryOrder: 'queueTimeDescending',
            },
            {},
            true,
          );
          break;
        default:
          throw new Error('Unknown Azure activity stream');
      }
      return pageOfStream(response, { skip, mode });
    },
    /** A next cursor means Azure has more of the requested builds than this page holds. */
    async buildsById(repo: AzureRepo, ids: string[]): Promise<AzurePage<AzureBuild>> {
      if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => !/^\d+$/.test(String(id)))) throw new Error('Invalid build IDs');
      if (!ids.length) return { items: [], nextCursor: null };
      const raw = await invoke(repo, 'build', 'builds', { buildIds: ids.join(',') }, {}, true);
      return pageOf(
        raw,
        value => readRecord('builds', value),
        value => unreadableField('builds', value),
        {
          skip: 0,
          mode: 'token',
          idOf: value => recordId('builds', value),
        },
      );
    },
    async completedCheckoutPulls(this: void, repo: AzureRepo, source: string): Promise<(CheckoutPull | UnreadableCheckoutPull)[]> {
      // A source ref with control characters cannot name a checkout branch.
      // oxlint-disable-next-line no-control-regex
      if (typeof source !== 'string' || !/^refs\/heads\/[^\s\x00-\x1f]+$/.test(source) || source.length > 1024) return [];
      const response = await invoke(
        repo,
        'git',
        'pullrequests',
        {
          $top: 20,
          'searchCriteria.status': 'completed',
          'searchCriteria.repositoryId': repo.azureId,
          'searchCriteria.sourceRepositoryId': repo.azureId,
          'searchCriteria.sourceRefName': source,
        },
        {},
        true,
      );
      return pageOf(response, everyItem, noField, {}).items.flatMap(pr => checkoutPullOf(repo, source, pr) ?? []);
    },
    /**
     * Throws UNREADABLE_RECORD, with the field that is missing or malformed, for a pull request that cannot be read,
     * including one whose ID or repository cannot be read; `anonymous` is set when its ID cannot be read. An answer that is not an object, or whose readable ID names
     * another pull request, is INVALID_RESPONSE, and one whose readable repository is another is WRONG_REPOSITORY.
     */
    async pullRequest(repo: AzureRepo, id: string | number): Promise<AzurePullRequest> {
      if (!/^\d+$/.test(String(id))) throw new Error('Invalid PR ID');
      const raw = await invoke(repo, 'git', 'pullrequests', {}, { pullRequestId: String(id) });
      const prId = recordId('prs', raw);
      if (!isRecord(raw) || (prId !== undefined && prId !== String(id)))
        throw cliError('INVALID_RESPONSE', 'Azure CLI did not return the requested repository pull request.');
      const repositoryId = textOf(fieldOf(fieldOf(raw, 'repository'), 'id'))?.trim();
      // A PR that now belongs to another repository, for example after a move, cannot be read for this one.
      if (repositoryId && repositoryId.toLowerCase() !== repo.azureId?.toLowerCase())
        throw cliError('WRONG_REPOSITORY', 'Azure returned this pull request for a different repository.');
      const unreadable = unreadableField('prs', raw) ?? (repositoryId ? null : 'repository.id');
      const record = readRecord('prs', raw);
      if (unreadable !== null || record === undefined) {
        const field = unreadable ?? 'record';
        // `anonymous` marks an answer whose own ID cannot be read, so it cannot be told apart from another PR's.
        throw Object.assign(
          cliError('UNREADABLE_RECORD', `Azure returned pull request ${String(id)} without a readable value for ${field}.`),
          { field, ...(prId === undefined ? { anonymous: true } : {}) },
        );
      }
      return record;
    },
    /**
     * One page of commits reachable from the old tip but not from the new one. Empty means the old tip
     * is an ancestor of the new one (a fast-forward); anything else means the update dropped history.
     */
    async droppedCommits(repo: AzureRepo, oldSha: string, newSha: string, limit = PAGE): Promise<AzurePage<unknown>> {
      if (![oldSha, newSha].every(sha => typeof sha === 'string' && /^[0-9a-f]{40}$/i.test(sha)))
        throw cliError('INVALID_QUERY', 'Commit queries require at most 100 complete commit IDs.');
      const old = oldSha.toLowerCase(),
        current = newSha.toLowerCase();
      if (/^0+$/.test(old) || /^0+$/.test(current) || old === current) return { items: [], nextCursor: null };
      // Azure walks from compareVersion until itemVersion, so the old tip is compared against the new one.
      const raw = await range(repo, current, old, 0, limit);
      const page = pageOf(raw, everyItem, noField, { mode: 'skip' });
      if (
        page.items.some(item => {
          const commitId = fieldOf(item, 'commitId');
          return typeof commitId !== 'string' || !/^[0-9a-f]{40}$/i.test(commitId);
        })
      )
        throw cliError('INVALID_RESPONSE', 'Azure returned invalid ref-range commit evidence.');
      return page;
    },
    /**
     * One commit's parents and the push that first brought it into the repository (null when Azure names none).
     */
    async commit(repo: AzureRepo, commitId: string): Promise<{ parents: string[]; pushId: number | null }> {
      if (typeof commitId !== 'string' || !/^[0-9a-f]{40}$/i.test(commitId))
        throw cliError('INVALID_QUERY', 'A commit read requires a complete commit ID.');
      const raw = await invoke(repo, 'git', 'commits', { changeCount: 0 }, { commitId: commitId.toLowerCase() }, IMMUTABLE_TTL_MS);
      const parents: unknown = fieldOf(raw, 'parents');
      const ids = Array.isArray(parents) ? parents.filter(parent => typeof parent === 'string' && /^[0-9a-f]{40}$/i.test(parent)) : [];
      if (!Array.isArray(parents) || ids.length !== parents.length) throw cliError('INVALID_RESPONSE', 'Azure returned an invalid commit.');
      const pushId = fieldOf(fieldOf(raw, 'push'), 'pushId');
      return {
        parents: ids.map(parent => String(parent).toLowerCase()),
        pushId: typeof pushId === 'number' && Number.isSafeInteger(pushId) ? pushId : null,
      };
    },
    /**
     * Read when a PR detail asks for it, never by polling: one read for discussion threads, one for policy evaluations.
     */
    async prReview(repo: AzureRepo, pullRequestId: string | number): Promise<PullRequestReview> {
      const id = String(pullRequestId);
      if (!/^\d+$/.test(id) || !repo.projectId) throw cliError('INVALID_QUERY', 'Invalid pull request.');
      const [threads, evaluations] = await Promise.all([
        invoke(repo, 'git', 'pullrequestthreads', {}, { pullRequestId: id }),
        invoke(repo, 'policy', 'evaluations', {
          artifactId: `vstfs:///CodeReview/CodeReviewId/${repo.projectId}/${id}`,
          includeNotApplicable: 'true',
        }),
      ]);
      return reviewOf(fieldOf(threads, 'value'), fieldOf(evaluations, 'value'));
    },
    async pushCommits(repo: AzureRepo, pushId: string | number, cursor: PageCursor = {}): Promise<AzurePage<Record<string, unknown>>> {
      if (!/^\d+$/.test(String(pushId))) throw new Error('Invalid push ID');
      const skip = Number(cursor?.skip || 0);
      if (!Number.isSafeInteger(skip) || skip < 0) throw new Error('Invalid page cursor');
      const raw = await invoke(repo, 'git', 'commits', { pushId, top: PAGE, skip }, {}, IMMUTABLE_TTL_MS);
      // A commit that is not an object has nothing to show, so it is left out.
      return pageOf(
        raw,
        value => (isRecord(value) ? value : undefined),
        () => 'record',
        { skip, mode: 'skip' },
      );
    },
  };
}
