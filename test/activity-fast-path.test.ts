// The fast Activity path (temp tables in server/activity-materialized.ts) re-implements the slow path's grouping and
// counts. Both paths read the same fixture here, across views, repository selections, folds, cursors and seen
// toggles, and must answer alike; a few expected values keep a mistake the two share from passing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../server/store.ts';
import type { ActivityEvent, ActivityRequest } from '../src/activity.ts';
import type { Repository } from '../src/contract.ts';

const hex = (value: number) => value.toString(16).padStart(40, '0');
const minute = (index: number) => new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();

/**
 * Feature branches through PR, merge and main CI. Every fourth main CI run fails and folds into its merge; those units
 * are seen, so the new view holds no failed run.
 */
function fixture(units: number): ActivityEvent[] {
  const events: ActivityEvent[] = [];
  for (let unit = 0; unit < units; unit++) {
    const repoId = `repo-${unit % 2}`;
    const at = unit * 10;
    const branch = `feature/${unit}`;
    const ref = `refs/heads/${branch}`;
    const head = hex(unit * 4 + 1);
    const merge = hex(unit * 4 + 3);
    const failing = unit % 4 === 0;
    const seen = failing || unit % 3 === 0;
    const base = { repoId, seen };
    const pr = {
      pullRequestId: unit + 1,
      sourceRefName: ref,
      targetRefName: 'refs/heads/main',
      sourceCommit: head,
      previewCommit: hex(unit * 4 + 2),
    };
    events.push(
      {
        ...base,
        id: `push-${unit}`,
        kind: 'push',
        branch,
        title: `Push ${unit}`,
        time: minute(at + 1),
        data: { pushId: unit * 2 + 1, refUpdates: [{ name: ref, oldObjectId: hex(0), newObjectId: head }] },
      },
      {
        ...base,
        id: `branch-ci-${unit}`,
        kind: 'build',
        branch,
        title: 'Branch CI',
        time: minute(at + 2),
        data: {
          buildId: unit * 10 + 2,
          status: 'completed',
          result: 'succeeded',
          sourceBranch: ref,
          sourceVersion: head,
          reason: 'individualCI',
          buildStartedAt: minute(at + 1),
        },
      },
      { ...base, id: `pr-${unit}`, kind: 'pr', branch, title: `PR ${unit + 1}`, time: minute(at + 3), data: { ...pr, status: 'active' } },
      {
        ...base,
        id: `merge-${unit}`,
        kind: 'push',
        branch: 'main',
        title: `Merge ${unit}`,
        time: minute(at + 5),
        data: { pushId: unit * 2 + 2, refUpdates: [{ name: 'refs/heads/main', oldObjectId: hex(0), newObjectId: merge }] },
      },
      {
        ...base,
        id: `main-ci-${unit}`,
        kind: 'build',
        branch: 'main',
        title: 'Main CI',
        time: minute(at + 6),
        data: {
          buildId: unit * 10 + 6,
          status: 'completed',
          result: failing ? 'failed' : 'succeeded',
          sourceBranch: 'refs/heads/main',
          sourceVersion: merge,
          reason: 'individualCI',
          buildStartedAt: minute(at + 5),
        },
      },
      {
        ...base,
        id: `deleted-${unit}`,
        kind: 'branch-deleted',
        branch,
        title: branch,
        time: minute(at + 8),
        data: { name: ref, oldObjectId: head, evidence: 'push' },
      },
    );
  }
  return events;
}

function stores() {
  const events = fixture(24);
  const pair = [false, true].map(slowPath => {
    const store = createStore(':memory:', { slowPath });
    for (const id of ['repo-0', 'repo-1']) store.saveRepo({ id, name: id, defaultBranch: 'refs/heads/main' } as Repository);
    store.insertEvents(events);
    return store;
  });
  return pair as [(typeof pair)[number], (typeof pair)[number]];
}

/** Every page of a request, following cursors, from one store. */
function walk(store: ReturnType<typeof createStore>, request: ActivityRequest) {
  const pages = [];
  let cursor: string | null | undefined;
  do {
    const page = store.queryActivity({ ...request, limit: 7, ...(cursor ? { cursor } : {}) });
    pages.push(page);
    cursor = page.nextCursor;
  } while (cursor);
  return pages;
}

const requests: ActivityRequest[] = (['all', 'new'] as const).flatMap(view =>
  [undefined, ['repo-0'], ['repo-0', 'repo-1'], []].map(repoIds => ({ view, ...(repoIds ? { repoIds } : {}) })),
);

test('the fast and slow Activity paths answer alike across views, selections, folds, cursors and seen toggles', t => {
  const [fast, slow] = stores();
  t.after(() => {
    fast.close();
    slow.close();
  });
  const compare = (when: string) => {
    for (const request of requests) assert.deepEqual(walk(fast, request), walk(slow, request), `${when}: ${JSON.stringify(request)}`);
  };
  compare('as stored');

  // Expected values, so a mistake both paths share still fails.
  const all = walk(fast, { view: 'all' });
  const rows = all.flatMap(page => page.items);
  assert.deepEqual(
    rows.filter(item => item.kind === 'push' && item.events.some(event => event.kind === 'build')).map(item => item.id),
    ['merge-20', 'merge-16', 'merge-12', 'merge-8', 'merge-4', 'merge-0'],
    'each failed main CI run folds into its merge',
  );
  const newOptions = walk(fast, { view: 'new' })[0]?.filterOptions ?? [];
  assert.ok(
    !JSON.stringify(newOptions).includes('failed'),
    `the new view offers no failed-run filter while every failed run is seen: ${JSON.stringify(newOptions)}`,
  );
  assert.ok(JSON.stringify(all[0]?.filterOptions).includes('failed'), 'the all view still offers it');

  // Seen toggles patch the fast tables in place; unseeing a failed run brings its filter back to the new view.
  for (const store of [fast, slow]) store.acknowledge(['main-ci-0', 'push-1', 'merge-2'], false);
  compare('after unseeing');
  assert.ok(JSON.stringify(walk(fast, { view: 'new' })[0]?.filterOptions).includes('failed'));
  for (const store of [fast, slow]) store.acknowledge(['main-ci-0', 'push-1', 'merge-2', 'pr-5'], true);
  compare('after seeing again');
});
