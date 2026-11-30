// Searching a checkout's local history for the Git Graph. The search reads the history in the graph's order into an
// index it keeps per checkout and scope, extends that index only as far as the search needs, and answers with the
// matching commits and the lines that connect them. A search uses Activity's rules: commas separate terms and any term
// may match; People matches author names.
import type { GitRunner } from './git.ts';
import type { GitGraphScope, GitHistorySearch, GraphLink, GraphRef } from '../src/contract.ts';
import { foldSearchText, matchesPersonName } from '../src/search-terms.ts';
import { conflict } from './errors.ts';
import { labelCommit, readCommits, readGraphContext, type GraphCommit, type SwitchableRefs } from './git-history.ts';

/** The most commits one history index holds; a search stops there and says so. */
export const SEARCH_COMMIT_LIMIT = 100_000;
/** How long one search request may read history before it answers with what it has. */
const READ_BUDGET_MS = 1000;
const CHUNK_SIZE = 2000;
/** Output allowed for one chunk; a chunk over it is read again without message bodies. */
const CHUNK_BUFFER = 32 * 1024 * 1024;

type Entry = GraphCommit & { lower: string; folded: string; tag: boolean; branch: boolean };
type Index = { snapshot: string; commits: Entry[]; complete: boolean; bodiesMissing: boolean; busy: Promise<unknown> };
/**
 * What a search asks for: text terms any of which may match, author names, and a Type filter. `linked` holds, for each
 * commit with a linked pull request or CI run, the Type values it has (`pr`, `build`, `status:<id>`).
 */
export type GraphQuery = { needles: string[]; names: string[]; type?: string; linked?: ReadonlyMap<string, ReadonlySet<string>> };

/** The text a search term can match: SHA, subject, author, email, message body and ref labels, one field per line. */
function entry(commit: GraphCommit, refs: GraphRef[]): Entry {
  const fields = [commit.id, commit.subject, commit.author, commit.authorEmail ?? '', commit.body ?? '', ...refs.map(ref => ref.label)];
  const lower = fields.join('\n').toLowerCase();
  return {
    ...commit,
    lower,
    folded: foldSearchText(lower),
    tag: refs.some(ref => ref.kind === 'tag'),
    branch: refs.some(ref => ref.kind !== 'tag'),
  };
}

function matchesType(commit: Entry, type: string, linked: GraphQuery['linked']) {
  if (type === 'tag') return commit.tag;
  if (type === 'branch') return commit.branch;
  if (type === 'merge') return commit.parents.length > 1;
  return linked?.get(commit.id)?.has(type) ?? false;
}

export function matchesGraphQuery(commit: Entry, { needles, names, type, linked }: GraphQuery) {
  if (type && !matchesType(commit, type, linked)) return false;
  if (names.length && !matchesPersonName(commit.author, names)) return false;
  return !needles.length || needles.some(needle => commit.lower.includes(needle) || commit.folded.includes(foldSearchText(needle)));
}

/** The most lines one match draws to older matches; more would not fit a readable graph. */
const MAX_LINKS = 32;

/**
 * The lines from each match to its nearest matching ancestors. A commit that does not match passes the IDs of its own
 * nearest matches on to its children, so the filtered graph keeps the shape of the history; a line through hidden
 * commits is `skipped`. A parent the index has not read yet keeps its own ID, and the graph draws that line off the
 * bottom. A hidden commit with one parent shares its parent's list, so a long run of hidden commits costs nothing extra.
 */
