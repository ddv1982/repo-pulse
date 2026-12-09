import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../server/store.ts';
import type { ActivityEvent, EventData } from '../src/activity.ts';
import { repo as watchedRepo } from './fixtures/repository.ts';

const main = 'refs/heads/main';
const feature = 'refs/heads/feature';
const time = (minute: number) => new Date(Date.UTC(2026, 10, 26, 13, minute)).toISOString();
const event = (id: string, minute: number, kind: ActivityEvent['kind'], data: EventData): ActivityEvent => ({
  id,
  repoId: 'one',
  time: time(minute),
  observedAt: time(minute),
  kind,
  data,
});
const repo = { ...watchedRepo, defaultBranch: main };
const pr = (id: string, minute: number, fields: EventData = {}) =>
  event(id, minute, 'pr', { pullRequestId: 1, status: 'active', sourceRefName: feature, targetRefName: main, ...fields });
const push = (id: string, minute: number, ref: string, tip: string) =>
  event(id, minute, 'push', { refUpdates: [{ name: ref, oldObjectId: 'a'.repeat(40), newObjectId: tip }] });
const ids = (items: ActivityEvent[]) => items.map(item => item.id);

test('highlights are selected before pagination, with a shared unread scope and pinned late merge evidence', () => {
  const store = createStore();
  store.saveRepo(repo);
  const landing = 'b'.repeat(40);
  store.insertEvents([
    pr('draft', 1, { isDraft: true }),
    pr('ready', 2),
    pr('preview-only', 3, { previewCommit: 'preview' }),
    push('direct', 4, main, 'c'.repeat(40)),
    push('landing-push', 5, main, landing),
    push('routine', 6, feature, 'd'.repeat(40)),
  ]);
  const page = store.queryActivity({ limit: 1 });
  assert.deepEqual(ids(page.items), ['landing-push']);
  assert.equal(page.total, 3);
  assert.equal(page.newItems, 3);
  assert.ok(page.nextCursor);
  store.insertEvents([pr('merge', 7, { status: 'completed', mergeStrategy: 'squash', mergeCommit: landing })]);
  assert.deepEqual(ids(store.queryActivity({ limit: 2, cursor: page.nextCursor }).items), ['direct', 'ready']);
  assert.deepEqual(ids(store.queryActivity().items), ['merge', 'direct', 'ready']);
  assert.deepEqual(ids(store.queryActivity({ view: 'new', activityFilter: 'push' }).items), ['direct']);
  assert.deepEqual(store.queryActivity({ search: 'routine' }).items, []);
  const unseen = store.queryActivity.unseenIds({ through: page.asOf });
  assert.deepEqual([...unseen].sort(), ['direct', 'landing-push', 'ready']);
  store.acknowledge(unseen);
  assert.deepEqual(ids(store.queryActivity({ view: 'new' }).items), ['merge']);
  assert.equal(store.getEvent('routine')?.seen, false);
  const merge = store.getEvent('merge');
  assert.ok(merge);
  assert.ok(ids(store.relatedActivity(merge)).includes('landing-push'));
  store.close();
});

test('historical terminal PRs stay seen and live transitions preserve separate milestones', () => {
  const store = createStore();
  store.saveRepo(repo);
  const approved = [{ name: 'Required', vote: 10, required: true }];
  store.insertEvents([
    { ...pr('old-active', 1, { pullRequestId: 2 }), imported: true },
    { ...pr('old-merge', 2, { pullRequestId: 3, status: 'completed' }), imported: true },
    pr('ready', 3),
    pr('retargeted', 4, { targetRefName: 'refs/heads/release' }),
    pr('blocked', 5, { targetRefName: 'refs/heads/release', voteChanges: [{ name: 'Required', vote: -5 }] }),
    pr('approval', 6, { targetRefName: 'refs/heads/release', reviewers: approved, voteChanges: approved }),
    pr('abandoned', 7, { status: 'abandoned' }),
    pr('reopened', 8),
  ]);
  assert.deepEqual(
    store.queryActivity().items.map(item => item.highlight),
    ['reopened', 'abandoned', 'review-approved', 'review-blocked', 'retargeted', 'review-ready', 'merged', 'open'],
  );
  assert.equal(store.queryActivity({ view: 'new' }).total, 6);
  store.close();
});

const run = (id: string, minute: number, definition: number, result: string, revision: string, fields: EventData = {}) =>
  event(id, minute, 'build', {
    buildId: Number(id),
    definition: { id: definition },
    result,
    status: 'completed',
    sourceBranch: 'refs/pull/1/merge',
    sourceVersion: revision,
    buildStartedAt: time(minute),
    ...fields,
  });

test('CI rolls up exact and known later revisions by pipeline, with attempts reachable through the PR', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([
    pr('ready', 1, { previewCommit: 'old' }),
    run('1', 2, 1, 'failed', 'old'),
    run('2', 3, 1, 'failed', 'old'),
    run('3', 4, 2, 'succeeded', 'old'),
    pr('new-preview', 5, { previewCommit: 'new' }),
    run('4', 6, 1, 'succeeded', 'new'),
    run('5', 7, 1, 'failed', 'new'),
    run('6', 8, 1, 'failed', 'new', { sourceBranch: main }),
    run('7', 9, 1, 'failed', 'unknown', { sourceBranch: 'refs/pull/2/merge' }),
  ]);
  assert.deepEqual(ids(store.queryActivity().items), ['7', '6', 'ready', '1']);
  const reviewed = store.queryActivity().items.find(item => item.id === 'ready');
  assert.ok(reviewed?.relatedCi?.some(ci => ci.id === '4' && ci.outcome === 'passing again'));
  assert.equal(store.queryActivity().items.find(item => item.id === '1')?.ciHost, 'ready');
  const host = store.getEvent('ready');
  assert.ok(host);
  assert.ok(ids(store.relatedActivity(host)).includes('2'));
  assert.equal(store.getEvent('2')?.seen, false);
  store.close();
});

