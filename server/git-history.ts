import { branchName } from '../src/events.ts';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { GitRunner } from './git.ts';
import { activityStatusId } from '../src/activity-text.ts';
import type { GitGraphScope, GitHistoryPage, GraphRef } from '../src/contract.ts';
import type { ActivityEvent } from '../src/activity.ts';
import { conflict, invalid } from './errors.ts';

const fullId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const pageSize = 50;

const readOnlyGit = (run: GitRunner, path: string) => (args: string[], input?: string, maxBuffer?: number, signal?: AbortSignal) =>
  run(path, args, {
    guard: { GIT_ALLOW_PROTOCOL: '' },
    ...(input === undefined ? {} : { input }),
    ...(maxBuffer === undefined ? {} : { maxBuffer }),
    ...(signal ? { signal } : {}),
  });

async function readGraphRefs(run: ReturnType<typeof readOnlyGit>, defaultBranch: string | null | undefined, scope: GitGraphScope) {
  const [head, refs, shallow] = await Promise.all([
    run(['rev-parse', '--verify', '--quiet', 'HEAD']).then(
      value => value.trim(),
      error => {
        if (error.code === 1) return '';
        throw error;
      },
    ),
    run([
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(*objectname)%00%(objecttype)%00%(*objecttype)%00%(HEAD)%00%(upstream)%00%(upstream:remotename)%00%(symref)',
      'refs/heads',
      'refs/remotes',
      'refs/tags',
    ]),
    run(['rev-parse', '--is-shallow-repository']),
  ]);
  const boundary = shallow.trim() === 'true' ? await shallowBoundary(run) : '';
  const snapshot = createHash('sha256')
    .update(JSON.stringify([head, refs, shallow, boundary, defaultBranch, scope]))
    .digest('hex');
  return { head, refs, shallow, snapshot };
}

async function shallowBoundary(run: ReturnType<typeof readOnlyGit>) {
  const path = (await run(['rev-parse', '--path-format=absolute', '--git-path', 'shallow'])).trimEnd();
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    // An unshallow fetch can remove this file after rev-parse checked for it.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
    throw error;
  }
}

export async function gitHistorySnapshot(run: GitRunner, path: string, defaultBranch: string | null | undefined, scope: GitGraphScope) {
  return { snapshot: (await readGraphRefs(readOnlyGit(run, path), defaultBranch, scope)).snapshot };
}

/**
 * Which labels a switch accepts: the one remote that matches the watched repository, or null when none or several do,
 * and the watched branch names.
 */
export type SwitchableRefs = { remote: string | null; branches: ReadonlySet<string> };

/** The watched branch a switch from this ref would check out, by the same rules the switch applies. */
function switchBranch(
  ref: { name: string; upstream?: string | undefined },
  locals: Map<string, { upstream?: string | undefined }>,
  { remote, branches }: SwitchableRefs,
) {
  if (!remote) return undefined;
  const remotePrefix = `refs/remotes/${remote}/`;
  if (ref.name.startsWith('refs/heads/')) {
    const name = ref.name.slice(11);
    return branches.has(name) && ref.upstream === remotePrefix + name ? name : undefined;
  }
  if (!ref.name.startsWith(remotePrefix)) return undefined;
  const name = ref.name.slice(remotePrefix.length);
  const local = locals.get(name);
  return branches.has(name) && (!local || local.upstream === ref.name) ? name : undefined;
}

const refKind = (name: string): GraphRef['kind'] =>
  name.startsWith('refs/heads/') ? 'local' : name.startsWith('refs/remotes/') ? 'remote' : 'tag';

