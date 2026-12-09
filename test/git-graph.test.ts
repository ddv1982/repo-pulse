import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { checkoutFixture, git } from './fixtures/checkout.ts';
import { fakeRequest, present } from './fixtures/typed.ts';
import { layoutGitGraph } from '../src/git-graph.ts';
import { createCheckoutGit } from '../server/checkout-git.ts';
import { runGit, type GitRunner } from '../server/git.ts';
import { readCommits, withCommitActivity, type GraphCommit } from '../server/git-history.ts';
import type { ActivityEvent } from '../src/activity.ts';
import { createGitGraph } from '../src/ui/git-graph-data.ts';
import { createGraphController } from '../src/ui/git-graph-controller.ts';
import type { GitHistoryPage, GitHistorySearch, Repository } from '../src/contract.ts';
import { createHistorySearch, graphLinks } from '../server/git-history-search.ts';
import { createStore } from '../server/store.ts';
import { testApp } from './fixtures/app.ts';
import { keyedFetch, portOf } from './fixtures/access.ts';
import { parseSearchTerms, peopleNames } from '../src/search-terms.ts';
import { graphHighlights } from '../src/ui/git-graph-search.ts';
import { stub } from './fixtures/typed.ts';

test('checkout history preserves Git order and all parents across pages', async t => {
  const { local, repo, checkoutGit, commit, original } = checkoutFixture(t);
  git(local, 'switch', '-c', 'feature');
  const feature = commit(local, 'topic.txt', 'feature');
  git(local, 'switch', 'main');
  for (let i = 0; i < 49; i++) git(local, 'commit', '--allow-empty', '-m', `main ${i}`);
  const main = git(local, 'rev-parse', 'HEAD');
  git(local, 'merge', '--no-ff', 'feature', '-m', 'Merge feature');
  const head = git(local, 'rev-parse', 'HEAD');
  git(local, 'tag', '-a', 'v1', '-m', 'release', head);
  git(local, 'branch', '-D', 'feature');
  const first = await checkoutGit.history(repo, null);
  const cursor = present(first.nextCursor);
  await assert.rejects(checkoutGit.history(repo, cursor, [], 'local'), { code: 'GRAPH_CHANGED' });
  const more = await checkoutGit.history(repo, cursor);
  const expected = git(local, 'log', '--topo-order', '--format=%H %P', 'main', 'origin/main').split('\n');
  const seen = [...first.commits, ...more.commits];
  assert.deepEqual(
    seen.map(row => [row.id, ...row.parents].join(' ')),
    expected.map(row => row.trimEnd()),
  );
  assert.equal(first.head, head);
  assert.equal(first.upstream, 'origin/main');
  assert.deepEqual(first.commits[0]?.parents, [main, feature]);
  assert.equal(first.upstreamRef, 'refs/remotes/origin/main');
  assert.deepEqual(first.commits[0]?.refs, [
    { label: 'main', fullName: 'refs/heads/main', kind: 'local' },
    { label: 'v1', fullName: 'refs/tags/v1', kind: 'tag' },
  ]);
  assert.deepEqual(seen.find(row => row.id === original)?.refs, [
    { label: 'origin/main', fullName: 'refs/remotes/origin/main', kind: 'remote' },
  ]);
  assert.equal(more.nextCursor, null);
  assert.deepEqual(await checkoutGit.historySnapshot(repo), { snapshot: first.snapshot });
  git(local, 'switch', '-c', 'same-tip');
  assert.notEqual((await checkoutGit.historySnapshot(repo)).snapshot, first.snapshot);
  await assert.rejects(checkoutGit.history(repo, cursor), /references changed/);
  git(local, 'switch', 'main');
  git(local, 'branch', '-D', 'same-tip');
  git(local, 'commit', '--allow-empty', '-m', 'new tip');
  await assert.rejects(checkoutGit.history(repo, cursor), /references changed/);
});

test('merge lanes pass independent commits and reconnect at the exact shared parent', () => {
  const { rows, width } = layoutGitGraph([
    { id: 'merge', parents: ['main', 'topic', 'other'] },
    { id: 'topic', parents: ['base'] },
    { id: 'other', parents: ['base'] },
    { id: 'main', parents: ['base'] },
    { id: 'base', parents: [] },
  ]);
  assert.equal(width, 3);
  assert.deepEqual(
    rows[0]?.outgoing.map(edge => edge.to),
    [0, 1, 2],
  );
  assert.deepEqual(
    rows[1]?.through.map(edge => [edge.from, edge.to]),
    [
      [0, 0],
      [2, 2],
    ],
  );
  assert.deepEqual(
    rows[4]?.incoming.map(edge => [edge.from, edge.to]),
    [
      [0, 0],
      [1, 0],
      [2, 0],
    ],
  );
  assert.deepEqual(rows[4]?.outgoing, []);
});

test('reloading Git Graph supersedes an in-flight older page', async t => {
  const { repo } = checkoutFixture(t);
  const first = stub<GitHistoryPage>({ snapshot: 'before', nextCursor: 'older', commits: [] });
  const newer = stub<GitHistoryPage>({ snapshot: 'after', nextCursor: null, commits: [] });
  const older = Promise.withResolvers<GitHistoryPage>();
  let latestPage = first;
  const graph = createGitGraph({
    read: async (_id, cursor) => (cursor ? older.promise : latestPage),
    find: () => new Promise(() => {}),
    render: () => {},
  });
  graph.select(repo);
  await Promise.resolve();
  const pending = graph.more();
  latestPage = newer;
  await graph.reload();
  older.resolve(stub<GitHistoryPage>({ snapshot: 'before', nextCursor: null, commits: [] }));
  await pending;
  assert.equal(graph.state.page?.snapshot, 'after');
});

test('the graph snapshot hides raw Git failures', async t => {
  const { repo } = checkoutFixture(t);
  const checkoutGit = createCheckoutGit({
    run: async (path, args, options) => {
      if (args.includes('--is-shallow-repository')) throw Object.assign(new Error('private Git command output'), { code: 128 });
      return runGit(path, args, options);
    },
  });
  await assert.rejects(checkoutGit.historySnapshot(repo), {
    message: 'Git could not read commit refs for this checkout.',
    kind: 'conflict',
  });
});