test('a verified landing run leads validation history and an off-cap failing pipeline stays visible', () => {
  const store = createStore();
  store.saveRepo(repo);
  const landing = { sourceBranch: main, reason: 'individualCI' };
  store.insertEvents([
    pr('ready', 1, { previewCommit: 'preview' }),
    run('1', 2, 1, 'failed', 'preview'),
    pr('merge', 3, { status: 'completed', mergeCommit: 'landed' }),
    run('2', 4, 2, 'succeeded', 'landed', landing),
  ]);
  const merge = () => store.queryActivity({ search: 'main' }).items.find(item => item.id === 'merge');
  assert.deepEqual(
    merge()?.ciSummary?.results.map(result => [result.run.id, result.tone]),
    [['2', 'ok']],
  );
  assert.equal(merge()?.ciSummary?.historyCount, 1);
  store.insertEvents([
    run('3', 5, 3, 'failed', 'landed', landing),
    ...Array.from({ length: 7 }, (_, index) => run(String(index + 4), index + 6, 2, 'succeeded', 'landed', landing)),
    run('11', 13, 3, 'succeeded', 'landed', { ...landing, reason: 'schedule' }),
  ]);
  assert.deepEqual(
    merge()?.ciSummary?.results.map(result => [result.run.id, result.tone]),
    [
      ['3', 'crit'],
      ['10', 'ok'],
    ],
  );
  assert.ok(!merge()?.relatedCi?.some(run => run.id === '11'));
  assert.equal(merge()?.ciSummary?.historyCount, 8);
  store.close();
});

test('a failing pipeline headlines next to the current pass of another pipeline', () => {
  const store = createStore();
  store.saveRepo(repo);
  const landing = { sourceBranch: main, reason: 'individualCI' };
  const dbtBuild = { ...landing, definition: { id: 1, name: 'dbt-build' } };
  const adfDeploy = { ...landing, definition: { id: 2, name: 'adf-deploy' } };
  store.insertEvents([
    pr('ready', 1, { previewCommit: 'preview' }),
    pr('merge', 2, { status: 'completed', mergeCommit: 'landed' }),
    run('1', 3, 1, 'failed', 'landed', dbtBuild),
    run('2', 4, 2, 'succeeded', 'landed', adfDeploy),
    run('3', 5, 2, 'succeeded', 'landed', adfDeploy),
  ]);
  const merge = store.queryActivity().items.find(item => item.id === 'merge');
  assert.deepEqual(
    merge?.ciSummary?.results.map(result => [result.run.id, result.run.outcome, result.tone]),
    [
      ['1', 'failed', 'crit'],
      ['3', 'passed', 'ok'],
    ],
  );
  assert.equal(merge?.ciSummary?.historyCount, 1);
  store.close();
});

test('new linked CI brings a seen merge back as one unread row with both pipeline results', () => {
  const store = createStore();
  store.saveRepo(repo);
  const landing = { sourceBranch: main, reason: 'individualCI' };
  store.insertEvents([
    { ...pr('merge', 1, { status: 'completed', mergeCommit: 'landed' }), seen: true },
    push('later-change', 2, main, 'different'),
    run('1', 3, 1, 'failed', 'landed', landing),
    run('2', 4, 2, 'succeeded', 'landed', landing),
  ]);
  const unread = store.queryActivity({ view: 'new', limit: 1 });
  assert.deepEqual(ids(unread.items), ['merge']);
  assert.equal(unread.total, 2);
  assert.deepEqual(unread.items[0]?.unseenIds, ['1']);
  assert.equal(unread.items[0]?.ciUpdateTime, Date.parse(time(3)));
  assert.deepEqual(
    unread.items[0]?.ciSummary?.results.map(({ run }) => [run.id, run.outcome]),
    [
      ['1', 'failed'],
      ['2', 'passed'],
    ],
  );
  assert.deepEqual(ids(store.queryActivity({ view: 'new', cursor: unread.nextCursor! }).items), ['later-change']);
  assert.deepEqual(ids(store.queryActivity({ activityFilter: 'status:failed' }).items), ['1']);
  assert.equal(unread.newBuildCounts?.failed, 1);
  assert.equal(unread.newCounts?.pr ?? 0, 0);
  assert.equal(unread.newCounts?.build, 1);
  assert.ok(store.queryActivity().filterOptions?.includes('status:failed'));
  assert.deepEqual(ids(store.queryActivity({ activityFilter: 'build' }).items), ['2', '1']);
  assert.deepEqual([...store.queryActivity.unseenIds({ through: unread.asOf })].sort(), ['1', 'later-change']);
  store.acknowledge(['1']);
  assert.equal(store.getEvent('2')?.seen, false);
  assert.deepEqual(ids(store.queryActivity({ view: 'new' }).items), ['later-change']);
  assert.deepEqual(ids(store.queryActivity().items), ['merge', 'later-change']);
  store.close();
});

test('a PR milestone after linked CI keeps its own timestamp', () => {
  const store = createStore();
  store.saveRepo(repo);
  const reviewer = { name: 'Jo', required: true, vote: 10 };
  store.insertEvents([
    pr('ready', 1, { previewCommit: 'preview' }),
    run('1', 2, 1, 'failed', 'preview'),
    pr('approved', 3, { previewCommit: 'preview', reviewers: [reviewer], voteChanges: [reviewer] }),
  ]);
  const approved = store.queryActivity({ view: 'new' }).items[0];
  assert.equal(approved?.id, 'approved');
  assert.equal(approved.time, time(3));
  assert.equal(approved.ciUpdateTime, undefined);
  assert.deepEqual(approved.unseenIds, ['approved', '1']);
  assert.equal(approved.ciSummary?.results[0]?.run.time, time(2));
  store.close();
});

test('a failure that starts before a recorded merge keeps the existing alert scope and host link', () => {
  const store = createStore();
  store.saveRepo(repo);
  const release = 'refs/heads/release';
  store.insertEvents([
    pr('merge', 5, { status: 'completed', mergeCommit: 'landed' }),
    pr('release-merge', 6, { pullRequestId: 2, status: 'completed', targetRefName: release, mergeCommit: 'released' }),
    run('1', 7, 1, 'failed', 'landed', { sourceBranch: main, reason: 'individualCI', buildStartedAt: time(4) }),
    run('2', 8, 1, 'failed', 'released', { sourceBranch: release, reason: 'individualCI', buildStartedAt: time(4) }),
  ]);
  const { items } = store.queryActivity();
  assert.deepEqual(ids(items), ['1', 'release-merge', 'merge']);
  assert.equal(items[0]?.ciHost, 'merge');
  assert.equal(items.find(item => item.id === 'merge')?.relatedCi?.[0]?.id, '1');
  store.close();
});

