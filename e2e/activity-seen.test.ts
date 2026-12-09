import test from 'node:test';
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { fetch, mainPush, setup, groupedFixture } from './fixtures/ui-app.ts';
import { capture, defer, gate } from './fixtures/app.ts';
import { demo, isSeen } from './fixtures/history-app.ts';
import type { ActivityEvent } from '../src/activity.ts';

test('the row Seen toggle keeps keyboard focus and shows state without a status column', async t => {
  const { page, runtime } = await setup(t);
  await page.goto(`${page.url().split('#')[0]}#activity/unread`);
  const rows = page.locator('li[data-event-id]');
  await expect(rows.nth(1)).toBeVisible();
  const [first, second] = await rows.evaluateAll(elements => elements.slice(0, 2).map(element => element.getAttribute('data-event-id')));
  await expect(page.locator('.counts')).toHaveCount(0);
  const toggle = page.locator(`li[data-event-id="${first}"] .seen-toggle`);
  await expect(toggle).toHaveText('Seen');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator(`li[data-event-id="${first}"]`)).toHaveClass(/\bnew\b/);
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator(`li[data-event-id="${first}"]`)).toHaveCount(0);
  // The row left the unread results, so focus moves to the next row's toggle rather than the page body.
  await expect(page.locator(`li[data-event-id="${second}"] .seen-toggle`)).toBeFocused();

  await page.goto(`${page.url().split('#')[0]}#activity`);
  const seen = page.locator(`li[data-event-id="${first}"] .seen-toggle`);
  await expect(seen).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator(`li[data-event-id="${first}"]`)).not.toHaveClass(/\bnew\b/);
  await seen.focus();
  await page.keyboard.press('Enter');
  await expect(seen).toHaveAttribute('aria-pressed', 'false');
  await expect(seen).toBeFocused();

  // A PR ready for review gets the unread marker and loses it once seen.
  runtime.store.insertEvents([
    {
      id: 'live-ready',
      repoId: 'demo-orders',
      kind: 'pr',
      branch: 'feature/ready',
      title: 'Ready work',
      time: new Date().toISOString(),
      data: { status: 'active' },
    },
  ]);
  await page.reload();
  const draft = page.locator('li[data-event-id="live-ready"]');
  await expect(draft).toHaveClass(/\btone-info\b/);
  // The marker is the flat unread tint; while the tree shows there is no left bar.
  const tinted = () =>
    draft.evaluate(row => getComputedStyle(row).backgroundColor !== getComputedStyle(row.closest('.card')!).backgroundColor);
  await expect.poll(tinted).toBe(true);
  await expect(draft).toHaveCSS('box-shadow', 'none');
  await expect(draft).toHaveCSS('background-image', 'none');
  await draft.locator('.seen-toggle').click();
  await expect(draft.locator('.seen-toggle')).toHaveAttribute('aria-pressed', 'true');
  // Hover and focus darken a row too, so leave it first.
  await page.mouse.move(0, 0);
  await draft.locator('.seen-toggle').blur();
  await expect.poll(tinted).toBe(false);
});