test('deepening a shallow checkout changes the graph snapshot even when its refs stay put', async t => {
  const { local, source, remote, repo, checkoutGit, advance } = checkoutFixture(t);
  advance();
  git(source, 'commit', '--allow-empty', '-m', 'Latest upstream commit');
  git(source, 'push', 'origin', 'main');
  const path = join(dirname(local), 'shallow');
  git(dirname(local), 'clone', '--no-local', '--depth=1', remote, path);
  const shallowRepo = { ...repo, localPath: path };
  const before = await checkoutGit.history(shallowRepo, null);
  const refs = git(path, 'show-ref');
  git(path, 'fetch', '--deepen=1', 'origin');
  const after = await checkoutGit.history(shallowRepo, null);
  assert.equal(git(path, 'show-ref'), refs);
  assert.equal(before.shallow, true);
  assert.equal(after.shallow, true);
  assert.equal(before.commits.length, 1);
  assert.equal(after.commits.length, 2);
  assert.notEqual(before.snapshot, after.snapshot);
  assert.deepEqual(await checkoutGit.historySnapshot(shallowRepo), { snapshot: after.snapshot });
});

test('a search reads older history until it finds matches and follows Activity search rules', async t => {
  const { local, repo, checkoutGit } = checkoutFixture(t);
  const as = (name: string, message: string) => git(local, 'commit', '--allow-empty', `--author=${name} <dev@example.test>`, '-m', message);
  as('José van Dijk', 'Fix login timeout');
  for (let i = 0; i < 120; i++) as('Ali', `Routine ${i}`);
  const query = (search: string, people = '') => ({ needles: parseSearchTerms(search), names: peopleNames(people) ?? [] });
  const options = { scope: 'checkout' as const, limit: 50 };

  const found = await checkoutGit.searchHistory(repo, query('login timeout'), options);
  assert.deepEqual(
    found.commits.map(commit => commit.subject),
    ['Fix login timeout'],
  );
  assert.equal(found.complete, true);
  assert.equal(found.more, false);
  assert.ok(found.searched > 120);

  // The Type filter narrows by the graph's columns, alone or with text.
  const fix = present(found.commits[0]).id;
  git(local, 'tag', 'v-fix', fix);
  const typed = async (type: string, search = '') =>
    (
      await checkoutGit.searchHistory(repo, { ...query(search), type, linked: new Map([[fix, new Set(['pr', 'status:merged'])]]) }, options)
    ).commits.map(commit => commit.id);
  assert.deepEqual(await typed('tag'), [fix]);
  assert.deepEqual(await typed('pr'), [fix]);
  assert.deepEqual(await typed('status:merged', 'login'), [fix]);
  assert.deepEqual(await typed('status:failed'), []);
  assert.deepEqual(await typed('merge'), []);

  // Spaces belong to the term, as in Activity; commas separate terms, any of which may match.
  assert.equal((await checkoutGit.searchHistory(repo, query('fix timeout'), options)).commits.length, 0);
  assert.equal((await checkoutGit.searchHistory(repo, query('nothing, login'), options)).commits.length, 1);
  assert.equal((await checkoutGit.searchHistory(repo, query('', 'Jo Dij'), options)).commits[0]?.author, 'José van Dijk');
  assert.equal((await checkoutGit.searchHistory(repo, query('Routine', 'Jo Dij'), options)).commits.length, 0);

  const page = await checkoutGit.searchHistory(repo, query('routine'), { ...options, limit: 5 });
  assert.deepEqual(
    page.commits.map(commit => commit.subject),
    ['Routine 119', 'Routine 118', 'Routine 117', 'Routine 116', 'Routine 115'],
  );
  assert.equal(page.more, true);
  assert.deepEqual(page.commits[0]?.links, [{ id: page.commits[1]?.id, skipped: false }]);

  // The newest routine commit links straight down to the fix, past the routine commits the search hides.
  const linked = await checkoutGit.searchHistory(repo, query('Routine 119, login'), options);
  assert.deepEqual(
    linked.commits.map(commit => commit.subject),
    ['Routine 119', 'Fix login timeout'],
  );
  assert.deepEqual(linked.commits[0]?.links, [{ id: linked.commits[1]?.id, skipped: true }]);

  // Message bodies match as written, spaces included, as Activity matches its text.
  git(local, 'commit', '--allow-empty', '-m', 'Spacing', '-m', 'alpha  beta');
  assert.equal((await checkoutGit.searchHistory(repo, query('alpha  beta'), options)).commits.length, 1);
  assert.equal((await checkoutGit.searchHistory(repo, query('alpha beta'), options)).commits.length, 0);

  await assert.rejects(checkoutGit.searchHistory(repo, query('login'), { ...options, snapshot: 'f'.repeat(64) }), {
    code: 'GRAPH_CHANGED',
  });
});