test('only a unique tested push hosts branch CI, and unmatched failures stay visible', () => {
  const store = createStore();
  store.saveRepo(repo);
  const automatic = { sourceBranch: main, reason: 'individualCI' };
  store.insertEvents([
    push('direct', 1, main, 'tested'),
    push('ambiguous-a', 2, main, 'ambiguous'),
    push('ambiguous-b', 3, main, 'ambiguous'),
    run('1', 4, 1, 'failed', 'tested', automatic),
    run('2', 5, 2, 'succeeded', 'tested', automatic),
    run('3', 6, 1, 'failed', 'tested', { ...automatic, reason: 'schedule' }),
    run('4', 7, 1, 'failed', 'ambiguous', automatic),
    run('5', 8, 1, 'failed', 'unmatched', automatic),
    run('6', 9, 1, 'failed', 'tested', { ...automatic, buildStartedAt: '' }),
  ]);
  const page = store.queryActivity();
  assert.deepEqual(ids(page.items), ['6', '5', '4', '3', 'direct', 'ambiguous-b', 'ambiguous-a']);
  const direct = page.items.find(item => item.id === 'direct');
  assert.deepEqual(
    direct?.ciSummary?.results.map(({ run }) => [run.id, run.outcome]),
    [
      ['1', 'failed'],
      ['2', 'passed'],
    ],
  );
  assert.deepEqual(direct?.unseenIds, ['1', 'direct']);
  store.close();
});

test('a pipeline with a problem in one phase does not also headline its pass from another phase', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([
    pr('ready', 1, { previewCommit: 'preview' }),
    run('1', 2, 1, 'succeeded', 'preview'),
    run('2', 3, 2, 'succeeded', 'preview'),
    pr('merge', 4, { status: 'completed', mergeCommit: 'landed' }),
    run('3', 5, 1, 'failed', 'landed', { sourceBranch: main, reason: 'manual' }),
  ]);
  const merge = store.queryActivity().items.find(item => item.id === 'merge');
  const headline = merge?.ciSummary?.results.map(result => [result.run.id, result.tone]) ?? [];
  assert.equal(headline[0]?.join(), '3,crit');
  assert.ok(!headline.some(([id]) => id === '1'), `pipeline 1 passed validation but failed after landing: ${JSON.stringify(headline)}`);
  assert.ok(
    headline.some(([id]) => id === '2'),
    `another pipeline's pass still headlines: ${JSON.stringify(headline)}`,
  );
  store.close();
});

test('a pipeline that passes a retry of its failed revision keeps the recovered outcome', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([
    pr('ready', 1, { previewCommit: 'preview' }),
    run('1', 2, 1, 'failed', 'preview'),
    run('2', 3, 1, 'succeeded', 'preview'),
  ]);
  const ready = store.queryActivity().items.find(item => item.id === 'ready');
  assert.deepEqual(
    ready?.ciSummary?.results.map(result => [result.run.id, result.run.outcome, result.tone]),
    [['2', 'passing again', 'ok']],
  );
  assert.equal(ready?.ciSummary?.historyCount, 1);
  assert.deepEqual(
    ready?.relatedCi?.map(ci => [ci.id, ci.outcome]),
    [
      ['2', 'passing again'],
      ['1', 'failed'],
    ],
  );
  store.close();
});

test('a manual run alone cannot hide validation failure, but a verified landing retry can recover its pipeline', () => {
  const store = createStore();
  store.saveRepo(repo);
  const landing = { sourceBranch: main };
  const result = () => store.queryActivity().items.find(item => item.id === 'merge')?.ciSummary?.results[0];
  store.insertEvents([
    pr('ready', 1, { previewCommit: 'preview' }),
    run('1', 2, 1, 'failed', 'preview'),
    pr('merge', 3, { status: 'completed', mergeCommit: 'landed' }),
    run('2', 4, 2, 'succeeded', 'landed', { ...landing, reason: 'manual' }),
  ]);
  assert.equal(result()?.run.id, '1');
  store.insertEvents([run('3', 5, 2, 'failed', 'landed', { ...landing, reason: 'individualCI' })]);
  assert.equal(result()?.run.id, '3');
  store.insertEvents([run('4', 6, 2, 'succeeded', 'landed', { ...landing, reason: 'manual' })]);
  assert.equal(result()?.run.id, '4');
  assert.equal(result()?.tone, 'ok');
  store.insertEvents([run('5', 7, 3, 'failed', 'landed', { ...landing, reason: 'manual' })]);
  assert.equal(result()?.run.id, '5');
  store.insertEvents([run('6', 8, 3, 'succeeded', 'landed', { ...landing, reason: 'manual' })]);
  assert.equal(result()?.run.id, '4');

  store.insertEvents([
    pr('another-merge', 9, { pullRequestId: 2, status: 'completed', mergeCommit: 'another' }),
    run('7', 10, 3, 'succeeded', 'another', { ...landing, reason: 'manual' }),
  ]);
  const manualOnly = store.queryActivity().items.find(item => item.id === 'another-merge')?.ciSummary?.results[0];
  assert.equal(manualOnly?.note, 'trigger unverified');
  assert.equal(manualOnly?.tone, 'neutral');
  store.close();
});

test('CI heads by revision and start evidence, and a pending retry keeps the last failure visible', () => {
  const store = createStore();
  store.saveRepo(repo);
  const summary = () => store.queryActivity().items.find(item => item.id === 'ready')?.ciSummary?.results;
  store.insertEvents([
    pr('ready', 1, { previewCommit: 'preview' }),
    run('1', 15, 1, 'succeeded', 'preview', { buildStartedAt: time(10) }),
    run('2', 4, 1, 'failed', 'preview', { buildStartedAt: time(2) }),
  ]);
  assert.equal(summary()?.[0]?.run.id, '1');
  store.insertEvents([
    run('3', 13, 1, 'failed', 'preview', { buildStartedAt: time(11) }),
    run('4', 14, 1, '', 'preview', { status: 'inProgress' }),
  ]);
  assert.deepEqual(
    summary()?.map(result => [result.run.id, result.tone]),
    [
      ['3', 'crit'],
      ['4', 'neutral'],
    ],
  );
  store.insertEvents([
    pr('reviewers-updated', 16, { previewCommit: 'preview', reviewers: [{ name: 'Pat', vote: 5 }] }),
    run('5', 17, 1, 'succeeded', 'preview', { buildStartedAt: '' }),
  ]);
  assert.equal(summary()?.[0]?.note, 'retry order unknown');
  store.insertEvents([
    pr('new-preview', 22, { previewCommit: 'updated' }),
    run('6', 20, 1, 'failed', 'updated', { buildStartedAt: time(16) }),
    run('7', 21, 1, 'succeeded', 'unrecorded', { buildStartedAt: time(17) }),
  ]);
  assert.deepEqual(
    summary()?.map(result => [result.run.id, result.tone]),
    [['6', 'crit']],
  );
  store.insertEvents([run('8', 23, 1, 'succeeded', 'updated', { buildStartedAt: time(22) })]);
  assert.deepEqual(
    summary()?.map(result => [result.run.id, result.tone]),
    [['8', 'ok']],
  );
  store.insertEvents([run('9', 25, 1, 'failed', 'unrecorded', { buildStartedAt: time(24) })]);
  assert.equal(summary()?.[0]?.note, 'revision unknown');
  assert.equal(summary()?.[0]?.tone, 'warn');
  store.close();
});

