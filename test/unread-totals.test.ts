import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../server/store.ts';
import type { ActivityEvent } from '../src/activity.ts';
import type { Repository } from '../src/contract.ts';
import { stub } from './fixtures/typed.ts';

const repo = stub<Repository>({ id: 'repo', name: 'Repo', azureId: 'a' });
const base = Date.parse('2026-11-20T08:00:00Z');
// Pushes to the default branch, so each one is a Highlights row.
const push = (id: string, minute: number): ActivityEvent => ({
  id,
  repoId: repo.id,
  kind: 'push',
  title: id,
  summary: '',
  branch: 'main',
  time: new Date(base + minute * 60000).toISOString(),
  observedAt: new Date(base + minute * 60000).toISOString(),
  data: { refUpdates: [{ name: 'refs/heads/main', oldObjectId: 'a'.repeat(40), newObjectId: 'b'.repeat(40) }] },
});

// The reported case: the newest 53 updates are seen, 235 older ones are still unread.
function reportedCase() {
  const store = createStore();
  store.saveRepo(repo);
  const older = Array.from({ length: 235 }, (_, i) => push(`older-${i}`, i));
  const newer = Array.from({ length: 53 }, (_, i) => push(`newer-${i}`, 300 + i));
  store.insertEvents([...older, ...newer]);
  store.acknowledge(newer.map(event => event.id));
  return store;
}

test('unread totals in the reported case ignore paging in both views', () => {
  const store = reportedCase();
  for (const view of ['all', 'new'] as const) {
    const first = store.queryActivity({ view });
    assert.equal(first.items.length, 50);
    const second = store.queryActivity({ view, cursor: first.nextCursor ?? undefined });
    for (const page of [first, second]) {
      assert.equal(page.newItems, 235, view);
      assert.equal(page.newUpdates, 235, view);
      assert.deepEqual(page.newCounts, { push: 235 }, view);
    }
  }
});

test('pages report the snapshot they were read at, and the unread lookup stops there', () => {
  const store = reportedCase();
  const page = store.queryActivity({ view: 'all' });
  assert.equal(typeof page.asOf, 'number');
  assert.ok(page.nextCursor);
  // Recorded after the page was read, with a source time older than everything on it.
  store.insertEvents([push('late', -60)]);
  assert.equal(store.queryActivity({ view: 'all', cursor: page.nextCursor }).asOf, page.asOf);
  const ids = store.queryActivity.unseenIds({ through: page.asOf });
  assert.equal(ids.length, 235);
  assert.ok(!ids.includes('late'));
  assert.ok(store.queryActivity.unseenIds({}).includes('late'));
  store.acknowledge(ids);
  const after = store.queryActivity({ view: 'new' });
  assert.equal(after.newUpdates, 1);
  assert.deepEqual(
    after.items.map(item => item.id),
    ['late'],
  );
});

test('a cursor over several repositories stays valid after a later event', () => {
  const store = createStore();
  for (const id of ['one', 'two']) store.saveRepo(stub<Repository>({ id, name: id, azureId: id }));
  const at = (id: string, repoId: string, minute: number) => ({ ...push(id, minute), repoId });
  // Inserted one, two, one: the projection of the latest rows and of the pinned snapshot list them in different orders.
  for (const [id, repoId, minute] of [
    ['p1', 'one', 1],
    ['p2', 'two', 2],
    ['p3', 'one', 3],
  ] as const)
    store.insertEvents([at(id, repoId, minute)]);
  const first = store.queryActivity({ limit: 1 });
  store.insertEvents([at('p4', 'one', 4)]);
  const rest = store.queryActivity({ cursor: first.nextCursor ?? undefined });
  assert.deepEqual(
    [...first.items, ...rest.items].flatMap(item => item.eventIds),
    ['p3', 'p2', 'p1'],
  );
  store.close();
});