test('search lines connect each match to its nearest matching ancestors across hidden merges', () => {
  const links = graphLinks(
    [
      { id: 'top', parents: ['merge'], author: '', subject: '' },
      { id: 'merge', parents: ['main', 'topic'], author: '', subject: '' },
      { id: 'topic', parents: ['base'], author: '', subject: '' },
      { id: 'main', parents: ['base'], author: '', subject: '' },
      { id: 'base', parents: ['unread'], author: '', subject: '' },
    ],
    new Set(['top', 'main', 'base']),
  );
  // The topic reaches base too, but main already leads there, so top draws one line.
  assert.deepEqual(links.get('top'), [{ id: 'main', skipped: true }]);
  assert.deepEqual(links.get('main'), [{ id: 'base', skipped: false }]);
  assert.deepEqual(links.get('base'), [{ id: 'unread', skipped: false }]);
  // A parent that is shown keeps its solid line even when another parent's line also leads to it.
  const direct = graphLinks(
    [
      { id: 'merge', parents: ['main', 'base'], author: '', subject: '' },
      { id: 'main', parents: ['base'], author: '', subject: '' },
      { id: 'base', parents: [], author: '', subject: '' },
    ],
    new Set(['merge', 'main', 'base']),
  );
  assert.deepEqual(direct.get('merge'), [
    { id: 'main', skipped: false },
    { id: 'base', skipped: false },
  ]);
  // A parent beyond the commits read so far gives way to a read one, so the merge keeps one lane.
  const edge = graphLinks(
    [
      { id: 'merge', parents: ['main', 'unread'], author: '', subject: '' },
      { id: 'main', parents: [], author: '', subject: '' },
    ],
    new Set(['merge', 'main']),
  );
  assert.deepEqual(edge.get('merge'), [{ id: 'main', skipped: false }]);
  const parents = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const wide = graphLinks(
    [
      { id: 'top', parents: ['octopus'], author: '', subject: '' },
      { id: 'octopus', parents, author: '', subject: '' },
      ...parents.map(id => ({ id, parents: [], author: '', subject: '' })),
    ],
    new Set(['top', ...parents]),
  );
  assert.deepEqual(
    wide.get('top')?.map(link => link.id),
    parents.slice(0, 4),
    'a hidden merge passes on its independent matching parents, up to the cap',
  );
  // Hidden merges over a long history pass their matches on without copying or rescanning them.
  const merges = Array.from({ length: 20_000 }, (_, i) => ({
    id: `m${i}`,
    parents: i % 2 ? [`m${i + 1}`] : [`m${i + 1}`, `m${i + 2}`],
    author: '',
    subject: '',
  }));
  const started = performance.now();
  const many = graphLinks(merges, new Set(['m0', 'm19999']));
  assert.ok(performance.now() - started < 1000, 'link calculation stays fast');
  // The last merge's second parent is beyond the commits read so far; a line to a read match replaces it.
  assert.deepEqual(many.get('m0'), [{ id: 'm19999', skipped: true }]);
  // Parents beyond the commits read so far give way to a read match, however many come first.
  const unread = Array.from({ length: 20 }, (_, i) => `u${i}`);
  const late = graphLinks(
    [
      { id: 'top', parents: ['octopus'], author: '', subject: '' },
      { id: 'octopus', parents: [...unread, 'read'], author: '', subject: '' },
      { id: 'read', parents: [], author: '', subject: '' },
    ],
    new Set(['top', 'read']),
  );
  assert.deepEqual(late.get('top'), [{ id: 'read', skipped: true }]);
  // A hidden merge with thousands of matching parents compares only the first few.
  const crowd = Array.from({ length: 10_000 }, (_, i) => `c${i}`);
  const crowdStarted = performance.now();
  const crowded = graphLinks(
    [
      { id: 'top', parents: ['octopus'], author: '', subject: '' },
      { id: 'octopus', parents: crowd, author: '', subject: '' },
      ...crowd.map(id => ({ id, parents: [], author: '', subject: '' })),
    ],
    new Set(['top', ...crowd]),
  );
  assert.ok(performance.now() - crowdStarted < 1000, 'a crowded merge stays fast');
  assert.equal(crowded.get('top')?.length, 4);
  // The cap on lines through hidden commits never drops a line to a parent that is shown.
  const tips = Array.from({ length: 40 }, (_, i) => `t${i}`);
  const capped = graphLinks(
    [
      { id: 'merge', parents: ['hub', 'direct'], author: '', subject: '' },
      { id: 'hub', parents: tips, author: '', subject: '' },
      { id: 'direct', parents: [], author: '', subject: '' },
      ...tips.map(id => ({ id, parents: [], author: '', subject: '' })),
    ],
    new Set(['merge', 'direct', ...tips]),
  );
  assert.deepEqual(
    capped.get('merge')?.find(link => link.id === 'direct'),
    { id: 'direct', skipped: false },
  );
  assert.equal(capped.get('merge')?.filter(link => link.skipped).length, 4);
  // A match reached both ways is drawn solid and leaves its dashed slot to another line.
  const overlap = graphLinks(
    [
      { id: 'merge', parents: ['hub', 't0', 'side'], author: '', subject: '' },
      { id: 'hub', parents: tips, author: '', subject: '' },
      { id: 'side', parents: ['extra'], author: '', subject: '' },
      ...tips.map(id => ({ id, parents: [], author: '', subject: '' })),
      { id: 'extra', parents: [], author: '', subject: '' },
    ],
    new Set(['merge', 'extra', ...tips]),
  );
  assert.deepEqual(
    overlap.get('merge')?.find(link => link.id === 't0'),
    { id: 't0', skipped: false },
  );
  assert.equal(overlap.get('merge')?.filter(link => link.skipped).length, 4);
  assert.ok(overlap.get('merge')?.some(link => link.id === 'extra'));
  // A dashed line to an ancestor that a solid lane already leads to keeps its own dashed lane.
  const shared = layoutGitGraph([
    { id: 'a', parents: ['c'] },
    { id: 'b', parents: ['x', 'c'], skipped: [false, true] },
    { id: 'x', parents: [] },
    { id: 'c', parents: [] },
  ]);
  assert.deepEqual(
    shared.rows[1]?.outgoing.map(edge => [edge.to, Boolean(edge.dashed)]),
    [
      [1, false],
      [2, true],
    ],
  );
  const { rows } = layoutGitGraph([
    { id: 'top', parents: ['main', 'base'], skipped: [true, true] },
    { id: 'main', parents: ['base'] },
    { id: 'base', parents: [] },
  ]);
  assert.deepEqual(
    rows[0]?.outgoing.map(edge => edge.dashed),
    [true, true],
  );
  assert.deepEqual(
    rows[1]?.through.map(edge => edge.dashed),
    [true],
  );
});