test('prefers a live merge, adopts delayed landing SHA and leaves later pushes to that SHA visible', () => {
  const store = createStore();
  store.saveRepo(repo);
  const landing = 'b'.repeat(40);
  store.insertEvents([
    { ...pr('history-merge', 3, { pullRequestId: '1', status: 'completed', mergeCommit: landing }), imported: true },
    push('actual-push', 2, main, landing),
    pr('live-merge', 3, { status: 'completed' }),
    pr('new-evidence', 4, { status: 'completed', mergeCommit: landing }),
    push('later-reset', 60, main, landing),
  ]);
  const page = store.queryActivity();
  assert.deepEqual(ids(page.items), ['later-reset', 'live-merge']);
  assert.equal(page.items.find(item => item.id === 'live-merge')?.data?.mergeCommit, landing);
  assert.equal(page.newItems, 2);
  assert.equal(store.getEvent('later-reset')?.data?.mergeEvidence?.prs?.length, 1);
  store.saveRewriteResult({ eventId: 'later-reset', jobId: 'check-reset', rewrite: { ref: main, status: 'rewrite', dropped: 2 } });
  const reset = store.queryActivity().items.find(item => item.id === 'later-reset');
  assert.equal(reset?.highlight, 'rewrite');
  assert.deepEqual(reset?.data?.mergeEvidence?.prs, []);
  assert.equal(reset?.data?.mergeEvidence?.rewrite?.[0]?.dropped, 2);

  store.close();
});

test('a live draft transition after an import is shown once and a late build snapshot keeps the full failure group', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.saveRepo({ ...repo, id: 'two' });
  store.insertEvents([
    { ...pr('imported-draft', 1, { isDraft: true }), imported: true },
    pr('ready', 2, { previewCommit: 'head' }),
    run('1', 4, 1, 'failed', 'head'),
    { ...run('older-running', 3, 1, '', 'head', { buildId: 1, status: 'inProgress' }) },
    { ...run('2', 5, 1, 'succeeded', 'head'), repoId: 'two' },
  ]);
  const page = store.queryActivity({ activityFilter: 'status:failed' });
  assert.deepEqual(ids(page.items), ['1']);
  assert.deepEqual(page.items[0]?.unseenIds, ['1', 'older-running']);
  assert.deepEqual(
    store.queryActivity().items.map(item => item.highlight),
    ['review-ready'],
  );
  assert.deepEqual(store.queryActivity().items[0]?.unseenIds.sort(), ['1', 'older-running', 'ready']);
  const unseen = store.queryActivity.unseenIds({ activityFilter: 'status:failed', through: page.asOf });
  store.acknowledge(unseen);
  assert.ok(store.getEventGroup('1').every(event => event.seen));
  store.close();
});

test('an unverified failure does not claim recovery or mute a later verified regression', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([
    pr('ready', 1, { previewCommit: 'known' }),
    run('1', 2, 1, 'failed', 'unknown'),
    run('2', 3, 1, 'failed', 'other-unknown'),
    run('3', 4, 1, 'succeeded', 'known'),
    run('4', 5, 1, 'failed', 'known'),
    run('5', 6, 1, 'failed', 'orphan', { sourceBranch: 'refs/pull/2/merge' }),
    run('6', 7, 1, 'failed', 'orphan', { sourceBranch: 'refs/pull/2/merge' }),
  ]);
  const page = store.queryActivity();
  assert.deepEqual(ids(page.items), ['5', 'ready', '1']);
  assert.equal(page.items.find(item => item.id === 'ready')?.relatedCi?.find(ci => ci.id === '3')?.outcome, 'passed');
  store.close();
});

test('a pass on a known revision does not break deduplication or recovery on a subsequent unrecorded revision', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([
    pr('ready', 1, { previewCommit: 'known' }),
    run('1', 2, 1, 'failed', 'unknown-old'),
    run('2', 3, 1, 'succeeded', 'known'),
    run('3', 4, 1, 'failed', 'unknown-new'),
    run('4', 5, 1, 'failed', 'unknown-new'),
    run('5', 6, 1, 'succeeded', 'unknown-new'),
    run('6', 7, 1, 'failed', 'known'),
    run('7', 8, 1, 'succeeded', 'known'),
  ]);
  const page = store.queryActivity();
  assert.deepEqual(ids(page.items), ['ready', '3', '1']);
  const ci = page.items.find(item => item.id === 'ready')?.relatedCi ?? [];
  assert.equal(ci.find(run => run.id === '5')?.outcome, 'passing again');
  assert.equal(ci.find(run => run.id === '7')?.outcome, 'passing again');
  store.close();
});

test('first live approval after an imported baseline needs a recorded vote change', () => {
  const store = createStore();
  store.saveRepo(repo);
  const reviewers = [{ name: 'Required', vote: 10, required: true }];
  store.insertEvents([
    { ...pr('baseline', 1, { reviewers: [{ name: 'Required', vote: 0, required: true }] }), imported: true },
    pr('announcement', 2, { reviewers, voteChanges: reviewers }),
    pr('other-pr', 3, { pullRequestId: 2 }),
    pr('new-preview', 4, { pullRequestId: 2, reviewers, voteChanges: [], previewCommit: 'sha' }),
  ]);
  assert.deepEqual(ids(store.queryActivity().items), ['other-pr', 'announcement']);
  assert.equal(store.queryActivity().items.find(item => item.id === 'announcement')?.highlight, 'review-approved');
  store.close();
});

