// Searching a checkout's local history for the Git Graph. The search reads the history in the graph's order into an
// index it keeps per checkout and scope, extends that index only as far as the search needs, and answers with the
// matching commits and the lines that connect them. A search uses Activity's rules: commas separate terms and any term
// may match; People matches author names.
import type { GitRunner } from './git.ts';
import type { GitGraphScope, GitHistorySearch, GraphLink } from '../src/contract.ts';
import { foldSearchText, matchesPersonName } from '../src/search-terms.ts';
import { searchableBody } from '../src/git-graph.ts';
import { conflict } from './errors.ts';
import { labelCommit, readCommits, readGraphContext, type GraphCommit, type SwitchableRefs } from './git-history.ts';

/** The most commits one history index holds; a search stops there and says so. */
export const SEARCH_COMMIT_LIMIT = 100_000;
/** How long one search request may read history before it answers with what it has. */
const READ_BUDGET_MS = 1000;
const CHUNK_SIZE = 2000;
/** Output allowed for one chunk; a chunk over it is read again without message bodies. */
const CHUNK_BUFFER = 32 * 1024 * 1024;

type Entry = GraphCommit & { lower: string; folded: string };
type Index = { snapshot: string; commits: Entry[]; complete: boolean; busy: Promise<unknown> };
export type GraphQuery = { needles: string[]; names: string[] };

/**
 * The text a search term can match: SHA, subject, author, email, message body and ref labels, one field per line. The
 * body is matched as the graph shows it, with runs of whitespace as one space.
 */
function entry(commit: GraphCommit, refs: string[]): Entry {
  const fields = [commit.id, commit.subject, commit.author, commit.authorEmail ?? '', searchableBody(commit.body), ...refs];
  const lower = fields.join('\n').toLowerCase();
  return { ...commit, lower, folded: foldSearchText(lower) };
}

export function matchesGraphQuery(commit: Entry, { needles, names }: GraphQuery) {
  if (names.length && !matchesPersonName(commit.author, names)) return false;
  return !needles.length || needles.some(needle => commit.lower.includes(needle) || commit.folded.includes(foldSearchText(needle)));
}

/**
 * The lines from each match to its nearest matching ancestors. A commit that does not match passes its own nearest
 * matches on to its children, so the filtered graph keeps the shape of the history; a line through hidden commits is
 * `skipped`. A parent the index has not read yet keeps its own ID, and the graph draws that line off the bottom.
 */
export function graphLinks(commits: GraphCommit[], matches: Set<string>) {
  const known = new Set(commits.map(commit => commit.id));
  const nearest = new Map<string, GraphLink[]>();
  const links = new Map<string, GraphLink[]>();
  // Graph order lists every child before its parents, so walking it backwards meets parents first.
  for (let i = commits.length - 1; i >= 0; i--) {
    const commit = commits[i];
    if (!commit) continue;
    const found: GraphLink[] = [];
    for (const parent of commit.parents) {
      const via = !known.has(parent) || matches.has(parent) ? [{ id: parent, skipped: false }] : (nearest.get(parent) ?? []);
      for (const link of via) {
        const skipped = link.skipped || (known.has(parent) && !matches.has(parent));
        const existing = found.find(item => item.id === link.id);
        if (!existing) found.push({ id: link.id, skipped });
        else if (!skipped) existing.skipped = false;
      }
    }
    if (matches.has(commit.id)) links.set(commit.id, found);
    else nearest.set(commit.id, found);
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
    const created: Index = { snapshot, commits: [], complete: false, busy: Promise.resolve() };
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
        for (const commit of commits) {
          const item = entry(
            commit,
            (labels.get(commit.id) ?? []).map(ref => ref.label),
          );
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
      commits: shown.map(({ lower: _lower, folded: _folded, ...commit }) => ({
        ...labelCommit(commit, labels),
        links: links.get(commit.id) ?? [],
      })),
      searched: index.commits.length,
      complete: index.complete,
      capped,
      more: matching.length > limit || (!index.complete && !capped),
    };
  };
}