test('a search for the person who merges most pull requests draws one lane, not a line per older merge', () => {
  // Newest first: each mainline merge joins a feature branch that forked several merges back; some feature branches
  // merged the mainline into themselves, and every third mainline merge is by someone else.
  const commits: GraphCommit[] = [];
  const merger = (i: number) => (i % 3 ? 'Ada Voorbeeld' : 'Someone Else');
  for (let i = 120; i >= 1; i--) {
    const fork = `M${Math.max(0, i - 1 - (i % 6))}`;
    const back = i % 4 === 0;
    commits.push({ id: `M${i}`, parents: [`M${i - 1}`, back ? `B${i}` : `F${i}`], author: merger(i), subject: '' });
    if (back) commits.push({ id: `B${i}`, parents: [`F${i}`, `M${Math.max(0, i - 2)}`], author: 'Dev', subject: '' });
    commits.push({ id: `F${i}`, parents: [fork], author: 'Dev', subject: '' });
  }
  commits.push({ id: 'M0', parents: [], author: 'Dev', subject: '' });
  // The list is already in graph order: every child comes before its parents.
  const matches = new Set(commits.filter(commit => commit.author === 'Ada Voorbeeld').map(commit => commit.id));
  const links = graphLinks(commits, matches);
  const shown = commits.filter(commit => matches.has(commit.id));
  // Each match draws one line, to the next match down; the oldest has no older match to reach.
  assert.deepEqual(
    shown.map(commit => links.get(commit.id)?.map(link => link.id)),
    shown.map((_, i) => (shown[i + 1] ? [shown[i + 1]?.id] : [])),
  );
  const layout = layoutGitGraph(
    shown.map(commit => ({
      id: commit.id,
      parents: (links.get(commit.id) ?? []).map(link => link.id),
      skipped: (links.get(commit.id) ?? []).map(link => link.skipped),
    })),
  );
  assert.equal(layout.width, 1);
});

test('a graph search asks again while history remains, and stopping it ignores the late answer', async () => {
  const asked: { limit: number; snapshot?: string | undefined }[] = [];
  const later = Promise.withResolvers<GitHistorySearch>();
  const answer = (searched: number, complete: boolean) =>
    stub<GitHistorySearch>({ snapshot: 'same', commits: [], searched, complete, capped: false, more: !complete });
  const graph = createGitGraph({
    read: async () => stub<GitHistoryPage>({ snapshot: 'same', nextCursor: null, commits: [] }),
    find: async (_id, query, signal) => {
      asked.push({ limit: query.limit, snapshot: query.snapshot });
      if (asked.length < 3) return answer(asked.length * 2000, false);
      if (asked.length === 3) return answer(6000, true);
      signal.addEventListener('abort', () => later.reject(new DOMException('Aborted', 'AbortError')));
      return later.promise;
    },
    render: () => {},
  });
  graph.select(stub<Repository>({ id: 'orders', localPath: '/src/orders' }));
  await graph.search({ search: 'login', people: '', type: '' });
  assert.deepEqual(asked, [
    { limit: 50, snapshot: undefined },
    { limit: 50, snapshot: 'same' },
    { limit: 50, snapshot: 'same' },
  ]);
  assert.equal(graph.state.found?.searching, false);
  assert.equal(graph.state.found?.result?.searched, 6000);

  const pending = graph.search({ search: 'other', people: '', type: '' });
  assert.equal(graph.state.found?.searching, true);
  assert.equal(graph.stopSearch(), true);
  await pending;
  assert.equal(graph.state.found?.stopped, true);
  assert.equal(graph.state.found?.error, '');
  void graph.search(null);
  assert.equal(graph.state.found, undefined);
});

test('message bodies cannot exhaust the graph output limit and hide commit subjects', async t => {
  const { local, repo } = checkoutFixture(t);
  const checkoutGit = createCheckoutGit({
    run: (path, args, options) => runGit(path, args, args[0] === 'log' ? { ...options, maxBuffer: 2048 } : options),
  });
  await runGit(local, ['commit', '--allow-empty', '-F', '-'], { input: `Searchable subject\n\n${'a'.repeat(4096)}\n` });
  const page = await checkoutGit.history(repo, null);
  assert.equal(page.commits[0]?.subject, 'Searchable subject');
  assert.ok(page.commits[0]?.authorEmail);
  assert.equal(page.commits[0]?.body, undefined);
  const options = { scope: 'checkout' as const, limit: 50 };
  const found = await checkoutGit.searchHistory(repo, { needles: ['searchable subject'], names: [] }, options);
  assert.equal(found.commits[0]?.subject, 'Searchable subject');
  // A search that finds nothing still says the bodies it could not read were not searched.
  const missed = await checkoutGit.searchHistory(repo, { needles: ['aaaa'], names: [] }, options);
  assert.deepEqual([missed.commits.length, missed.bodiesMissing], [0, true]);
});

test('the graph takes a stored default branch as its base only when it is a full refs/heads/ name', async t => {
  const { local, repo, checkoutGit, advance } = checkoutFixture(t);
  const remoteOnly = advance();
  git(local, 'fetch', 'origin');
  git(local, 'remote', 'set-head', 'origin', '-d');
  git(local, 'switch', '-c', 'topic', '--no-track');
  const ids = async (defaultBranch: string) => (await checkoutGit.history({ ...repo, defaultBranch }, null)).commits.map(row => row.id);
  assert.ok((await ids('refs/heads/main')).includes(remoteOnly));
  assert.ok(!(await ids('main')).includes(remoteOnly));
});

test('rendering Git Graph starts no request; entering it and a state answer that changes its repository do', () => {
  const requested: string[] = [];
  let repos = [stub<Repository>({ id: 'orders', name: 'orders', project: 'Shop', localPath: '/src/orders' })];
  const graph = createGraphController({
    request: fakeRequest(path => {
      requested.push(path);
      return new Promise(() => {});
    }),
    page: stub<HTMLElement>({ addEventListener: () => {} }),
    state: () => ({ enabledRepos: repos, activityRevision: '1', savedGraphFilters: [] }),
    scope: () => null,
    isActive: () => true,
    render: () => {},
    checkout: () => undefined,
    readCheckout: () => {},
    currentView: () => () => true,
    onRepositoryChoice: () => {},
    openMenu: () => '',
  });
  graph.render();
  assert.deepEqual(requested, []);
  graph.enter('activity');
  assert.deepEqual(requested, ['/api/repos/orders/graph']);
  repos = [stub<Repository>({ id: 'billing', name: 'billing', project: 'Shop', localPath: '/src/billing' }), ...repos];
  graph.render();
  graph.render();
  assert.deepEqual(requested, ['/api/repos/orders/graph'], 'a render with another repository first loads nothing');
  graph.sync();
  assert.deepEqual(requested, ['/api/repos/orders/graph', '/api/repos/billing/graph']);
});