test('a PR already open before monitoring stays in Highlights until a live milestone or closure replaces it', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([
    { ...pr('open', 1, { sourceCommit: 'head' }), imported: true },
    { ...pr('draft', 2, { pullRequestId: 2, isDraft: true }), imported: true },
    { ...pr('before-merge', 3, { pullRequestId: 3 }), imported: true },
    pr('merged-live', 4, { pullRequestId: 3, status: 'completed' }),
    { ...pr('before-draft', 5, { pullRequestId: 4 }), imported: true },
    pr('now-draft', 6, { pullRequestId: 4, isDraft: true }),
    { ...pr('before-retarget', 7, { pullRequestId: 5 }), imported: true },
    pr('retargeted', 8, { pullRequestId: 5, targetRefName: 'refs/heads/release' }),
  ]);
  const page = store.queryActivity();
  assert.deepEqual(
    page.items.map(item => [item.id, item.highlight]),
    [
      ['retargeted', 'retargeted'],
      ['merged-live', 'merged'],
      ['open', 'open'],
    ],
  );
  const open = page.items.find(item => item.id === 'open');
  assert.equal(open?.imported, true);
  assert.equal(open?.unseen, false);
  assert.equal(store.queryActivity({ view: 'new' }).total, 2);
  store.close();
});

test('a live new source commit moves one unread revision row to the newest snapshot of the open PR', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([
    { ...pr('base', 1, { sourceCommit: 'aaa' }), imported: true },
    pr('preview', 2, { sourceCommit: 'AAA', previewCommit: 'p1' }),
  ]);
  assert.deepEqual(
    store.queryActivity().items.map(item => [item.id, item.highlight]),
    [['base', 'open']],
  );
  store.insertEvents([
    pr('second', 3, { sourceCommit: 'bbb' }),
    pr('third', 4, { sourceCommit: 'ccc' }),
    pr('votes', 5, { sourceCommit: 'ccc', reviewers: [{ name: 'Optional', vote: 5 }] }),
  ]);
  const page = store.queryActivity();
  assert.deepEqual(
    page.items.map(item => [item.id, item.highlight]),
    [['third', 'new-revision']],
  );
  assert.equal(store.queryActivity({ view: 'new' }).total, 1);
  store.acknowledge(store.queryActivity.unseenIds({ through: page.asOf }));
  store.insertEvents([pr('back', 6, { sourceCommit: 'aaa' })]);
  assert.deepEqual(ids(store.queryActivity({ view: 'new' }).items), ['back']);
  store.close();
});

test('revisions stay quiet without a known source change, yield to milestones and retire with the PR', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([
    pr('unknown', 1, { pullRequestId: 1 }),
    pr('first-known', 2, { pullRequestId: 1, sourceCommit: 'aaa' }),
    pr('draft', 3, { pullRequestId: 2, isDraft: true, sourceCommit: 'aaa' }),
    pr('draft-push', 4, { pullRequestId: 2, isDraft: true, sourceCommit: 'bbb' }),
    pr('open', 5, { pullRequestId: 3, sourceCommit: 'aaa' }),
    pr('retarget-push', 6, { pullRequestId: 3, sourceCommit: 'bbb', targetRefName: 'refs/heads/release' }),
    pr('live', 7, { pullRequestId: 4, sourceCommit: 'aaa' }),
    pr('pushed', 8, { pullRequestId: 4, sourceCommit: 'bbb' }),
    pr('to-draft', 9, { pullRequestId: 4, sourceCommit: 'bbb', isDraft: true }),
    pr('live-5', 10, { pullRequestId: 5, sourceCommit: 'aaa' }),
    pr('pushed-5', 11, { pullRequestId: 5, sourceCommit: 'bbb' }),
    pr('merged-5', 12, { pullRequestId: 5, sourceCommit: 'bbb', status: 'completed' }),
    { ...pr('fork-base', 13, { pullRequestId: 6, sourceCommit: 'aaa', fork: { repository: 'elsewhere' } }), imported: true },
    pr('fork-push', 14, { pullRequestId: 6, sourceCommit: 'bbb', fork: { repository: 'elsewhere' } }),
    pr('live-7', 15, { pullRequestId: 7, sourceCommit: 'aaa' }),
    pr('pushed-7', 16, { pullRequestId: 7, sourceCommit: 'bbb' }),
    pr('draft-7', 17, { pullRequestId: 7, sourceCommit: 'bbb', isDraft: true }),
    pr('ready-7', 18, { pullRequestId: 7, sourceCommit: 'bbb' }),
  ]);
  assert.deepEqual(
    store.queryActivity().items.map(item => [item.id, item.highlight]),
    [
      ['ready-7', 'review-ready'],
      ['live-7', 'review-ready'],
      ['fork-base', 'open'],
      ['merged-5', 'merged'],
      ['live-5', 'review-ready'],
      ['live', 'review-ready'],
      ['retarget-push', 'retargeted'],
      ['open', 'review-ready'],
      ['unknown', 'review-ready'],
    ],
  );
  store.close();
});

test('branch CI on the new source commit reports on the revision row, and a later approval takes over as host', () => {
  const store = createStore();
  store.saveRepo(repo);
  const branch = { sourceBranch: feature, reason: 'individualCI' };
  const approved = [{ name: 'Required', vote: 10, required: true }];
  store.insertEvents([
    { ...pr('base', 1, { sourceCommit: 'aaa' }), imported: true },
    pr('pushed', 2, { sourceCommit: 'bbb' }),
    run('1', 3, 1, 'failed', 'bbb', branch),
  ]);
  const page = store.queryActivity();
  assert.deepEqual(
    page.items.map(item => [item.id, item.highlight]),
    [['pushed', 'new-revision']],
  );
  assert.deepEqual(
    page.items[0]?.relatedCi?.map(ci => [ci.id, ci.outcome]),
    [['1', 'failed']],
  );
  store.insertEvents([
    pr('approval', 4, { sourceCommit: 'bbb', reviewers: approved, voteChanges: approved }),
    run('2', 5, 1, 'failed', 'bbb', branch),
  ]);
  const later = store.queryActivity().items;
  assert.deepEqual(ids(later), ['approval', 'pushed']);
  assert.ok(later[0]?.relatedCi?.some(ci => ci.id === '2'));
  store.close();
});

