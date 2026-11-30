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

const readOnlyGit = (run: GitRunner, path: string) => (args: string[], input?: string) =>
  run(path, args, { guard: { GIT_ALLOW_PROTOCOL: '' }, ...(input === undefined ? {} : { input }) });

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

export async function readGitHistory(
  run: GitRunner,
  path: string,
  defaultBranch: string | null | undefined,
  cursor: string | null,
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
  const [, offsetText, version] = cursor?.match(/^(\d{1,8})\.([0-9a-f]{64})$/) ?? [];
  const offset = Number(offsetText ?? 0);
  if (cursor !== null && (!version || offset === 0 || offset % pageSize !== 0)) {
    throw invalid('Invalid Git history page.');
  }
  if (version && version !== snapshot) {
    throw conflict('Git references changed. Reload the graph to continue.', 'GRAPH_CHANGED');
  }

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
  const log = (bodies: boolean) =>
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
            `--max-count=${pageSize + 1}`,
            `--skip=${offset}`,
            '--stdin',
          ],
          tips.join('\n') + '\n',
        )
      : '';
  async function readPage() {
    try {
      return parseCommits(await log(true), labels, true);
    } catch (error) {
      // A large message must not make the graph or its subject and author search unavailable.
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
      return parseCommits(await log(false), labels, false);
    }
  }
  const { commits, more } = await readPage();

  return {
    snapshot,
    head,
    branch: current ? branchName(current.name) : null,
    upstream: upstream?.name.replace(/^refs\/(heads|remotes)\//, '') ?? null,
    upstreamRef: upstream?.name ?? null,
    shallow: shallow.trim() === 'true',
    commits,
    nextCursor: more ? `${offset + pageSize}.${snapshot}` : null,
  } satisfies GitHistoryPage;
}

function parseCommits(output: string, labels: Map<string, GraphRef[]>, bodies: boolean) {
  const fields = output.split('\0');
  const width = bodies ? 6 : 5;
  const commits: GitHistoryPage['commits'] = [];
  for (let i = 0; i + width < fields.length && commits.length < pageSize; i += width) {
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
      refs: labels.get(id) ?? [],
      activity: [],
    });
  }

  return { commits, more: fields.length > pageSize * width + 1 };
}

/** Adds the pull requests and builds that ran on a page's commits, as the graph lists them beside each commit. */
export function withCommitActivity(page: GitHistoryPage, activity: { sha: string; event: ActivityEvent }[]) {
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