test('graph enrichment sends a status ID for each commit, not its English label', () => {
  const sha = 'b'.repeat(40);
  const page = stub<GitHistoryPage>({ commits: [{ id: sha, parents: [], author: 'Ann', subject: 'Release', refs: [], activity: [] }] });
  const event = (id: string, kind: ActivityEvent['kind'], data: ActivityEvent['data']) =>
    stub<ActivityEvent>({ id, kind, time: '2026-11-27T10:00:00.000Z', title: id, data });
  withCommitActivity(page, [
    { sha, event: event('merged', 'pr', { status: 'completed' }) },
    { sha, event: event('abandoned', 'pr', { status: 'abandoned' }) },
    { sha, event: event('partial', 'build', { status: 'completed', result: 'succeededWithIssues' }) },
    { sha, event: event('queued', 'build', { status: 'notStarted' }) },
    { sha, event: event('push', 'push', {}) },
  ]);
  assert.deepEqual(
    page.commits[0]?.activity.map(item => [item.id, item.status]),
    [
      ['merged', 'merged'],
      ['abandoned', 'pr-abandoned'],
      ['partial', 'partially-succeeded'],
      ['queued', 'queued'],
    ],
  );
});

test('graph labels offer a switch only where the branch switch would accept it', async t => {
  const { root, local, remote, source, repo, checkoutGit } = (() => {
    const fixture = checkoutFixture(t);
    return { ...fixture, root: fixture.remote.replace(/repo\.git$/, '') };
  })();
  for (const branch of ['topic', 'unwatched', 'untracked']) git(source, 'push', 'origin', `main:${branch}`);
  git(local, 'fetch', 'origin');
  git(local, 'tag', 'topic');
  git(local, 'branch', '--no-track', 'untracked', 'origin/untracked');
  const watched = ['main', 'topic', 'untracked'];
  const hints = async () => {
    const page = await checkoutGit.history(repo, null, watched);
    return Object.fromEntries(page.commits.flatMap(commit => commit.refs).map(ref => [ref.fullName, ref.branch ?? null]));
  };
  assert.deepEqual(await hints(), {
    'refs/heads/main': 'main',
    // A local branch without the watched upstream is refused by the switch, and so is its remote label.
    'refs/heads/untracked': null,
    'refs/remotes/origin/main': 'main',
    'refs/remotes/origin/topic': 'topic',
    'refs/remotes/origin/unwatched': null,
    'refs/remotes/origin/untracked': null,
    'refs/tags/topic': null,
  });
  assert.equal(
    (await checkoutGit.history(repo, null)).commits[0]?.refs.some(ref => ref.branch),
    false,
  );

  // A fork's labels are never offered; the watched remote still is.
  git(root, 'init', '--bare', '--initial-branch=main', 'fork.git');
  git(local, 'remote', 'add', 'fork', `${root}fork.git`);
  git(local, 'push', 'fork', 'main:topic');
  git(local, 'fetch', 'fork');
  const withFork = await hints();
  assert.equal(withFork['refs/remotes/fork/topic'], null);
  assert.equal(withFork['refs/remotes/origin/topic'], 'topic');

  // Two remotes for the watched repository make the switch refuse a new branch, so no label is offered.
  git(local, 'remote', 'add', 'mirror', remote);
  assert.deepEqual(Object.values(await hints()).filter(Boolean), []);
  git(local, 'remote', 'remove', 'mirror');

  // A remote URL with credentials never matches.
  git(local, 'remote', 'set-url', 'origin', 'https://user:secret@example.test/repo.git');
  assert.deepEqual(Object.values(await hints()).filter(Boolean), []);
});

test('a saved filter keeps its repository across a reload, even when the Activity scope already showed it', () => {
  const stored = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) },
  });
  try {
    const repos = ['alpha', 'beta'].map(id => stub<Repository>({ id, name: id, project: 'Shop', localPath: `/src/${id}` }));
    const filter = {
      id: 'beta-merges',
      name: 'Beta merges',
      filters: { search: '', people: '', type: 'merge', scope: 'checkout' as const, repoId: 'beta' },
    };
    const controller = (scope: string[] | null) =>
      createGraphController({
        request: fakeRequest(() => new Promise(() => {})),
        page: stub<HTMLElement>({ addEventListener: () => {} }),
        state: () => ({ enabledRepos: repos, activityRevision: '1', savedGraphFilters: [filter] }),
        scope: () => scope,
        isActive: () => true,
        render: () => {},
        checkout: () => undefined,
        readCheckout: () => {},
        currentView: () => () => true,
        onRepositoryChoice: () => {},
        openMenu: () => '',
      });
    const scoped = controller(['beta']);
    assert.equal(scoped.selection().repo?.id, 'beta');
    scoped.savedFilters.apply(filter);
    const reloaded = controller(null);
    assert.equal(reloaded.selection().repo?.id, 'beta');
    assert.equal(reloaded.savedFilters.selectedId(), 'beta-merges');
    assert.equal(reloaded.savedFilters.modified(filter.filters, reloaded.savedFilters.current()), false);
  } finally {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  }
});

/** Rejects when `promise` takes longer than two seconds, so a read that never stops fails its test instead of hanging. */
function soon<T>(promise: Promise<T>) {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Still waiting after 2 s.')), 2000).unref()),
  ]);
}

/** A runner whose history reads hang until their request is stopped, counting each read. */
function hangingLogs() {
  const state = { hang: true, logs: 0, started: Promise.withResolvers<AbortSignal | undefined>() };
  const run: GitRunner = (path, args, options) => {
    if (args[0] !== 'log' || !state.hang) return runGit(path, args, options);
    state.logs++;
    state.started.resolve(options?.signal);
    return new Promise((_, reject) =>
      options?.signal?.addEventListener('abort', () => reject(new DOMException('The read was stopped.', 'AbortError'))),
    );
  };
  return { state, run };
}