test('branch CI of the one open PR on its source branch reports on the PR row against its source commit', () => {
  const store = createStore();
  store.saveRepo(repo);
  const branch = { sourceBranch: feature, reason: 'individualCI' };
  store.insertEvents([
    { ...pr('open', 1, { sourceCommit: 'head' }), imported: true },
    run('1', 2, 1, 'failed', 'older', branch),
    run('2', 3, 1, 'succeeded', 'head', branch),
    run('3', 4, 1, 'failed', 'head', branch),
    run('4', 5, 1, 'succeeded', 'head', { ...branch, reason: 'manual' }),
  ]);
  const page = store.queryActivity();
  assert.deepEqual(ids(page.items), ['3', 'open']);
  const open = page.items.find(item => item.id === 'open');
  assert.deepEqual(
    open?.relatedCi?.map(ci => [ci.id, ci.outcome, ci.validation]),
    [
      ['3', 'failed', false],
      ['2', 'passed', false],
      ['1', 'failed', false],
    ],
  );
  assert.equal(open?.imported, true);
  assert.equal(page.items.find(item => item.id === '3')?.ciHost, 'open');
  assert.ok(ids(store.relatedActivity(store.getEvent('open')!)).includes('2'));
  store.close();
});

test('branch CI does not link to a PR when its branch is ambiguous, forked or the default branch', () => {
  const store = createStore();
  store.saveRepo(repo);
  const shared = 'refs/heads/shared';
  const forked = 'refs/heads/forked';
  store.insertEvents([
    pr('one', 1, { sourceRefName: shared, sourceCommit: 'head' }),
    pr('two', 2, { pullRequestId: 2, sourceRefName: shared, sourceCommit: 'head' }),
    pr('fork', 3, { pullRequestId: 3, sourceRefName: forked, sourceCommit: 'head', fork: { repository: 'elsewhere' } }),
    run('1', 4, 1, 'failed', 'head', { sourceBranch: shared, reason: 'individualCI' }),
    run('2', 5, 1, 'failed', 'head', { sourceBranch: forked, reason: 'individualCI' }),
  ]);
  const page = store.queryActivity();
  assert.deepEqual(ids(page.items), ['fork', 'two', 'one']);
  assert.ok(page.items.every(item => !item.relatedCi?.length));
  store.close();
});

test('a branch failure on an unknown revision does not mute the first failure on the PR source commit', () => {
  const store = createStore();
  store.saveRepo(repo);
  const branch = { sourceBranch: feature, reason: 'individualCI' };
  store.insertEvents([
    pr('ready', 1, { sourceCommit: 'head' }),
    run('1', 2, 1, 'failed', 'unknown', branch),
    run('2', 3, 1, 'failed', 'head', branch),
  ]);
  const page = store.queryActivity();
  assert.equal(
    page.items.find(item => item.id === 'ready')?.events.some(event => event.id === '2'),
    true,
  );
  assert.ok(!page.items.some(item => item.id === '1' || item.events.some(event => event.id === '1')));
  store.close();
});

test('a pre-merge branch failure stays in history behind the landing result once the PR merges', () => {
  const store = createStore();
  store.saveRepo(repo);
  const branch = { sourceBranch: feature, reason: 'individualCI' };
  store.insertEvents([
    pr('ready', 1, { sourceCommit: 'head' }),
    run('1', 2, 1, 'failed', 'head', branch),
    pr('merge', 3, { status: 'completed', mergeCommit: 'landed' }),
    run('2', 4, 1, 'succeeded', 'landed', { sourceBranch: main, reason: 'individualCI' }),
  ]);
  const merge = store.queryActivity().items.find(item => item.id === 'merge');
  assert.deepEqual(
    merge?.ciSummary?.results.map(({ run, tone }) => [run.id, tone]),
    [['2', 'ok']],
  );
  assert.ok(merge?.relatedCi?.some(run => run.id === '1'));
  store.close();
});

test('PR detail lists branch CI only while the PR was open', () => {
  const store = createStore();
  store.saveRepo(repo);
  const branch = { sourceBranch: feature, reason: 'individualCI' };
  store.insertEvents([
    pr('ready', 1, { sourceCommit: 'head' }),
    run('1', 2, 1, 'succeeded', 'head', branch),
    pr('merge', 3, { status: 'completed', mergeCommit: 'landed' }),
    run('2', 4, 1, 'failed', 'later', branch),
  ]);
  const related = ids(store.relatedActivity(store.getEvent('ready')!));
  assert.ok(related.includes('1'));
  assert.ok(!related.includes('2'));
  store.close();
});

test('Git Graph badges an open PR on its current source commit only', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([
    { ...pr('open-old-head', 1, { sourceCommit: 'aaa' }), imported: true },
    pr('open-new-head', 2, { sourceCommit: 'bbb' }),
    pr('merging-open', 3, { pullRequestId: 2, sourceCommit: 'ccc' }),
    pr('merged', 4, { pullRequestId: 2, status: 'completed', sourceCommit: 'ccc', mergeCommit: 'ddd' }),
    pr('draft', 5, { pullRequestId: 3, isDraft: true, sourceCommit: 'eee' }),
  ]);
  const badges = (commits?: string[]) =>
    store.commitActivity('one', commits).map(({ sha, event }) => [sha, event.id, event.data?.status, event.data?.isDraft ?? false]);
  assert.deepEqual(badges(), [
    ['eee', 'draft', 'active', true],
    ['ddd', 'merged', 'completed', false],
    ['bbb', 'open-new-head', 'active', false],
  ]);
  assert.deepEqual(badges(['aaa', 'ccc']), []);
  assert.deepEqual(badges(['bbb']), [['bbb', 'open-new-head', 'active', false]]);
  store.close();
});

const tagged = (id: string, minute: number, name: string, fields: EventData = {}) =>
  event(id, minute, 'tag', { evidence: 'push', change: 'created', name: `refs/tags/${name}`, newObjectId: 'a'.repeat(40), ...fields });
const tagRun = (id: string, minute: number, name: string, revision: string, fields: EventData = {}) =>
  run(id, minute, 9, 'failed', revision, { sourceBranch: `refs/tags/${name}`, reason: 'individualCI', ...fields });

test('a failed run on a tag links to that tag row at its exact commit and keeps its own row', () => {
  const store = createStore();
  store.saveRepo(repo);
  const commit = 'a'.repeat(40);
  store.insertEvents([
    tagged('light', 1, 'v1.2.3'),
    tagRun('11', 2, 'v1.2.3', commit.toUpperCase()),
    tagged('annotated', 3, 'v2.0.0', { newObjectId: 'b'.repeat(40), peeledObjectId: 'c'.repeat(40) }),
    tagRun('12', 4, 'v2.0.0', 'c'.repeat(40)),
  ]);
  const items = store.queryActivity().items;
  assert.deepEqual(ids(items), ['12', 'annotated', '11', 'light']);
  assert.equal(items.find(item => item.id === '11')?.ciHost, 'light');
  assert.equal(items.find(item => item.id === '12')?.ciHost, 'annotated');
  for (const id of ['light', 'annotated']) assert.equal(items.find(item => item.id === id)?.relatedCi, undefined);
  store.close();
});