test('repo subset acknowledgement preserves hidden/incoming events and survives restart', async t => {
  const app = await setup(t);
  const { page } = app;
  await page.locator('#repo-toggle').click();
  await page.locator('[data-scope-repo="demo-orders"]').uncheck();
  await page.locator('[data-scope-repo="demo-shared"]').uncheck();
  await page.keyboard.press('Escape');
  await expect(page.locator('li[data-event-id].new')).toHaveCount(1);
  let incoming: { id: string } | undefined;
  await page.route(
    '**/api/ack',
    async route => {
      const response = await fetch(app.runtime.url + '/api/demo/event', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      incoming = await response.json();
      await route.continue();
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Mark all matching seen (1)', exact: true }).click();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.locator('.feed-actions button')).toHaveCount(0);
  // Only what Activity lists is marked: the billing push to a feature branch is not listed and stays unread.
  const billingSeen = () => ['demo-pr-1', 'demo-push-1'].map(id => app.runtime.store.getEvent(id)?.seen);
  assert.deepEqual(billingSeen(), [true, false]);
  assert.ok(incoming);
  assert.equal(app.runtime.store.getEvent(incoming.id)?.seen, false);
  assert.equal(app.runtime.store.getEvent('demo-build-1')?.seen, false);
  await app.restart();
  assert.deepEqual(billingSeen(), [true, false]);
  assert.equal(app.runtime.store.getEvent(incoming.id)?.seen, false);
  await page.locator('li[data-event-id="demo-build-1"] .feed-title').click();
  await expect(page.getByRole('heading', { name: 'orders-api CI' })).toBeVisible();
  assert.equal((await (await fetch(app.runtime.url + '/api/activity/demo-build-1')).json()).event.seen, false);
});

test('build transitions group into one item and exact acknowledgement leaves a later result new', async t => {
  const { page, runtime, event } = await groupedFixture(t);
  await expect(page.getByRole('region', { name: 'Activity summary' })).toContainText('1 new item · 2 updates');
  await expect(page.locator('[data-summary-kind="CI runs"]')).toContainText('1 failed');
  await expect(page.locator('.cell .val.zero')).toHaveCount(3);
  await expect(page.locator('li.row .kind')).toHaveText('CI failed');
  await expect(page.locator('li.row .feed-title .title')).toHaveText('Orders CI 2 new');
  await page.getByRole('button', { name: '2 updates', exact: true }).click();
  await expect(page.locator('.trail li')).toHaveCount(2);
  await page.route(
    '**/api/ack',
    async route => {
      runtime.store.insertEvents([event('build-partial', 'completed', 0, 'partiallySucceeded')]);
      await route.continue();
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Mark all seen (2)', exact: true }).click();
  await expect(page.locator('li.row .kind')).toHaveText('CI partially succeeded');
  assert.equal(runtime.store.listEvents().find(item => item.id === 'build-queued')?.seen, true);
  assert.equal(runtime.store.listEvents().find(item => item.id === 'build-failed')?.seen, true);
  assert.equal(runtime.store.listEvents().find(item => item.id === 'build-partial')?.seen, false);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Activity summary' })).toContainText('3 updates');
  assert.equal(runtime.store.listEvents({ unseen: true }).length, 3);
});

test('filtered group marks only shown matching updates while the hidden transition stays unseen', async t => {
  const { page, runtime } = await groupedFixture(t);
  await page.getByRole('searchbox', { name: 'Search activity' }).fill('Failed');
  await page.getByRole('button', { name: 'Mark all matching seen (1)', exact: true }).click();
  await expect(page.locator('.feed-actions button')).toHaveCount(0);
  assert.equal(runtime.store.listEvents().find(item => item.id === 'build-failed')?.seen, true);
  assert.equal(runtime.store.listEvents().find(item => item.id === 'build-queued')?.seen, false);
});

test('mark all matching clears the confirmed unread snapshot across pages and undo restores only its changes', async t => {
  const { runtime, page } = await demo(t);
  const make = (id: string, repoId = 'demo-orders', title = 'Snapshot test push'): ActivityEvent => ({
    id,
    repoId,
    kind: 'push',
    title,
    time: new Date().toISOString(),
    data: mainPush(id),
  });
  const matching = Array.from({ length: 60 }, (_, i) => make(`snapshot-${i}`));
  runtime.store.insertEvents([...matching, make('other-repo', 'demo-billing'), make('other-search', 'demo-orders', 'Different push')]);
  await page.goto(runtime.url + '/#activity/unread');
  await page.locator('#repo-toggle').click();
  await page.locator('[data-scope-repo="demo-billing"]').uncheck();
  await page.locator('[data-scope-repo="demo-shared"]').uncheck();
  await page.keyboard.press('Escape');
  await page.getByRole('searchbox', { name: 'Search activity' }).fill('Snapshot test');
  await page.getByRole('button', { name: 'Mark all matching seen (60)', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'Mark 60 updates as seen?' });
  await expect(confirm).toContainText('10 are below the rows shown.');
  await expect(confirm).toContainText('1 repository shown');
  await expect(confirm).toContainText('Search “Snapshot test”');
  runtime.store.insertEvents([make('later-matching')]);
  runtime.store.acknowledge(['snapshot-0']);
  await confirm.getByRole('button', { name: 'Mark as seen', exact: true }).click();
  await expect(page.locator('li.row')).toHaveCount(1);
  await expect(page.locator('li[data-event-id="later-matching"]')).toBeVisible();
  await expect(page.getByText('59 updates marked seen.')).toBeVisible();
  for (const event of matching) assert.equal(isSeen(runtime.store, event.id), true);
  for (const id of ['other-repo', 'other-search', 'later-matching']) assert.equal(isSeen(runtime.store, id), false);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByText('59 updates marked unseen.')).toBeVisible();
  assert.equal(isSeen(runtime.store, 'snapshot-0'), true);
  assert.equal(isSeen(runtime.store, 'snapshot-59'), false);
});

test('mark all matching uses the rendered repository scope when another repository is enabled', async t => {
  const { runtime, page } = await demo(t);
  const shared = runtime.store.listRepos().find(repo => repo.id === 'demo-shared');
  assert.ok(shared);
  runtime.store.saveRepo({ ...shared, disabled: true });
  // The disabled repository has unread activity of its own.
  runtime.store.acknowledge(['demo-pr-2'], false);
  await page.goto(runtime.url + '/#activity/unread');
  await expect(page.getByRole('button', { name: 'All 2 repositories' })).toBeVisible();
  await page.locator('details[data-group="activity"] > summary').click();
  const ids = runtime.store.queryActivity.unseenIds({ repoIds: ['demo-orders', 'demo-billing'] });
  runtime.store.saveRepo({ ...shared, disabled: false });
  const sharedIds = runtime.store.queryActivity.unseenIds({ repoIds: ['demo-shared'] });
  assert.ok(sharedIds.length > 0);
  await page.getByRole('button', { name: `Mark all seen (${ids.length})`, exact: true }).click();
  const confirm = page.getByRole('dialog', { name: `Mark ${ids.length} updates as seen?` });
  await expect(confirm).toContainText('All 2 repositories');
  await confirm.getByRole('button', { name: 'Mark as seen', exact: true }).click();
  await expect(page.getByText(`${ids.length} updates marked seen.`)).toBeVisible();
  assert.ok(ids.every(id => isSeen(runtime.store, id)));
  assert.ok(sharedIds.every(id => !isSeen(runtime.store, id)));
});

test('undo tracks the successful seen write even if the following refresh fails', async t => {
  const { runtime, page } = await demo(t);
  const base = { repoId: 'demo-orders', kind: 'push', time: new Date().toISOString() } satisfies Partial<ActivityEvent>;
  runtime.store.insertEvents([
    { ...base, id: 'seen-earlier', title: 'Earlier push', data: mainPush('seen-earlier') },
    { ...base, id: 'seen-later', title: 'Later push', data: mainPush('seen-later') },
  ]);
  await page.goto(runtime.url + '/#activity/unread');
  const rowAction = (id: string) => page.locator(`li[data-event-id="${id}"] [data-action="ack-item"]`);
  await rowAction('seen-earlier').click();
  await expect(page.locator('#undo-toast')).toContainText('1 update marked seen.');
  await page.route('**/api/state', route => route.fulfill({ status: 500, json: { message: 'Synthetic refresh failure' } }));
  await rowAction('seen-later').click();
  await expect(page.getByText(/Could not refresh seen status/)).toBeVisible();
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeVisible();
  await page.unroute('**/api/state');
  await undo.click();
  await expect(page.locator('#toast')).toContainText('1 update marked unseen.');
  assert.equal(isSeen(runtime.store, 'seen-earlier'), true);
  assert.equal(isSeen(runtime.store, 'seen-later'), false);
});

for (const undo of [false, true]) {
  test(`a partial ${undo ? 'undo remains retryable' : 'seen write reports both write and refresh errors'}`, async t => {
    const { runtime, page } = await demo(t);
    runtime.store.acknowledge(runtime.store.listEvents().map(event => event.id));
    const events: ActivityEvent[] = Array.from({ length: 251 }, (_, index) => ({
      id: `partial-${index}`,
      repoId: 'demo-orders',
      kind: 'build',
      title: 'Batch test build',
      time: new Date(Date.now() + index).toISOString(),
      data: { buildId: 87651, status: 'completed', result: 'failed' },
    }));
    runtime.store.insertEvents(events);
    await page.goto(runtime.url + '/#activity/unread');
    const mark = page.getByRole('button', { name: 'Mark all seen (251)', exact: true });
    const undoButton = page.getByRole('button', { name: 'Undo', exact: true });
    if (undo) {
      await mark.click();
      await expect(page.getByText('251 updates marked seen.')).toBeVisible();
    }
    let batches = 0;
    await page.route('**/api/ack', route => {
      if (++batches === 2) return route.fulfill({ status: 500, json: { message: 'Synthetic batch failure' } });
      return route.continue();
    });
    if (!undo) await page.route('**/api/state', route => route.fulfill({ status: 500, json: { message: 'Synthetic refresh failure' } }));
    await (undo ? undoButton : mark).click();
    const notice = page.locator('#notice');
    await expect(notice).toContainText('Stopped after processing 250 of 251 updates.');
    await expect(notice).toContainText('Synthetic batch failure');
    if (!undo) {
      await expect(notice).toContainText('Synthetic refresh failure');
      await expect(page.locator('#undo-toast')).toContainText('250 updates marked seen.');
    } else {
      await expect(page.locator('#undo-toast')).toContainText('Retry Undo for 1 remaining update.');
    }
    await page.unroute('**/api/ack');
    await page.unroute('**/api/state');
    await undoButton.click();
    await expect(page.locator('#toast')).toContainText(undo ? '1 update marked unseen.' : '250 updates marked unseen.');
    assert.ok(events.every(event => !isSeen(runtime.store, event.id)));
  });
}

test('one long build history keeps every constituent and acknowledges explicit batches without consuming a late update', async t => {
  const { runtime, page } = await demo(t);
  runtime.store.acknowledge(runtime.store.listEvents().map(event => event.id));
  const beginning = Date.now() - 60000;
  const event = (index: number | string, time: number): ActivityEvent => ({
    id: `long-build-${index}`,
    repoId: 'demo-orders',
    kind: 'build',
    title: 'Long running build',
    branch: 'main',
    time: new Date(time).toISOString(),
    observedAt: new Date(time).toISOString(),
    seen: false,
    imported: false,
    data: { buildId: 7000, status: 'completed', result: 'failed', sourceVersion: 'abcdef123456' },
  });
  runtime.store.insertEvents(Array.from({ length: 1050 }, (_, index) => event(index, beginning + index)));
  const batches: { ids: string[] }[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/ack') batches.push(request.postDataJSON());
  });
  await page.goto(runtime.url + '/#activity/unread');
  await expect(page.locator('li.row')).toHaveCount(1);
  await page.route(
    '**/api/ack',
    async route => {
      runtime.store.insertEvents([event('late', Date.now())]);
      await route.continue();
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Mark all seen (1050)', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Mark all seen (1)', exact: true })).toBeVisible();
  assert.deepEqual(
    batches.map(batch => batch.ids.length),
    [250, 250, 250, 250, 50],
  );
  assert.equal(new Set(batches.flatMap(batch => batch.ids)).size, 1050);
  assert.equal(
    batches.some(batch => batch.ids.includes('long-build-late')),
    false,
  );
  assert.equal(isSeen(runtime.store, 'long-build-0'), true);
  assert.equal(isSeen(runtime.store, 'long-build-late'), false);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Mark all seen (1051)', exact: true })).toBeVisible();
});

test('seen feedback waits for its refresh when a background poll is in flight', async t => {
  const { runtime, page } = await demo(t);
  await page.goto(runtime.url + '/#activity/unread');
  // Hold the poll only once the page shows what it will mark.
  await expect(page.getByRole('button', { name: /^Mark all seen/ })).toBeVisible();
  const started = Promise.withResolvers<void>();
  const release = gate(t, 'background poll');
  let holdFirst = true;
  await page.route('**/api/state', async route => {
    const response = await route.fetch();
    if (holdFirst) {
      holdFirst = false;
      started.resolve();
      await release.opened;
    }
    await route.fulfill({ response });
  });
  try {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await started.promise;
    const ack = page.waitForResponse(response => response.url().endsWith('/api/ack'));
    await page.getByRole('button', { name: /^Mark all seen/ }).click();
    await ack;
    await expect(page.getByRole('dialog')).not.toBeVisible();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(page.locator('#undo-toast')).not.toBeVisible({ timeout: 500 });
  } finally {
    release.release();
  }
  await expect(page.locator('#undo-toast')).toContainText('marked seen');
  await expect(page.locator('.feed-actions button')).toHaveCount(0);
});

test('Unread only filters a grouped run by the status it shows and acknowledges only its unseen members', async t => {
  const { runtime, page } = await demo(t);
  const time = new Date(Date.now() + 1000).toISOString();
  runtime.store.insertEvents([
    {
      id: 'scope-failed',
      repoId: 'demo-orders',
      kind: 'build',
      title: 'Status scope run',
      time,
      data: { buildId: 460, status: 'completed', result: 'failed' },
    },
    {
      id: 'scope-partial',
      repoId: 'demo-orders',
      kind: 'build',
      title: 'Status scope run',
      time,
      seen: true,
      observedAt: new Date(Date.now() + 2000).toISOString(),
      data: { buildId: 460, status: 'completed', result: 'partiallySucceeded' },
    },
  ]);
  await page.goto(runtime.url + '/#activity/unread');
  await expect(page.locator('li[data-event-id="scope-partial"] .kind')).toHaveText('CI partially succeeded');
  const toggle = page.getByRole('button', { name: /^Activity type:/ });
  await toggle.click();
  await page.getByRole('option', { name: 'Partially succeeded', exact: true }).click();
  await expect(page.locator('li.row')).toHaveCount(1);
  await page.getByRole('button', { name: 'Mark all matching seen (1)', exact: true }).click();
  await expect(page.locator('li.row')).toHaveCount(0);
  assert.equal(isSeen(runtime.store, 'scope-failed'), true);
  assert.equal(isSeen(runtime.store, 'demo-pr-1'), false);
});

test('People detail only acknowledges the updates that matched the originating row', async t => {
  const { runtime, page } = await demo(t);
  const common = { repoId: 'demo-orders', kind: 'build', time: new Date().toISOString() } satisfies Partial<ActivityEvent>;
  runtime.store.insertEvents([
    { ...common, id: 'alice-build', actor: 'Alice Example', title: 'Alice run', data: { buildId: 18001, status: 'queued' } },
    {
      ...common,
      id: 'other-build',
      actor: 'Chris Example',
      title: 'Chris run',
      data: { buildId: 18001, status: 'completed', result: 'failed' },
    },
  ]);
  await page.goto(runtime.url + '/#activity');
  await page.getByRole('searchbox', { name: 'Search activity' }).fill('people:Alice Example');
  await page.locator('li[data-event-id="alice-build"] button.feed-title').click();
  await expect(page).toHaveURL(/#event\/alice-build$/);
  await page.reload();
  const mark = page.getByRole('button', { name: 'Mark seen', exact: true });
  await expect(mark).toHaveAttribute('data-event-ids', JSON.stringify(['alice-build']));
  await mark.click();
  await expect(page.getByRole('button', { name: 'Mark unseen', exact: true })).toBeVisible();
  assert.equal(isSeen(runtime.store, 'alice-build'), true);
  assert.equal(isSeen(runtime.store, 'other-build'), false);
});

test('an unread backlog beyond the shown rows is confirmed with its count below and then reads zero', async t => {
  const { runtime, page } = await demo(t);
  runtime.store.acknowledge(runtime.store.listEvents().map(event => event.id));
  runtime.store.insertEvents(
    Array.from({ length: 150 }, (_, index) => ({
      id: `backlog-${index}`,
      repoId: 'demo-orders',
      kind: 'push',
      title: `Backlog push ${index}`,
      branch: 'main',
      time: new Date(Date.now() - index * 60000).toISOString(),
      data: mainPush(`backlog-${index}`),
    })),
  );
  await page.goto(runtime.url + '/#activity/unread');
  const summary = page.getByRole('region', { name: 'Activity summary' });
  await expect(summary.locator('.headline b')).toHaveText('150 new items');
  await expect(page.locator('[data-summary-kind="Pushes"] .val')).toHaveText('150');
  await page.getByRole('button', { name: 'Mark all seen (150)', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'Mark 150 updates as seen?' });
  await expect(confirm).toContainText('100 are below the rows shown.');
  await confirm.getByRole('button', { name: 'Mark as seen', exact: true }).click();
  await expect(page.getByText('150 updates marked seen.')).toBeVisible();
  await expect(summary.locator('.headline b')).toHaveText('No new updates');
  await expect(page.locator('[data-summary-kind="Pushes"] .val')).toHaveText('0');
});

test('after the newest rows are marked seen, one catch-up action clears the older backlog and stops at what the page showed', async t => {
  const { runtime, page } = await demo(t);
  runtime.store.acknowledge(runtime.store.listEvents().map(event => event.id));
  const now = Date.now();
  const push = (id: string, minutesAgo: number): ActivityEvent => ({
    id,
    repoId: 'demo-orders',
    kind: 'push',
    title: id,
    branch: 'main',
    time: new Date(now - minutesAgo * 60000).toISOString(),
    data: mainPush(id),
  });
  const newer = Array.from({ length: 53 }, (_, i) => push(`newer-${i}`, i));
  const older = Array.from({ length: 235 }, (_, i) => push(`older-${i}`, 60 + i));
  runtime.store.insertEvents([...newer, ...older]);
  runtime.store.acknowledge(newer.map(event => event.id));
  // The poll's interval is created at page load, so the clock goes in before a fresh load of Activity and is paused
  // once the page has read its snapshot. The page then keeps that snapshot until the test acts.
  await page.clock.install();
  // A page left paused takes seconds to close.
  defer(t, () => page.clock.resume());
  await page.goto(runtime.url + '/#activity');
  await page.reload();
  const headline = page.getByRole('region', { name: 'Activity summary' }).locator('.headline b');
  const catchUp = page.getByRole('button', { name: 'Mark all seen (235)', exact: true });
  await expect(headline).toHaveText('235 new items');
  // The clock keeps flowing until the pause, so the target leaves room; a poll the jump fires reads the same snapshot.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5000));
  await expect(catchUp).toBeVisible();
  await expect(page.getByRole('button', { name: /^Mark shown seen/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect(page.locator('li[data-event-id]')).toHaveCount(100);
  await expect(headline).toHaveText('235 new items');
  await expect(catchUp).toBeVisible();
  // Recorded after the page loaded, with a source time older than every row.
  runtime.store.insertEvents([push('late', 600)]);
  await catchUp.click();
  const confirm = page.getByRole('dialog', { name: 'Mark 235 updates as seen?' });
  const below = 235 - (await page.locator('li[data-event-id^="older-"]').count());
  assert.ok(below > 0 && below < 235);
  await expect(confirm).toContainText(`${below} are below the rows shown. Updates recorded after this page loaded stay unread.`);
  await confirm.getByRole('button', { name: 'Mark as seen', exact: true }).click();
  await expect(page.getByText('235 updates marked seen.')).toBeVisible();
  await expect(headline).toHaveText('1 new item');
  assert.ok(older.every(event => isSeen(runtime.store, event.id)));
  assert.equal(isSeen(runtime.store, 'late'), false);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByText('235 updates marked unseen.')).toBeVisible();
  await expect(headline).toHaveText('236 new items');
});

test('Unread only offers one bulk action that clears a fully shown list without a dialog', async t => {
  const { runtime, page } = await demo(t);
  const total = runtime.store.queryActivity({ view: 'new' }).newUpdates;
  assert.ok(total > 0 && total < 50);
  runtime.store.setSetting('savedActivityFilters', [
    { id: 'pushes', name: 'Pushes', filters: { view: 'new', search: '', kind: 'push', repoIds: null, people: '' } },
  ]);
  await page.goto(runtime.url + '/#activity/unread');
  const bar = page.locator('.feed-actions button');
  await expect(bar).toHaveCount(1);
  await expect(bar).toHaveText(`Mark all seen (${total})`);
  // The saved-filter picker defers redraws while open; the write's refresh must still land.
  const release = gate(t, 'seen write');
  await page.route(
    '**/api/ack',
    async route => {
      const response = await route.fetch();
      await release.opened;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await bar.click();
  await page.getByRole('button', { name: 'Saved filters', exact: true }).click();
  await expect(page.getByRole('listbox', { name: 'Saved filters' })).toBeVisible();
  release.release();
  await expect(page.getByText(`${total} updates marked seen.`)).toBeVisible();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.locator('li[data-event-id]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: 'Activity summary' }).locator('.headline b')).toHaveText('No new updates');
  // With nothing to mark there is no empty action bar.
  await expect(page.locator('.feed-actions')).toHaveCount(0);
  assert.equal(runtime.store.queryActivity({ view: 'new' }).newUpdates, 0);
});

test('a refresh that answers late leaves the Undo toast of a Seen mark in place', async t => {
  const { page } = await setup(t);
  const held = gate(t, 'refresh response');
  await page.route('**/api/refresh', async route => {
    await held.opened;
    await route.continue();
  });
  const refreshed = page.waitForResponse('**/api/refresh');
  await page.getByRole('button', { name: 'Refresh activity', exact: true }).first().click();
  await page.locator('li[data-event-id] .seen-toggle[aria-pressed="false"]').first().click();
  const undo = page.locator('#undo-toast').getByRole('button', { name: 'Undo' });
  await expect(undo).toBeVisible();
  held.release();
  await refreshed;
  await expect(page.locator('#toast')).toContainText('Activity refresh queued.');
  await expect(undo).toBeVisible();
});

test('a saved filter rename that finishes after a Seen mark leaves its Undo in place', async t => {
  const { runtime, page } = await demo(t);
  runtime.store.setSetting('savedActivityFilters', [
    { id: 'keep', name: 'Keep me', filters: { search: '', people: '', kind: '', repoIds: null, view: 'new' } },
  ]);
  await page.goto(runtime.url + '/#activity/unread');
  await page.locator('#saved-filter-toggle').click();
  await page.getByRole('option', { name: /Keep me/ }).click();
  const renaming = gate(t, 'filter rename');
  await page.route('**/api/activity-filters/keep', async route => {
    await renaming.opened;
    await route.continue();
  });
  await page.getByRole('button', { name: 'More saved filter actions' }).click();
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  const rename = page.getByRole('dialog', { name: 'Rename Activity filter' });
  await rename.getByRole('textbox', { name: 'Filter name' }).fill('Renamed');
  const sent = page.waitForRequest('**/api/activity-filters/keep');
  await rename.getByRole('button', { name: 'Save' }).click();
  await sent;
  // The modal stays open while it saves, so mark the row the way a script or a second click on the page would.
  await page.locator('li[data-event-id] [data-action="ack-item"]').first().dispatchEvent('click');
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeVisible();
  renaming.release();
  await expect(page.getByText('Filter renamed.')).toBeVisible();
  await expect(undo).toBeVisible();
});

test('a refresh started while Undo shows reports its outcome and keeps Undo', async t => {
  const { page } = await setup(t);
  await page.locator('li[data-event-id] .seen-toggle[aria-pressed="false"]').first().click();
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeVisible();
  await page.getByRole('button', { name: 'Refresh activity', exact: true }).first().click();
  await expect(page.getByText('Activity refresh queued.')).toBeVisible();
  await expect(undo).toBeVisible();
  await capture(page, 'undo-and-message-desktop.png');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(undo).toBeInViewport();
  await expect(page.getByText('Activity refresh queued.')).toBeInViewport();
  await capture(page, 'undo-and-message-390.png');
});

test('a message that appears while the pointer is on Undo does not move it', async t => {
  const { page } = await setup(t);
  await page.locator('li[data-event-id] .seen-toggle[aria-pressed="false"]').first().click();
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeVisible();
  const before = await undo.boundingBox();
  await page.getByRole('button', { name: 'Refresh activity', exact: true }).first().click();
  await expect(page.getByText('Activity refresh queued.')).toBeVisible();
  assert.deepEqual(await undo.boundingBox(), before);
});

test('Start from scratch withdraws the Undo offer for the activity it deletes', async t => {
  const { page } = await groupedFixture(t);
  // The test server runs in demo mode, which refuses a reset; answer as a live server that accepted it.
  await page.route('**/api/reset', route => route.fulfill({ status: 202, json: { started: true } }));
  await page.locator('li[data-event-id] [data-action="ack-item"]').first().click();
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeVisible();
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Start from scratch' }).click();
  await page.getByRole('button', { name: 'Delete and import again' }).click();
  await expect(page.getByText(/^Starting from scratch\./)).toBeVisible();
  await expect(undo).toBeHidden();
});