test('a search whose client left stops reading history, and one still waiting its turn reads nothing', async t => {
  const { local } = checkoutFixture(t);
  for (let i = 0; i < 5; i++) git(local, 'commit', '--allow-empty', '-m', `Change ${i}`);
  const { state, run } = hangingLogs();
  const search = createHistorySearch(run);
  const query = { needles: parseSearchTerms('change'), names: [] };
  const options = (signal?: AbortSignal) => ({
    scope: 'checkout' as const,
    limit: 50,
    switchable: { remote: null, branches: new Set<string>() },
    ...(signal ? { signal } : {}),
  });
  const first = new AbortController();
  const waiting = new AbortController();
  const reading = search(local, 'main', query, options(first.signal));
  await state.started.promise;
  const queued = search(local, 'main', query, options(waiting.signal));
  waiting.abort();
  first.abort();
  await assert.rejects(soon(reading), { name: 'AbortError' });
  await assert.rejects(soon(queued), { name: 'AbortError' });
  assert.equal(state.logs, 1, 'the request that waited its turn started no read');
  // The stopped read added nothing, so the next search reads the whole history once.
  state.hang = false;
  const found = await search(local, 'main', query, options());
  assert.equal(found.commits.length, 5);
  assert.equal(found.searched, 6);
});

test('closing a graph search request stops its Git read', async t => {
  const { repo } = checkoutFixture(t);
  const { state, run } = hangingLogs();
  const store = createStore();
  t.after(() => store.close());
  store.saveRepo(repo);
  const app = testApp({ store, checkoutGit: createCheckoutGit({ run }) });
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const request = new AbortController();
  const answer = keyedFetch()(`http://127.0.0.1:${portOf(app)}/api/repos/${repo.id}/graph/search?search=change`, {
    signal: request.signal,
  });
  const signal = present(await soon(state.started.promise));
  request.abort();
  await assert.rejects(answer);
  if (!signal.aborted) await soon(new Promise(resolve => signal.addEventListener('abort', resolve)));
  assert.equal(signal.aborted, true);
});

/** A runner that allows only `limit` bytes of output for each history read, as a large repository's messages can. */
function smallLogBuffer(limit: number): GitRunner {
  return (path, args, options) => runGit(path, args, args[0] === 'log' ? { ...options, maxBuffer: limit } : options);
}

test('messages too large for one read are read again in smaller parts, so only an oversized message loses its body', async t => {
  const { local, repo } = checkoutFixture(t);
  const body = (text: string, size: number) => `${text}\n${'x'.repeat(size)}`;
  // Oldest first: one message too large on its own, then a small one with the searched text right after it, then two
  // that overflow together with it.
  git(local, 'commit', '--allow-empty', '-m', 'Huge', '-m', body('huge', 10_000));
  git(local, 'commit', '--allow-empty', '-m', 'Marked', '-m', body('needle in the body', 1_000));
  for (let i = 0; i < 2; i++) git(local, 'commit', '--allow-empty', '-m', `Routine ${i}`, '-m', body('routine', 1_000));
  const checkoutGit = createCheckoutGit({ run: smallLogBuffer(4096) });
  const options = { scope: 'checkout' as const, limit: 50 };
  const found = await checkoutGit.searchHistory(repo, { needles: parseSearchTerms('needle in the body'), names: [] }, options);
  assert.deepEqual(
    found.commits.map(commit => commit.subject),
    ['Marked'],
  );
  assert.equal(found.bodiesMissing, true, 'the one oversized message is reported');
  // Without the oversized message, every body is read.
  git(local, 'reset', '--hard', 'HEAD~4');
  git(local, 'commit', '--allow-empty', '-m', 'Plain', '-m', body('plain', 1_000));
  const plain = await checkoutGit.searchHistory(repo, { needles: parseSearchTerms('plain'), names: [] }, options);
  assert.equal(plain.bodiesMissing, false);
  // Graph pages keep their size and know where history continues, even when retries run out and later commits in the
  // page come without bodies.
  for (let i = 0; i < 60; i++) git(local, 'commit', '--allow-empty', '-m', `Page ${i}`, '-m', body('page', 1_000));
  const page = await checkoutGit.history(repo, null);
  assert.equal(page.commits.length, 50);
  assert.ok(page.nextCursor);
  assert.ok(page.commits[0]?.body?.startsWith('page'));
  // The message text kept from one read stays near its output limit: later commits come without bodies rather than
  // holding unbounded text.
  const read = (args: string[], input?: string, maxBuffer?: number) =>
    runGit(local, args, { ...(input === undefined ? {} : { input }), ...(maxBuffer === undefined ? {} : { maxBuffer }) });
  const { commits, more } = await readCommits(read, ['HEAD'], 0, 60, 4096);
  assert.equal(commits.length, 60);
  assert.equal(more, true);
  const kept = commits.reduce((sum, commit) => sum + (commit.body?.length ?? 0), 0);
  assert.ok(kept > 0 && kept <= 2 * 4096, `kept ${kept} bytes of message text`);
  // A range of messages each too large on its own stops retrying after a few reads instead of one read per commit.
  git(local, 'reset', '--hard', 'HEAD~60');
  for (let i = 0; i < 40; i++) git(local, 'commit', '--allow-empty', '-m', `Large ${i}`, '-m', body('large', 5_000));
  let calls = 0;
  const counted = (args: string[], input?: string, maxBuffer?: number) => {
    calls++;
    return read(args, input, maxBuffer);
  };
  const large = await readCommits(counted, ['HEAD'], 0, 40, 4096);
  assert.equal(large.commits.length, 40);
  assert.ok(calls < 40, `${calls} Git reads for 40 oversized messages`);
  // One oversized message in the middle of a range costs only its own body.
  git(local, 'reset', '--hard', 'HEAD~40');
  for (let i = 0; i < 40; i++) git(local, 'commit', '--allow-empty', '-m', `Newer ${i}`, '-m', body('newer', 100));
  // On stdin: a message this long exceeds the Windows command line.
  execFileSync('git', ['-C', local, 'commit', '--allow-empty', '-F', '-'], { input: `Middle\n\n${body('middle', 100_000)}\n` });
  for (let i = 0; i < 40; i++) git(local, 'commit', '--allow-empty', '-m', `Older ${i}`, '-m', body('older', 100));
  let overflows = 0;
  const watched = (args: string[], input?: string, maxBuffer?: number) =>
    read(args, input, maxBuffer).catch((error: unknown) => {
      overflows++;
      throw error;
    });
  const middle = await readCommits(watched, ['HEAD'], 0, 81, 64 * 1024);
  assert.equal(middle.commits.length, 81);
  assert.deepEqual(
    middle.commits.filter(commit => commit.body === undefined).map(commit => commit.subject),
    ['Middle'],
  );
  assert.ok(overflows <= 16, `${overflows} reads overflowed`);
});