export function graphLinks(commits: GraphCommit[], matches: Set<string>) {
  const known = new Set(commits.map(commit => commit.id));
  const nearest = new Map<string, string[]>();
  const links = new Map<string, GraphLink[]>();
  const hidden = (id: string) => known.has(id) && !matches.has(id);
  const reach = (parent: string) => (hidden(parent) ? (nearest.get(parent) ?? []) : [parent]);
  // Graph order lists every child before its parents, so walking it backwards meets parents first.
  for (let i = commits.length - 1; i >= 0; i--) {
    const commit = commits[i];
    if (!commit) continue;
    if (!matches.has(commit.id)) {
      const [only, ...others] = commit.parents;
      if (only !== undefined && !others.length) nearest.set(commit.id, reach(only));
      else {
        const ids = new Set<string>();
        for (const parent of commit.parents) for (const id of reach(parent)) if (ids.size < MAX_LINKS) ids.add(id);
        nearest.set(commit.id, [...ids]);
      }
      continue;
    }
    // A line to a parent that is shown is always drawn; only lines that stay dashed count toward the cap.
    const found = new Map<string, boolean>(commit.parents.filter(parent => !hidden(parent)).map(parent => [parent, false]));
    let passing = 0;
    for (const parent of commit.parents) {
      if (!hidden(parent)) continue;
      for (const id of reach(parent)) {
        if (found.has(id)) continue;
        if (passing >= MAX_LINKS) break;
        found.set(id, true);
        passing++;
      }
    }
    links.set(
      commit.id,
      [...found].map(([id, skipped]) => ({ id, skipped })),
    );
  }
  return links;
}

export function createHistorySearch(run: GitRunner) {
  const indexes = new Map<string, Index>();

  function indexFor(key: string, snapshot: string) {
    const current = indexes.get(key);
    if (current?.snapshot === snapshot) {
      // The most recently used index stays last, so the oldest is first to go.
      indexes.delete(key);
      indexes.set(key, current);
      return current;
    }
    const created: Index = { snapshot, commits: [], complete: false, bodiesMissing: false, busy: Promise.resolve() };
    indexes.delete(key);
    indexes.set(key, created);
    // Two checkouts' indexes at most: the one shown and the one just left.
    while (indexes.size > 2) indexes.delete(indexes.keys().next().value ?? '');
    return created;
  }

  return async function search(
    path: string,
    defaultBranch: string | null | undefined,
    query: GraphQuery,
    { scope, limit, snapshot, switchable }: { scope: GitGraphScope; limit: number; snapshot?: string; switchable: SwitchableRefs },
  ): Promise<GitHistorySearch> {
    const { git, tips, labels, summary } = await readGraphContext(run, path, defaultBranch, switchable, scope);
    if (snapshot && snapshot !== summary.snapshot) {
      throw conflict('Git references changed. Search again to see the current history.', 'GRAPH_CHANGED');
    }
    const index = indexFor(`${scope}\0${path}`, summary.snapshot);
    // Time spent waiting for another request's reading counts toward this request's budget.
    const deadline = Date.now() + READ_BUDGET_MS;
    const extend = async () => {
      let found = 0;
      for (const commit of index.commits) if (matchesGraphQuery(commit, query)) found++;
      while (!index.complete && found <= limit && index.commits.length < SEARCH_COMMIT_LIMIT && Date.now() < deadline) {
        const count = Math.min(CHUNK_SIZE, SEARCH_COMMIT_LIMIT - index.commits.length);
        const { commits, more } = await readCommits(git, tips, index.commits.length, count, CHUNK_BUFFER);
        // Git's output limit can force a chunk to be read without message bodies.
        if (commits.some(commit => commit.body === undefined)) index.bodiesMissing = true;
        for (const commit of commits) {
          const item = entry(commit, labels.get(commit.id) ?? []);
          index.commits.push(item);
          if (matchesGraphQuery(item, query)) found++;
        }
        if (!more) index.complete = true;
      }
    };
    // One request extends an index at a time; a second waits and then reads what the first added.
    const work = index.busy.then(extend, extend);
    index.busy = work.catch(() => {});
    await work;

    const matching = index.commits.filter(commit => matchesGraphQuery(commit, query));
    const shown = matching.slice(0, limit);
    const links = graphLinks(index.commits, new Set(matching.map(commit => commit.id)));
    const capped = !index.complete && index.commits.length >= SEARCH_COMMIT_LIMIT;
    return {
      ...summary,
      commits: shown.map(({ lower: _lower, folded: _folded, tag: _tag, branch: _branch, ...commit }) => ({
        ...labelCommit(commit, labels),
        links: links.get(commit.id) ?? [],
      })),
      searched: index.commits.length,
      bodiesMissing: index.bodiesMissing,
      complete: index.complete,
      capped,
      more: matching.length > limit || (!index.complete && !capped),
    };
  };
}