/** The refs a graph traversal starts from and labels its commits with, and the snapshot that names them. */
export async function readGraphContext(
  run: GitRunner,
  path: string,
  defaultBranch: string | null | undefined,
  switchable: SwitchableRefs = { remote: null, branches: new Set() },
  scope: GitGraphScope = 'checkout',
) {
  const git = readOnlyGit(run, path);
  const { head, refs, shallow, snapshot } = await readGraphRefs(git, defaultBranch, scope);
  const references = refs
    .trimEnd()
    .split('\n')
    .flatMap(line => {
      const [name, object, peeled, type, peeledType, current, upstream, remote, symbolic] = line.split('\0');
      const id = type === 'commit' ? object : peeledType === 'commit' ? peeled : '';
      return name && id && fullId.test(id) ? [{ name, id, current, upstream, remote, symbolic }] : [];
    });
  const current = references.find(ref => ref.current === '*' && ref.id === head);
  const upstream = references.find(ref => ref.name === current?.upstream);
  const remote = current?.remote && current.remote !== '.' ? current.remote : 'origin';
  const remotePrefix = `refs/remotes/${remote}/`;
  const defaultRef = references.find(ref => ref.name === remotePrefix + defaultBranch?.slice(11));
  const remoteHead = references.find(ref => ref.name === remotePrefix + 'HEAD')?.symbolic;
  const base = current && (references.find(ref => ref.name === remoteHead) ?? defaultRef);
  const branchTips = references.filter(ref => scope === 'local' && ref.name.startsWith('refs/heads/')).map(ref => ref.id);
  const tips = [
    ...new Set(
      [head, upstream?.id, base ? base.id : undefined, ...branchTips].filter((id): id is string => Boolean(id && fullId.test(id))),
    ),
  ];

  const locals = new Map(references.filter(ref => ref.name.startsWith('refs/heads/')).map(ref => [ref.name.slice(11), ref]));
  const labels = new Map<string, GraphRef[]>();
  for (const ref of references) {
    if (ref.symbolic) continue;
    const branch = switchBranch(ref, locals, switchable);
    const label: GraphRef = {
      label: ref.name.replace(/^refs\/(heads|remotes|tags)\//, ''),
      fullName: ref.name,
      kind: refKind(ref.name),
      ...(branch ? { branch } : {}),
    };
    const existing = labels.get(ref.id);
    if (existing) existing.push(label);
    else labels.set(ref.id, [label]);
  }
  return {
    git,
    tips,
    labels,
    summary: {
      snapshot,
      head,
      branch: current ? branchName(current.name) : null,
      upstream: upstream?.name.replace(/^refs\/(heads|remotes)\//, '') ?? null,
      upstreamRef: upstream?.name ?? null,
      shallow: shallow.trim() === 'true',
    },
  };
}

export type GraphCommit = Omit<GitHistoryPage['commits'][number], 'refs' | 'activity'>;

/** How many reads of one range may overflow before the rest of it is read without message bodies. */
const MAX_BODY_RETRIES = 16;
/** Git's output limit for one read, unless the caller sets its own. */
const GIT_OUTPUT_LIMIT = 2 * 1024 * 1024;
const overflowed = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';

/**
 * Reads `count` commits after skipping `offset`, in the graph's order. If the message bodies exceed Git's output limit,
 * the range is read again in halves, so a large message costs only its own body. The message text kept from one call
 * stays near one read's output limit: once it is used up, the rest of the range is read without bodies.
 */
export async function readCommits(
  git: ReturnType<typeof readOnlyGit>,
  tips: string[],
  offset: number,
  count: number,
  maxBuffer?: number,
  signal?: AbortSignal,
) {
  const log = async (bodies: boolean, from: number, max: number) =>
    tips.length
      ? git(
          [
            'log',
            '--topo-order',
            '--no-show-signature',
            '--no-notes',
            '--no-patch',
            '-z',
            `--format=%H%x00%P%x00%aN%x00%aE%x00%s${bodies ? '%x00%b' : ''}`,
            `--max-count=${max}`,
            `--skip=${from}`,
            '--stdin',
          ],
          tips.join('\n') + '\n',
          maxBuffer,
          signal,
        )
      : '';
  let budget = maxBuffer ?? GIT_OUTPUT_LIMIT;
  // Each read that overflows costs a Git call; after this many, the rest of the range is read without bodies.
  let retries = MAX_BODY_RETRIES;
  // Only the message text of commits the read keeps counts, not the commit it read ahead.
  const kept = <T extends { commits: GraphCommit[] }>(read: T) => {
    for (const commit of read.commits) budget -= commit.body?.length ?? 0;
    return read;
  };
  // Reads exactly `size` commits, halving the range while its bodies overflow. A single commit that overflows alone is
  // read without its body, so a large message must not make the graph or its subject and author search unavailable.
  const exact = async (from: number, size: number): Promise<GraphCommit[]> => {
    if (budget <= 0 || retries <= 0) return parseCommits(await log(false, from, size), false, size).commits;
    try {
      return kept(parseCommits(await log(true, from, size), true, size)).commits;
    } catch (error) {
      if (!overflowed(error)) throw error;
      retries--;
    }
    if (size === 1) return parseCommits(await log(false, from, 1), false, 1).commits;
    const half = Math.ceil(size / 2);
    const first = await exact(from, half);
    if (first.length < half) return first;
    return [...first, ...(await exact(from + half, size - half))];
  };
  // Usually one read: one commit more than asked shows whether history continues.
  try {
    return kept(parseCommits(await log(true, offset, count + 1), true, count));
  } catch (error) {
    if (!overflowed(error)) throw error;
    retries--;
  }
  const commits = await exact(offset, count);
  const more = commits.length === count && parseCommits(await log(false, offset + count, 1), false, 1).commits.length > 0;
  return { commits, more };
}

export async function readGitHistory(
  run: GitRunner,
  path: string,
  defaultBranch: string | null | undefined,
  cursor: string | null,
  switchable: SwitchableRefs = { remote: null, branches: new Set() },
  scope: GitGraphScope = 'checkout',
) {
  const { git, tips, labels, summary } = await readGraphContext(run, path, defaultBranch, switchable, scope);
  const { snapshot } = summary;
  const [, offsetText, version] = cursor?.match(/^(\d{1,8})\.([0-9a-f]{64})$/) ?? [];
  const offset = Number(offsetText ?? 0);
  if (cursor !== null && (!version || offset === 0 || offset % pageSize !== 0)) {
    throw invalid('Invalid Git history page.');
  }
  if (version && version !== snapshot) {
    throw conflict('Git references changed. Reload the graph to continue.', 'GRAPH_CHANGED');
  }
  const { commits, more } = await readCommits(git, tips, offset, pageSize);
  // A fetch that deepens a shallow checkout can change the history under the same refs while it is read.
  if ((await readGraphRefs(git, defaultBranch, scope)).snapshot !== snapshot) {
    throw conflict('Git history changed while it was read. Reload the graph to continue.', 'GRAPH_CHANGED');
  }

  return {
    ...summary,
    commits: commits.map(commit => labelCommit(commit, labels)),
    nextCursor: more ? `${offset + pageSize}.${snapshot}` : null,
  } satisfies GitHistoryPage;
}

export const labelCommit = (commit: GraphCommit, labels: Map<string, GraphRef[]>): GitHistoryPage['commits'][number] => ({
  ...commit,
  refs: labels.get(commit.id) ?? [],
  activity: [],
});

function parseCommits(output: string, bodies: boolean, count: number) {
  const fields = output.split('\0');
  const width = bodies ? 6 : 5;
  const commits: GraphCommit[] = [];
  for (let i = 0; i + width < fields.length && commits.length < count; i += width) {
    const [id, parents, author, authorEmail, subject, body] = fields.slice(i, i + width);
    if (!id || !fullId.test(id) || parents === undefined || author === undefined || authorEmail === undefined || subject === undefined) {
      throw new Error('Git returned unreadable commit history.');
    }
    commits.push({
      id,
      parents: parents ? parents.split(' ') : [],
      author,
      authorEmail,
      subject,
      ...(body === undefined ? {} : { body }),
    });
  }

  return { commits, more: fields.length > count * width + 1 };
}

/** Adds the pull requests and builds that ran on a page's commits, as the graph lists them beside each commit. */
export function withCommitActivity<Page extends Pick<GitHistoryPage, 'commits'>>(
  page: Page,
  activity: { sha: string; event: ActivityEvent }[],
) {
  const commits = new Map(page.commits.map(commit => [commit.id, commit]));
  for (const { sha, event } of activity) {
    if (event.kind === 'pr' || event.kind === 'build') {
      commits.get(sha)?.activity.push({
        id: event.id,
        kind: event.kind,
        time: event.time,
        title: event.title ?? '',
        status: activityStatusId(event),
      });
    }
  }
  return page;
}