test('a shallow checkout deepened during a read answers that history changed, and the next read is clean', async t => {
  const { source, local, repo } = checkoutFixture(t);
  for (let i = 0; i < 3; i++) git(source, 'commit', '--allow-empty', '-m', `Older ${i}`);
  git(source, 'push', 'origin', 'main');
  git(local, 'pull', '--ff-only');
  // Each case starts from its own clone of depth 1, so no case depends on what an earlier fetch left behind.
  const clone = (name: string) => {
    const path = join(dirname(local), name);
    git(dirname(local), 'clone', '--no-local', '--depth=1', join(dirname(local), 'repo.git'), path);
    return { ...repo, localPath: path };
  };
  let deepen = 0;
  let answerEmpty = false;
  const run: GitRunner = async (where, args, options) => {
    // The fetch lands after the graph read its refs and before Git lists the history.
    if (args[0] === 'log' && deepen-- > 0) {
      git(where, 'fetch', '--deepen=2', 'origin');
      // A read that finds no commits can still mark the history complete, so it is checked as well.
      if (answerEmpty) return '';
    }
    return runGit(where, args, options);
  };
  const checkoutGit = createCheckoutGit({ run });
  const options = { scope: 'checkout' as const, limit: 50 };
  const query = { needles: parseSearchTerms('older'), names: [] };
  deepen = 1;
  answerEmpty = true;
  await assert.rejects(checkoutGit.searchHistory(clone('empty-read'), query, options), { code: 'GRAPH_CHANGED' });
  answerEmpty = false;
  const shallow = clone('deepened');
  deepen = 1;
  await assert.rejects(checkoutGit.searchHistory(shallow, query, options), { code: 'GRAPH_CHANGED' });
  const after = await checkoutGit.searchHistory(shallow, query, options);
  assert.equal(after.commits.length, 3);
  assert.equal(after.searched, 3);
  deepen = 1;
  await assert.rejects(checkoutGit.history(shallow, null), { code: 'GRAPH_CHANGED' });
  assert.equal((await checkoutGit.history(shallow, null)).commits.length, 4, 'all four commits, now that the clone is complete');
});

test('a search of a checkout with no commits finishes at once', async t => {
  const { local } = checkoutFixture(t);
  const empty = join(dirname(local), 'empty');
  git(dirname(local), 'init', '--initial-branch=main', empty);
  const search = createHistorySearch(runGit);
  const found = await search(
    empty,
    'main',
    { needles: parseSearchTerms('anything'), names: [] },
    {
      scope: 'checkout',
      limit: 50,
      switchable: { remote: null, branches: new Set() },
    },
  );
  assert.deepEqual([found.commits.length, found.complete, found.more], [0, true, false]);
});

/** A history of `length` commits written in one fast-import stream; `message(i)` names the i-th newest. */
function longHistory(t: Pick<import('node:test').TestContext, 'after'>, length: number, message: (newest: number) => string) {
  const { local } = checkoutFixture(t);
  const path = join(dirname(local), 'long');
  git(dirname(local), 'init', '--initial-branch=main', path);
  const commits = Array.from({ length }, (_, i) => {
    const text = message(length - 1 - i) + '\n';
    return `commit refs/heads/main\nmark :${i + 1}\ncommitter Test <test@example.test> ${1_500_000_000 + i} +0000\ndata ${Buffer.byteLength(text)}\n${text}${i ? `from :${i}\n` : ''}`;
  });
  execFileSync('git', ['-C', path, 'fast-import', '--quiet'], { input: commits.join('\n') + '\n' });
  return path;
}

const searchOptions = { scope: 'checkout' as const, limit: 50, switchable: { remote: null, branches: new Set<string>() } };

test('a search reads a long history in a few growing reads that follow on from each other', async t => {
  const path = longHistory(t, 20_000, newest => `Commit ${newest}`);
  const reads: [number, number, number][] = [];
  const run: GitRunner = (path, args, options) => {
    const value = (name: string) => Number(args.find(arg => arg.startsWith(`--${name}=`))?.split('=')[1]);
    if (args[0] === 'log') reads.push([value('skip'), value('max-count'), options?.maxBuffer ?? 0]);
    return runGit(path, args, options);
  };
  const search = createHistorySearch(run);
  let found: GitHistorySearch | undefined;
  for (let requests = 0; !found?.complete && requests < 20; requests++)
    found = await search(path, 'main', { needles: parseSearchTerms('Commit 19999'), names: [] }, searchOptions);
  assert.equal(found?.complete, true);
  assert.equal(found?.searched, 20_000);
  // Reads of 2,000, 2,000, 4,000, 8,000 and 16,000, which reaches the end, instead of ten reads of 2,000; each asks for one more
  // commit than it keeps, to see whether history continues. A read of 2,000 keeps its 32 MiB of output, and larger reads
  // as much for each 2,000 commits.
  const MiB = 1024 * 1024;
  assert.deepEqual(reads, [
    [0, 2001, 32 * MiB],
    [2000, 2001, 32 * MiB],
    [4000, 4001, 64 * MiB],
    [8000, 8001, 128 * MiB],
    [16000, 16001, 256 * MiB],
  ]);
  assert.deepEqual(
    found?.commits.map(commit => commit.subject),
    ['Commit 19999'],
  );
});