test('a failed tag run gets no tag link without one exact match', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.saveRepo({ ...repo, id: 'two', name: 'Two', azureId: 'b', webUrl: 'https://dev.azure.com/org/P/_git/Two' });
  store.insertEvents([
    tagged('moved', 1, 'v1', { change: 'moved', newObjectId: 'b'.repeat(40) }),
    tagRun('21', 2, 'v1', 'a'.repeat(40)),
    tagged('annotated', 3, 'v2', { newObjectId: 'b'.repeat(40) }),
    tagRun('22', 4, 'v2', 'c'.repeat(40)),
    tagged('deleted', 5, 'v3', { change: 'deleted' }),
    tagRun('23', 6, 'v3', 'a'.repeat(40)),
    tagged('twice-a', 7, 'v4'),
    tagged('twice-b', 8, 'v4'),
    tagRun('24', 9, 'v4', 'a'.repeat(40)),
    { ...tagged('other-repo', 10, 'v5'), repoId: 'two' },
    tagRun('25', 11, 'v5', 'a'.repeat(40)),
  ]);
  const items = store.queryActivity().items;
  for (const id of ['21', '22', '23', '24', '25']) {
    const failure = items.find(item => item.id === id);
    assert.ok(failure, id);
    assert.equal(failure.ciHost, undefined, id);
  }
  store.close();
});

test('an annotated tag pushed without its commit links through the cached ref of that exact tag object', () => {
  const store = createStore();
  store.saveRepo(repo);
  const ref = (name: string, objectId: string, peeledObjectId: string) => ({
    type: 'ref' as const,
    id: `refs/tags/${name}`,
    data: { name: `refs/tags/${name}`, objectId, peeledObjectId },
  });
  store.commitPage({
    repoId: repo.id,
    entities: [ref('v3.0.0', 'B'.repeat(40), 'c'.repeat(40)), ref('v4.0.0', 'e'.repeat(40), 'c'.repeat(40))],
  });
  store.insertEvents([
    tagged('annotated', 1, 'v3.0.0', { newObjectId: 'b'.repeat(40) }),
    tagRun('31', 2, 'v3.0.0', 'c'.repeat(40)),
    tagged('replaced', 3, 'v4.0.0', { newObjectId: 'd'.repeat(40) }),
    tagRun('32', 4, 'v4.0.0', 'c'.repeat(40)),
  ]);
  const items = store.queryActivity().items;
  assert.equal(items.find(item => item.id === '31')?.ciHost, 'annotated');
  assert.equal(items.find(item => item.id === '32')?.ciHost, undefined);
  store.close();
});

test('a peeled commit cached after Highlights were read links the failed tag run on the next read', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([tagged('annotated', 1, 'v5.0.0', { newObjectId: 'b'.repeat(40) }), tagRun('41', 2, 'v5.0.0', 'c'.repeat(40))]);
  assert.equal(store.queryActivity().items.find(item => item.id === '41')?.ciHost, undefined);
  const data = { name: 'refs/tags/v5.0.0', objectId: 'b'.repeat(40), peeledObjectId: 'c'.repeat(40) };
  store.commitPage({ repoId: repo.id, entities: [{ type: 'ref', id: data.name, data }] });
  assert.equal(store.queryActivity().items.find(item => item.id === '41')?.ciHost, 'annotated');
  store.close();
});

test('a tag replaced by another tag object at the same commit drops the link on the next read', () => {
  const store = createStore();
  store.saveRepo(repo);
  const name = 'refs/tags/v6.0.0';
  const cache = (objectId: string) =>
    store.commitPage({ repoId: repo.id, entities: [{ type: 'ref', id: name, data: { name, objectId, peeledObjectId: 'c'.repeat(40) } }] });
  cache('b'.repeat(40));
  store.insertEvents([tagged('annotated', 1, 'v6.0.0', { newObjectId: 'b'.repeat(40) }), tagRun('51', 2, 'v6.0.0', 'c'.repeat(40))]);
  assert.equal(store.queryActivity().items.find(item => item.id === '51')?.ciHost, 'annotated');
  cache('e'.repeat(40));
  assert.equal(store.queryActivity().items.find(item => item.id === '51')?.ciHost, undefined);
  store.close();
});

test('marking a row seen keeps a filtered Highlights cursor valid', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([push('first', 1, main, 'c'.repeat(40)), push('second', 2, main, 'd'.repeat(40))]);
  const page = store.queryActivity({ limit: 1, activityFilter: 'push' });
  assert.deepEqual(ids(page.items), ['second']);
  store.acknowledge(['second']);
  assert.deepEqual(ids(store.queryActivity({ limit: 1, activityFilter: 'push', cursor: page.nextCursor ?? undefined }).items), ['first']);
  store.close();
});

const branchCi = { sourceBranch: feature, reason: 'individualCI' };
const ciOf = (store: ReturnType<typeof createStore>, host: string) => store.queryActivity().items.find(item => item.id === host);
const staleness = (item: ReturnType<typeof ciOf>) => item?.relatedCi?.map(ci => [ci.id, Boolean(ci.stale)]);

test('a branch run queued before the head was first built reads as an earlier revision, recorded or not', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([
    pr('first', 1, { sourceCommit: 'c1' }),
    run('1', 2, 1, 'succeeded', 'c1', branchCi),
    run('2', 3, 1, 'failed', 'c2', branchCi),
    run('3', 4, 1, 'succeeded', 'c3', branchCi),
    pr('pushed', 5, { sourceCommit: 'c3' }),
  ]);
  const host = ciOf(store, 'pushed');
  assert.deepEqual(staleness(host)?.sort(), [
    ['1', true],
    ['2', true],
    ['3', false],
  ]);
  assert.deepEqual(
    host?.ciSummary?.results.map(result => [result.run.id, result.tone]),
    [['3', 'ok']],
  );
  // A failure queued after the head's run, before the next PR poll, may be a newer head: it stays unverified.
  store.insertEvents([run('4', 6, 1, 'failed', 'c4', branchCi)]);
  const later = ciOf(store, 'pushed');
  assert.equal(later?.relatedCi?.find(ci => ci.id === '4')?.stale, undefined);
  assert.deepEqual(
    later?.ciSummary?.results.map(result => [result.run.id, result.note]),
    [['4', 'revision unknown']],
  );
  store.close();
});

