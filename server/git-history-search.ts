// Searching a checkout's local history for the Git Graph. The search reads the history in the graph's order into an
// index it keeps per checkout and scope, extends that index only as far as the search needs, and answers with the
// matching commits and the lines that connect them. A search uses Activity's rules: commas separate terms and any term
// may match; People matches author names.
import type { GitRunner } from './git.ts';
import type { GitGraphScope, GitHistorySearch, GraphLink, GraphRef } from '../src/contract.ts';
import { foldSearchText, matchesPersonName, nameTerms } from '../src/search-terms.ts';
import { conflict } from './errors.ts';
import { gitHistorySnapshot, labelCommit, readCommits, readGraphContext, type GraphCommit, type SwitchableRefs } from './git-history.ts';

/** The most commits one history index holds; a search stops there and says so. */
export const SEARCH_COMMIT_LIMIT = 100_000;
/** How long one search request may read history before it answers with what it has. */
const READ_BUDGET_MS = 1000;
/**
 * The first read takes this many commits; each later one takes as many as the index already holds, up to
 * `MAX_CHUNK`. Each `git log` call walks the history again to its offset, so fewer, larger reads finish sooner.
 */
const CHUNK_SIZE = 2000;
const MAX_CHUNK = 16_000;
/** Output allowed for a read of `CHUNK_SIZE` commits, and in proportion for larger ones; a read over it is read again in halves. */
const CHUNK_BUFFER = 32 * 1024 * 1024;

type Entry = GraphCommit & { lower: string; folded: string; tag: boolean; branch: boolean };
/** `narrow` keeps an index to reads of `CHUNK_SIZE` once a larger read could not keep every message body. */
type Index = { snapshot: string; commits: Entry[]; complete: boolean; bodiesMissing: boolean; narrow: boolean; busy: Promise<unknown> };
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

/**
 * Whether a commit matches a search: any text term within its text, or a term of two or more words in its author's
 * name by word starts, as People does; the People names in its author; and the Type. Prepared once per search, it
 * remembers each author's answer, since one author writes many commits.
 */
export function graphMatcher({ needles, names, type, linked }: GraphQuery) {
  const folded = needles.map(foldSearchText);
  const byName = nameTerms(needles);
  const people = new Map<string, boolean>();
  const named = new Map<string, boolean>();
  const author = (cache: Map<string, boolean>, name: string, terms: string[]) => {
    let found = cache.get(name);
    if (found === undefined) cache.set(name, (found = matchesPersonName(name, terms)));
    return found;
  };
  return (commit: Entry) => {
    if (type && !matchesType(commit, type, linked)) return false;
    if (names.length && !author(people, commit.author, names)) return false;
    if (!needles.length || needles.some((needle, i) => commit.lower.includes(needle) || commit.folded.includes(folded[i] ?? needle)))
      return true;
    return byName.length > 0 && author(named, commit.author, byName);
  };
}

/** The most dashed lines one match draws; after redundant lines are removed, more is rare and would not read well. */
const MAX_LINKS = 4;
/** How many lines one ancestry check may follow before it keeps the line rather than search further. */
const ANCESTRY_BUDGET = 256;
/** How many lines through hidden commits one commit weighs before the cap; the rest are dropped unread. */
const MAX_CANDIDATES = 16;

/**
 * The lines from each match to its nearest matching ancestors, as `git log --simplify-merges` rewrites parents. A commit
 * that does not match passes its nearest matches on to its children, so the filtered graph keeps the shape of the
 * history; a line through hidden commits is `skipped`. A line to a match that another of the same commit's lines
 * already leads to is dropped, so a long run of merges keeps one lane. A line to a parent that is shown is always
 * drawn. A parent the index has not read yet keeps its own ID, and the graph draws that line off the bottom, unless a
 * line to a commit the index has read is passed on instead.
 */