test('long messages early in a large read do not cost the bodies of short messages later in it', async t => {
  // Newest first: 4,000 short messages, 65 long ones, then short ones; one at 6,500 has the searched text in its body.
  const path = longHistory(t, 8_000, newest =>
    newest >= 4000 && newest < 4065 ? 'Long' : newest === 6500 ? 'Short\n\nneedle in the body' : 'Short',
  );
  // Each long message is a MiB, as a generated changelog can be; the runner keeps Git's output limit.
  const pad = 'x'.repeat(1024 * 1024);
  const run: GitRunner = async (path, args, options) => {
    const output = await runGit(path, args, args[0] === 'log' ? { ...options, maxBuffer: Infinity } : options);
    if (args[0] !== 'log' || !args.some(arg => arg.endsWith('%x00%b'))) return output;
    const padded = output.split('\0Long\0').join(`\0Long\0${pad}`);
    if (padded.length > (options?.maxBuffer ?? Infinity))
      throw Object.assign(new Error('maxBuffer exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    return padded;
  };
  const search = createHistorySearch(run);
  let found: GitHistorySearch | undefined;
  for (let requests = 0; !found?.complete && requests < 20; requests++)
    found = await search(path, 'main', { needles: parseSearchTerms('needle in the body'), names: [] }, searchOptions);
  assert.equal(found?.complete, true);
  assert.deepEqual(
    found?.commits.map(commit => commit.subject),
    ['Short'],
  );
  assert.equal(found?.bodiesMissing, true, 'some long messages lose their bodies, as before');
});

test('a history change during a larger read that loses message bodies is reported, even when it was the only read', async t => {
  const path = longHistory(t, 8_000, newest => (newest >= 4000 && newest < 4065 ? 'Long' : 'Short'));
  const pad = 'x'.repeat(1024 * 1024);
  let reads = 0;
  const run: GitRunner = async (path, args, options) => {
    const output = await runGit(path, args, args[0] === 'log' ? { ...options, maxBuffer: Infinity } : options);
    if (args[0] !== 'log' || !args.some(arg => arg.endsWith('%x00%b'))) return output;
    reads++;
    // The second read uses up the first request's time, so the next request starts with the read of 4,000.
    if (reads === 2) t.mock.timers.tick(1100);
    if (args.includes('--max-count=4001') && reads === 3) {
      // The branch moves while that read runs, and the read outlasts its request's time.
      const tree = git(path, 'rev-parse', 'main^{tree}');
      const next = git(
        path,
        '-c',
        'user.email=test@example.test',
        '-c',
        'user.name=Test',
        'commit-tree',
        tree,
        '-p',
        'main',
        '-m',
        'Moved',
      );
      git(path, 'update-ref', 'refs/heads/main', next);
      t.mock.timers.tick(1100);
    }
    const padded = output.split('\0Long\0').join(`\0Long\0${pad}`);
    if (padded.length > (options?.maxBuffer ?? Infinity))
      throw Object.assign(new Error('maxBuffer exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    return padded;
  };
  // The clock moves only where the test says, so a slow machine cannot end a request early.
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const search = createHistorySearch(run);
  const query = { needles: parseSearchTerms('nothing matches'), names: [] };
  const first = await search(path, 'main', query, searchOptions);
  assert.equal(first.searched, 4000);
  await assert.rejects(search(path, 'main', query, searchOptions), { code: 'GRAPH_CHANGED' });
});

test('a plain search of two or more words finds authors by word starts, the same people on Git Graph and Activity', async t => {
  const { local } = checkoutFixture(t);
  const authors = ['Ada Voorbeeld', 'Joost de Proef', 'José van Dijk', 'Jo Dij', 'Fixel Loginov', 'Ali Veli'];
  for (const name of authors) git(local, 'commit', '--allow-empty', `--author=${name} <test@example.test>`, '-m', `Work by ${name}`);
  // A subject holding the same words: only a name matches by word starts, so this commit stays out.
  git(local, 'commit', '--allow-empty', '--author=Chris <test@example.test>', '-m', 'joost x proef');
  const search = createHistorySearch(runGit);
  const graph = async (text: string) => {
    const found = await search(local, 'main', { needles: parseSearchTerms(text), names: [] }, searchOptions);
    return found.commits.map(commit => commit.author).sort();
  };
  const store = createStore();
  t.after(() => store.close());
  store.saveRepo(stub<Repository>({ id: 'repo', name: 'Repo' }));
  store.insertEvents(
    [...authors, 'Chris'].map(actor => ({
      id: actor,
      repoId: 'repo',
      kind: 'push' as const,
      title: actor === 'Chris' ? 'joost x proef' : `Work by ${actor}`,
      summary: '',
      branch: 'main',
      actor,
      time: '2026-11-17T10:00:00Z',
      observedAt: '2026-11-17T10:00:00Z',
      // A push to the default branch, so Activity shows it.
      data: { refUpdates: [{ name: 'refs/heads/main', oldObjectId: 'a'.repeat(40), newObjectId: 'b'.repeat(40) }] },
    })),
  );
  const activity = (text: string) =>
    store
      .queryActivity({ search: text })
      .items.flatMap(item => item.eventIds)
      .sort();
  for (const [text, people] of [
    ['ada voorbeeld, joost proef', ['Ada Voorbeeld', 'Joost de Proef']],
    ['jo dij', ['Jo Dij', 'José van Dijk']],
    ['jose dijk', ['José van Dijk']],
    ['j proef', ['Joost de Proef']],
    ['proef joost', []],
    // Word starts can match a name by chance; that only adds results, and the author marks show why.
    ['fix login', ['Fixel Loginov']],
    ['dijk', ['José van Dijk']],
  ] as const) {
    assert.deepEqual(await graph(text), people, `Git Graph: ${text}`);
    assert.deepEqual(activity(text), people, `Activity: ${text}`);
  }
});

test('a search term that matches an author by word starts marks those words', () => {
  const commit = { id: 'a'.repeat(40), subject: 'Work', author: 'Joost de Proef', authorEmail: 'd@example.test', body: '', refs: [] };
  const marks = (needle: string) => graphHighlights(stub<GitHistoryPage['commits'][number]>(commit), [needle], []).get('author');
  assert.deepEqual(marks('joost proef'), [
    [0, 5],
    [9, 14],
  ]);
  assert.deepEqual(marks('Joo Pro'), [
    [0, 3],
    [9, 12],
  ]);
  assert.equal(marks('proef joost'), undefined);
  // Without a space a term is only ever found as one piece of text, so nothing else is marked.
  assert.equal(marks('joost-proef'), undefined);
});