test('an unrecorded branch run stays unverified without an earlier start than a head run', () => {
  const cases: [string, ActivityEvent[]][] = [
    ['no head run yet', [run('2', 3, 1, 'failed', 'c2', branchCi)]],
    ['same queue time', [run('2', 4, 1, 'failed', 'c2', branchCi), run('3', 4, 1, 'succeeded', 'c3', branchCi)]],
    [
      'no start time',
      [run('2', 3, 1, 'failed', 'c2', { ...branchCi, buildStartedAt: undefined }), run('3', 4, 1, 'succeeded', 'c3', branchCi)],
    ],
    // A manual or scheduled run can retest the head after a newer push, so only CI triggers date the head.
    [
      'manual head run',
      [run('2', 3, 1, 'failed', 'c2', branchCi), run('3', 4, 1, 'succeeded', 'c3', { sourceBranch: feature, reason: 'manual' })],
    ],
  ];
  for (const [label, runs] of cases) {
    const store = createStore();
    store.saveRepo(repo);
    store.insertEvents([
      pr('first', 1, { sourceCommit: 'c1', previewCommit: 'p1' }),
      pr('pushed', 5, { sourceCommit: 'c3', previewCommit: 'p3' }),
      ...runs,
    ]);
    const earlier = ciOf(store, 'pushed')?.relatedCi?.find(ci => ci.id === '2');
    assert.ok(earlier, label);
    assert.equal(earlier.stale, undefined, label);
    store.close();
  }
});

test('a manual run of the head commit does not move when the head was first built', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([
    pr('first', 1, { sourceCommit: 'c1' }),
    run('1', 2, 1, 'succeeded', 'c3', { sourceBranch: feature, reason: 'manual' }),
    run('2', 3, 1, 'failed', 'c2', branchCi),
    run('3', 4, 1, 'succeeded', 'c3', branchCi),
    pr('pushed', 5, { sourceCommit: 'c3' }),
  ]);
  assert.equal(ciOf(store, 'pushed')?.relatedCi?.find(ci => ci.id === '2')?.stale, true);
});

const pullCi = { reason: 'pullRequest' };
test('a validation run queued before the current preview was first validated reads as an earlier revision', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([
    pr('first', 1, { sourceCommit: 'c1', previewCommit: 'p1' }),
    run('1', 2, 1, 'succeeded', 'p1', pullCi),
    run('2', 3, 1, 'failed', 'p2', pullCi),
    run('3', 4, 1, 'succeeded', 'p3', pullCi),
    pr('pushed', 5, { sourceCommit: 'c3', previewCommit: 'p3' }),
  ]);
  const host = ciOf(store, 'pushed');
  assert.deepEqual(staleness(host)?.sort(), [
    ['1', true],
    ['2', true],
    ['3', false],
  ]);
  assert.deepEqual(
    host?.ciSummary?.results.map(result => [result.run.id, result.tone]),
    [['3', 'ok']],
  );
  // A run queued after the current preview's first run may test a newer preview: it stays unverified.
  store.insertEvents([run('4', 6, 1, 'failed', 'p4', pullCi)]);
  const later = ciOf(store, 'pushed');
  assert.equal(later?.relatedCi?.find(ci => ci.id === '4')?.stale, undefined);
  assert.deepEqual(
    later?.ciSummary?.results.map(result => [result.run.id, result.note]),
    [['4', 'revision unknown']],
  );
  store.close();
});

test('an unrecorded validation run stays unverified without an earlier queue time than a current preview run', () => {
  const cases: [string, ActivityEvent[]][] = [
    ['no run on the current preview', [run('2', 3, 1, 'failed', 'p2', pullCi)]],
    ['same queue time', [run('2', 4, 1, 'failed', 'p2', pullCi), run('3', 4, 1, 'succeeded', 'p3', pullCi)]],
    // Only a pull request trigger checks out the merge ref as it stands when the run is queued.
    ['manual current preview run', [run('2', 3, 1, 'failed', 'p2', pullCi), run('3', 4, 1, 'succeeded', 'p3', { reason: 'manual' })]],
    // Without its own SHA the run may have tested the current preview after the target branch moved.
    ['no SHA', [run('2', 3, 1, 'failed', '', pullCi), run('3', 4, 1, 'succeeded', 'p3', pullCi)]],
    // A manual run can pin any commit, so its queue time says nothing about where the merge ref pointed.
    ['manual earlier run', [run('2', 3, 1, 'failed', 'p2', { reason: 'manual' }), run('3', 4, 1, 'succeeded', 'p3', pullCi)]],
  ];
  for (const [label, runs] of cases) {
    const store = createStore();
    store.saveRepo(repo);
    store.insertEvents([
      pr('first', 1, { sourceCommit: 'c1', previewCommit: 'p1' }),
      pr('pushed', 5, { sourceCommit: 'c3', previewCommit: 'p3' }),
      ...runs,
    ]);
    const earlier = ciOf(store, 'pushed')?.relatedCi?.find(ci => ci.id === '2');
    assert.ok(earlier, label);
    assert.equal(earlier.stale, undefined, label);
    store.close();
  }
});

test('filters and search reach a CI run shown only under another row', () => {
  const store = createStore();
  store.saveRepo(repo);
  store.insertEvents([
    pr('first', 1, { sourceCommit: 'c1' }),
    run('1', 2, 1, 'succeeded', 'c1', branchCi),
    { ...run('2', 3, 1, 'failed', 'c2', branchCi), title: 'Placeholder lint pipeline' },
    run('3', 4, 1, 'succeeded', 'c3', branchCi),
    pr('pushed', 5, { sourceCommit: 'c3' }),
  ]);
  // The failure tested an earlier revision, so it has no row of its own: it is listed under the PR.
  const all = store.queryActivity();
  assert.equal(ids(all.items).includes('2'), false);
  assert.ok(ciOf(store, 'pushed')?.relatedCi?.some(ci => ci.id === '2'));
  assert.ok(all.filterOptions?.includes('status:failed'), String(all.filterOptions));
  // The menu keeps the choice when another type is selected.
  const prs = store.queryActivity({ activityFilter: 'pr' }).filterOptions;
  assert.ok(prs?.includes('status:failed'), String(prs));
  assert.deepEqual(ids(store.queryActivity({ activityFilter: 'status:failed' }).items), ['2']);
  assert.ok(ids(store.queryActivity({ search: 'placeholder lint' }).items).includes('2'));
  store.close();
});