export function graphLinks(commits: GraphCommit[], matches: Set<string>) {
  const position = new Map(commits.map((commit, i) => [commit.id, i]));
  const nearest = new Map<string, string[]>();
  const links = new Map<string, GraphLink[]>();
  const hidden = (id: string) => position.has(id) && !matches.has(id);
  const reach = (parent: string) => (hidden(parent) ? (nearest.get(parent) ?? []) : [parent]);
  // Whether `older` is an ancestor of `newer` through the lines already drawn. Graph order lists every child before its
  // parents, so a match after `older` cannot lead to it. When the budget runs out, the answer is no, which keeps a line.
  const leadsTo = (newer: string, older: string) => {
    const end = position.get(older);
    const start = position.get(newer);
    if (end === undefined || start === undefined || start >= end) return false;
    const seen = new Set([newer]);
    const pending = [newer];
    let checked = 0;
    while (pending.length) {
      for (const { id } of links.get(pending.pop() ?? '') ?? []) {
        if (id === older) return true;
        if (++checked > ANCESTRY_BUDGET) return false;
        const at = position.get(id);
        if (at === undefined || at > end || seen.has(id)) continue;
        seen.add(id);
        pending.push(id);
      }
    }
    return false;
  };
  // Drops each ID that another kept one leads to, and IDs not read yet when a read one remains; order is kept. Only the
  // first candidates that may be dropped are compared, so a merge with thousands of parents stays fast.
  const reduce = (candidates: string[], keep: (id: string) => boolean = () => false) => {
    const known = candidates.some(id => position.has(id));
    let optional = 0;
    const ids = candidates.filter(id => keep(id) || ((!known || position.has(id)) && optional++ < MAX_CANDIDATES));
    const redundant = (id: string) => ids.some(other => other !== id && leadsTo(other, id));
    return ids.filter(id => keep(id) || !redundant(id));
  };
  for (let i = commits.length - 1; i >= 0; i--) {
    const commit = commits[i];
    if (!commit) continue;
    if (!matches.has(commit.id)) {
      const [only, ...others] = commit.parents;
      // A hidden commit with one parent shares its parent's list, so a long run of hidden commits costs nothing extra.
      if (only !== undefined && !others.length) nearest.set(commit.id, reach(only));
      else nearest.set(commit.id, reduce([...new Set(commit.parents.flatMap(reach))]).slice(0, MAX_LINKS));
      continue;
    }
    // Lines keep parent order, so the first parent's line stays in the commit's own lane.
    const solid = new Set(commit.parents.filter(parent => !hidden(parent)));
    // A shown parent the index has not read yet is dropped like any unread line when a read one remains.
    const ids = reduce([...new Set(commit.parents.flatMap(reach))], id => solid.has(id) && position.has(id));
    let dashed = 0;
    links.set(
      commit.id,
      ids.flatMap((id): GraphLink[] => {
        if (solid.has(id)) return [{ id, skipped: false }];
        return dashed++ < MAX_LINKS ? [{ id, skipped: true }] : [];
      }),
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
    const created: Index = { snapshot, commits: [], complete: false, bodiesMissing: false, narrow: false, busy: Promise.resolve() };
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
    {
      scope,
      limit,
      snapshot,
      switchable,
      signal,
    }: { scope: GitGraphScope; limit: number; snapshot?: string; switchable: SwitchableRefs; signal?: AbortSignal },
  ): Promise<GitHistorySearch> {
    const { git, tips, labels, summary } = await readGraphContext(run, path, defaultBranch, switchable, scope);
    if (snapshot && snapshot !== summary.snapshot) {
      throw conflict('Git references changed. Search again to see the current history.', 'GRAPH_CHANGED');
    }
    const matches = graphMatcher(query);
    const index = indexFor(`${scope}\0${path}`, summary.snapshot);
    // Time spent waiting for another request's reading counts toward this request's budget.
    const deadline = Date.now() + READ_BUDGET_MS;
    const extend = async () => {
      // A request whose client left while it waited its turn reads nothing.
      signal?.throwIfAborted();
      let found = 0;
      for (const commit of index.commits) if (matches(commit)) found++;
      // What this request reads joins the index only after the history is confirmed unchanged, so a fetch that deepens a
      // shallow checkout during the read cannot leave commits from two histories in one index.
      const staged: Entry[] = [];
      let complete = index.complete;
      let bodiesMissing = false;
      const read = () => index.commits.length + staged.length;
      let readAny = false;
      let narrow = index.narrow;
      while (!complete && found <= limit && read() < SEARCH_COMMIT_LIMIT && Date.now() < deadline) {
        const size = narrow ? CHUNK_SIZE : Math.max(CHUNK_SIZE, Math.min(read(), MAX_CHUNK));
        const count = Math.min(size, SEARCH_COMMIT_LIMIT - read());
        const { commits, more } = await readCommits(git, tips, read(), count, Math.ceil((CHUNK_BUFFER * count) / CHUNK_SIZE), signal);
        readAny = true;
        const missing = commits.some(commit => commit.body === undefined);
        // A larger read shares one allowance for message text, so long messages could cost the bodies of short ones
        // after them; that range is read again in reads of CHUNK_SIZE, each with its own allowance.
        if (missing && count > CHUNK_SIZE) {
          narrow = true;
          continue;
        }
        // A commit whose own message exceeds Git's output limit is read without its body.
        if (missing) bodiesMissing = true;
        for (const commit of commits) {
          const item = entry(commit, labels.get(commit.id) ?? []);
          staged.push(item);
          if (matches(item)) found++;
        }
        if (!more) complete = true;
      }
      // An empty read counts too: it can mark the history complete.
      if (readAny) {
        if ((await gitHistorySnapshot(run, path, defaultBranch, scope)).snapshot !== index.snapshot) {
          throw conflict('Git history changed while it was searched. Search again to see the current history.', 'GRAPH_CHANGED');
        }
        // A client that left during the check adds nothing.
        signal?.throwIfAborted();
      }
      index.commits.push(...staged);
      index.complete = complete;
      if (bodiesMissing) index.bodiesMissing = true;
      if (narrow) index.narrow = true;
    };
    // One request extends an index at a time; a second waits and then reads what the first added.
    const work = index.busy.then(extend, extend);
    index.busy = work.catch(() => {});
    await work;

    const matching = index.commits.filter(matches);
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
