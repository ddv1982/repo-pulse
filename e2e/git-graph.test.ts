import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { capture, cleanupStack, defer, listen, openPage, refreshNow } from './fixtures/app.ts';
import { createCheckoutGit } from '../server/checkout-git.ts';
import { expect } from '@playwright/test';
import { TEST_KEY } from '../test/fixtures/access.ts';
import { checkoutFixture, git } from '../test/fixtures/checkout.ts';
import { createStore } from '../server/store.ts';
import { present } from '../test/fixtures/typed.ts';
import { setup } from './fixtures/ui-app.ts';
import { testApp } from '../test/fixtures/app.ts';

// About 370 lines of checks with no single slow step: 16 to 42 s alone, so the suite's 60 s limit is too close under load.
test('Git Graph shows a merged branch and exact CI links alongside the Activity feed', { timeout: 120_000 }, async t => {
  const { source, local, repo, checkoutGit, commit } = checkoutFixture(cleanupStack(t));
  git(local, 'switch', '-c', 'graph-topic');
  const topicSubject = 'Feature branch work · Andre\u0301 Lane';
  // Pass the subject on stdin: Git on macOS precomposes command-line arguments, which would drop the decomposed accent.
  execFileSync('git', ['-C', local, 'commit', '--allow-empty', '--author', 'José van Dijk <jose@example.test>', '-F', '-'], {
    input: `${topicSubject}\n\nBody-only marker: retry journal, checksum <diagnostic>. Literal people:platform.\n`,
  });
  const topic = git(local, 'rev-parse', 'HEAD');
  git(local, 'push', '--set-upstream', 'origin', 'graph-topic');
  git(source, 'fetch', 'origin');
  git(source, 'switch', '--track', 'origin/graph-topic');
  git(local, 'switch', 'main');
  git(local, 'merge', '--no-ff', 'graph-topic', '-m', 'Merge graph topic');
  const head = git(local, 'rev-parse', 'HEAD');
  const longRef = 'feature/long-reference-for-testing-that-must-not-push-linked-ci-and-pr-offscreen';
  git(local, 'branch', longRef);
  const store = createStore();
  defer(t, () => store.close());
  store.saveRepo(repo);
  const time = new Date().toISOString();
  store.insertEvents([
    {
      id: 'finished-pr',
      repoId: repo.id,
      kind: 'pr',
      time,
      title: 'Graph topic PR',
      data: { pullRequestId: 7, status: 'completed', mergeCommit: head },
    },
    {
      id: 'build-on-merge',
      repoId: repo.id,
      kind: 'build',
      time,
      title: 'Merge pipeline',
      data: { buildId: 9, status: 'completed', result: 'succeeded', sourceVersion: head },
    },
    {
      id: 'pr-preview',
      repoId: repo.id,
      kind: 'build',
      time,
      title: 'Preview pipeline',
      branch: 'refs/pull/7/merge',
      data: { buildId: 10, status: 'completed', result: 'failed', sourceVersion: 'f'.repeat(40) },
    },
  ]);
  const app = testApp({ store, checkoutGit });
  const url = await listen(t, app);
  const page = await openPage(t, { key: TEST_KEY });
  await page.goto(`${url}/#activity`);
  await page.getByText('Activity lane key', { exact: true }).click();
  await expect(page.getByText(/Lines can pass rows of other branches/)).toBeVisible();
  await page.getByRole('link', { name: 'Open Git Graph', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Git Graph' })).toBeVisible();
  await expect(page.locator('#graph-repo option').first()).toHaveText(`${repo.name} · ${repo.project}`);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const heights = await page
      .locator('#graph-repo, #graph-reload')
      .evaluateAll(controls => controls.map(control => control.getBoundingClientRect().height));
    assert.equal(heights.length, 2);
    assert.equal(heights[0], heights[1], `Repository select and Reload graph share a height at ${width}px`);
  }
  await expect(page.locator('.graph-subject').first()).toHaveText('Merge graph topic');
  await expect(page.locator(`#commit-${topic}`)).toContainText('Feature branch work');
  await expect(page.locator(`#commit-${head} .graph-rail path`)).toHaveCount(2);
  await expect(page.getByRole('link', { name: 'CI · Succeeded' })).toHaveAttribute('href', '#event/build-on-merge');
  await expect(page.getByRole('link', { name: 'CI · Succeeded' }).locator('time')).toHaveAttribute('datetime', time);
  await expect(page.getByRole('link', { name: 'PR · Merged' })).toHaveAttribute('href', '#event/finished-pr');
  await expect(page.getByRole('link', { name: 'CI · Failed' })).toHaveCount(0);
  await expect(page.locator(`#commit-${head} .graph-ref[title="${longRef}"]`)).toBeVisible();
  const search = page.getByRole('searchbox', { name: 'Search commits' });
  // On a phone the filters fold into the Filters disclosure, as on Activity; `/` opens it and focuses the search.
  await expect(page.getByRole('button', { name: 'Filters', exact: true })).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await expect(page.getByRole('searchbox')).toHaveCount(1);
  const topicRow = page.locator(`#commit-${topic}`);
  const rows = page.locator('.graph-commit');
  const shown = () => rows.evaluateAll(items => items.map(item => item.id));

  // A search shows only the matching commits, with Activity's rules: People matches author names by word prefixes.
  await search.fill('Feature | people:Jo Dij');
  await expect.poll(shown).toEqual([`commit-${topic}`]);
  await expect(topicRow.locator('.graph-author mark')).toHaveText(['Jo', 'Dij']);
  await expect(search).toBeFocused();
  // Without people:, two or more words still find the author by word starts and mark them.
  await search.fill('jo dij');
  await expect.poll(shown).toEqual([`commit-${topic}`]);
  await expect(topicRow.locator('.graph-author mark')).toHaveText(['Jo', 'Dij']);
  // Spaces belong to the term; commas separate terms, any of which may match.
  await search.fill('branch work');
  await expect.poll(shown).toEqual([`commit-${topic}`]);
  await search.fill('work José');
  await expect(page.getByText('No commits match these filters.')).toBeVisible();
  await expect(rows).toHaveCount(0);
  await search.fill('Merge graph topic, branch work');
  await expect.poll(shown).toEqual([`commit-${head}`, `commit-${topic}`]);
  await expect(page.locator(`#commit-${head} .graph-subject mark`)).toHaveText('Merge graph topic');
  await search.fill('journal, checksum');
  await expect(topicRow.locator('.graph-match-detail mark')).toHaveText(['journal', 'checksum']);
  await expect(topicRow.locator('.graph-match-detail')).toContainText('<diagnostic>');
  await expect(topicRow.locator('.graph-match-detail diagnostic')).toHaveCount(0);
  // Quoting the whole search keeps a literal people: marker searchable, as in Activity.
  await search.fill('"people:platform"');
  await expect(topicRow.locator('.graph-match-detail mark')).toHaveText('people:platform');
  await search.fill('jose@example.test');
  await expect(topicRow.locator('.graph-match-detail mark')).toHaveText('jose@example.test');
  for (const query of [topic.slice(0, 9), topic.slice(-12), '\u0301 Lane']) {
    await search.fill(query);
    await expect.poll(shown).toEqual([`commit-${topic}`]);
  }
  await search.fill(longRef);
  await expect.poll(shown).toEqual([`commit-${head}`]);
  await search.fill(`people:${Array.from({ length: 13 }, (_, i) => `Person ${i}`).join(', ')}`);
  await expect(page.getByText('Enter up to 12 names and 300 characters in People.')).toBeVisible();
  await expect(rows).toHaveCount(3);
  await search.fill('Feature | people:Another author');
  await expect(rows).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear filter' }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await expect(rows).toHaveCount(3);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    const graph = page.locator('.graph-commits');
    assert.ok(await graph.evaluate(list => list.scrollWidth <= list.clientWidth));
    const marker = await page.locator(`#commit-${head} .graph-rail circle`).boundingBox();
    assert.ok(marker && Math.abs(marker.width - marker.height) < 1, 'Branch nodes stay round as rows wrap');
  }
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  // The Type menu filters by the graph's columns, as Activity's Type menu does, and combines with the search.
  const typeToggle = page.locator('#graph-type-toggle');
  await typeToggle.click();
  for (const name of ['All commits', 'Pull requests', 'CI runs', 'Failed CI runs', 'Tags', 'Branch tips', 'Merge commits'])
    await expect(page.getByRole('option', { name, exact: true })).toBeVisible();
  await page.getByRole('option', { name: 'Merge commits', exact: true }).click();
  await expect.poll(shown).toEqual([`commit-${head}`]);
  await expect(typeToggle).toBeFocused();
  await expect(page.getByRole('button', { name: 'Filters · 1', exact: true })).toBeVisible();
  await search.fill('branch work');
  await expect(page.getByText('No commits match these filters.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Filters · 2', exact: true })).toBeVisible();
  await search.fill('');
  await typeToggle.click();
  await page.getByRole('option', { name: 'Pull requests', exact: true }).click();
  await expect.poll(shown).toEqual([`commit-${head}`]);
  // Invalid search text leaves the Type filter applied.
  await search.fill(`people:${Array.from({ length: 13 }, (_, i) => `Person ${i}`).join(', ')}`);
  await expect(page.getByRole('status').filter({ hasText: /Enter up to 12 names and 300 characters in People\..*1 match/s })).toBeVisible();
  await expect.poll(shown).toEqual([`commit-${head}`]);
  await search.fill('');
  // The filters last for the browser session, as Activity's do.
  await page.reload();
  await expect(typeToggle).toHaveText(/Pull requests/);
  await expect.poll(shown).toEqual([`commit-${head}`]);
  await capture(page, 'git-graph-filters-phone.png');
  await page.getByRole('button', { name: 'Clear filter' }).click();
  await expect(typeToggle).toHaveText(/All commits/);
  await expect(rows).toHaveCount(3);
  // Folded filters reappear when the screen widens, and the Type menu is not clipped when few commits are shown.
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await expect(search).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 844 });
  await expect(search).toBeVisible();
  await search.fill('nothing matches this');
  await expect(page.getByText('No commits match these filters.')).toBeVisible();
  await typeToggle.click();
  await page.getByRole('option', { name: 'Merge commits', exact: true }).click();
  await expect(typeToggle).toHaveText(/Merge commits/);
  await page.getByRole('button', { name: 'Clear filter' }).click();
  // Narrowing hides the focused search inside the folded filters; focus moves to the Filters button.
  await search.focus();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', { name: 'Filters', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await expect(rows).toHaveCount(3);

  // Saved filters work as on Activity: save, clear, choose one to restore it, then change and update it.
  const presets = page.locator('#saved-filter-toggle');
  await typeToggle.click();
  await page.getByRole('option', { name: 'Merge commits', exact: true }).click();
  await page.getByRole('button', { name: 'Save filter…' }).click();
  await expect(page.getByRole('dialog')).toContainText('Current checkout · Merge commits');
  await page.getByRole('textbox', { name: 'Filter name' }).fill('Merges');
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
  await expect(presets).toHaveAccessibleName('Saved filter: Merges');
  await page.getByRole('button', { name: 'Clear filter', exact: true }).click();
  await expect(presets).toHaveAccessibleName('Saved filters');
  await expect(rows).toHaveCount(3);
  await presets.click();
  await page.getByRole('option', { name: /^Merges/ }).click();
  await expect(page.getByText('Applied “Merges”.')).toBeVisible();
  await expect.poll(shown).toEqual([`commit-${head}`]);
  await expect(typeToggle).toHaveText(/Merge commits/);
  await search.fill('graph topic');
  await expect(presets).toHaveAccessibleName('Saved filter: Merges, modified');
  await page.getByRole('button', { name: 'Update “Merges”' }).click();
  await expect(page.getByText('Saved filter updated.')).toBeVisible();
  await expect(presets).toHaveAccessibleName('Saved filter: Merges');
  // A reload keeps the saved filter in use, unmodified.
  await page.reload();
  await expect(presets).toHaveAccessibleName('Saved filter: Merges');
  await expect.poll(shown).toEqual([`commit-${head}`]);
  // A saved filter without a search or Type shows the whole history again, in its own History.
  await page.getByRole('button', { name: 'Clear filter', exact: true }).click();
  await expect(rows).toHaveCount(3);
  await page.getByLabel('History', { exact: true }).selectOption('local');
  await page.getByRole('button', { name: 'Save filter…' }).click();
  await page.getByRole('textbox', { name: 'Filter name' }).fill('All branches');
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
  await expect(presets).toHaveAccessibleName('Saved filter: All branches');
  await presets.click();
  await page.getByRole('option', { name: /^Merges/ }).click();
  await expect.poll(shown).toEqual([`commit-${head}`]);
  await presets.click();
  await page.getByRole('option', { name: /^All branches/ }).click();
  await expect(rows).toHaveCount(3);
  await expect(page.getByLabel('History', { exact: true })).toHaveValue('local');
  await page.getByLabel('History', { exact: true }).selectOption('checkout');
  await expect(rows).toHaveCount(3);

  // A match older than the first page is found without asking for older history.
  for (let i = 0; i < 50; i++) git(local, 'commit', '--allow-empty', '-m', `Later commit ${i}`);
  await search.fill('people:Jo Dij');
  await page.getByRole('button', { name: 'Reload graph' }).click();
  await expect(page.getByRole('status').filter({ hasText: /1 match.*53 commits searched.*End of available history/s })).toBeVisible();
  await expect.poll(shown).toEqual([`commit-${topic}`]);
  // Lines that pass hidden commits are dashed, and the status says so.
  await search.fill('Later commit 49, Feature branch');
  await expect.poll(shown).toEqual([expect.stringMatching(/^commit-/), `commit-${topic}`]);
  await expect(page.locator('.graph-rail path.graph-skip')).not.toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'Dashed lines skip commits that don’t match' })).toBeVisible();
  await capture(page, 'git-graph-search-phone.png');
  // Stop during the pause before a search starts keeps it from starting.
  const searches: string[] = [];
  const onRequest = (request: import('@playwright/test').Request) => {
    if (request.url().includes('/graph/search')) searches.push(request.url());
  };
  page.on('request', onRequest);
  await search.fill('Later commit 48');
  await page.getByRole('button', { name: 'Stop search' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Search stopped' })).toBeVisible();
  await page.waitForTimeout(500);
  page.off('request', onRequest);
  assert.deepEqual(searches, []);
  await expect(page.getByRole('button', { name: 'Continue search' })).toBeVisible();
  await page.getByRole('button', { name: 'Clear filter' }).click();

  await page.getByRole('button', { name: 'Load more commits' }).click();
  await expect(rows).toHaveCount(53);
  const build = page.getByRole('link', { name: 'CI · Succeeded' });
  await build.evaluate(link => link.scrollIntoView({ block: 'center' }));
  const scrollY = await page.evaluate(() => window.scrollY);
  assert.ok(scrollY > 1000);
  await build.click();
  await expect(page.locator('#page .status-chip').first()).toHaveText('Succeeded');
  await page.getByRole('link', { name: /Back to Git Graph/ }).click();
  await expect(rows).toHaveCount(53);
  await expect(build).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scrollY);
  await build.click();
  await expect(page.locator('#page .status-chip').first()).toHaveText('Succeeded');
  await page.getByRole('link', { name: 'Git Graph', exact: true }).click();
  await expect(rows).toHaveCount(50);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);

  git(local, 'switch', '-c', 'unrelated-graph-branch');
  const unrelated = commit(local, 'local-only.txt', 'Local-only history marker');
  git(local, 'switch', 'main');
  await search.fill('Local-only history marker');
  await expect(page.getByText('No commits match these filters.')).toBeVisible();
  const history = page.getByLabel('History', { exact: true });
  await history.selectOption('local');
  await expect.poll(shown).toEqual([`commit-${unrelated}`]);
  await expect(page.getByRole('status').filter({ hasText: 'Checkout and all local branches' })).toBeVisible();
  await history.selectOption('checkout');
  await expect(page.getByText('No commits match these filters.')).toBeVisible();
  await search.fill('people:Jo Dij');
  await expect.poll(shown).toEqual([`commit-${topic}`]);

  await page.getByRole('link', { name: 'Activity', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Preview pipeline/ })).toBeVisible();
  const activitySearch = page.getByRole('searchbox', { name: 'Search activity' });
  if (!(await activitySearch.isVisible())) await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await expect(activitySearch).toHaveValue('');
  // Git Graph's saved filters are not offered on Activity.
  await expect(page.locator('#saved-filter-toggle')).toHaveCount(0);
  await activitySearch.fill('Preview pipeline');

  await page.getByRole('link', { name: 'Repositories', exact: true }).click();
  git(local, 'switch', 'graph-topic');
  store.resetActivity();
  store.commitPage({
    repoId: repo.id,
    entities: ['main', 'graph-topic'].map(name => ({ type: 'ref' as const, id: `refs/heads/${name}`, data: { active: true } })),
  });
  await page.getByRole('link', { name: 'Git Graph', exact: true }).click();
  await expect(page.locator('.graph-subject').first()).toHaveText(topicSubject);
  await expect(page.locator('.checkout-bar')).toContainText('graph-topic');
  await expect(search).toHaveValue('people:Jo Dij');
  await expect(page.locator('.graph-link')).toHaveCount(0);

  git(local, 'config', 'core.sshCommand', 'unused');
  await page.getByRole('button', { name: 'Reload graph' }).click();
  await expect(page.getByRole('alert')).toContainText('core.sshcommand');
  await expect(page.locator('.graph-commit')).toHaveCount(0);
  git(local, 'config', '--unset', 'core.sshCommand');
  await page.getByRole('link', { name: 'Activity', exact: true }).click();
  await page.getByRole('link', { name: 'Git Graph', exact: true }).click();
  await expect(page.locator('.graph-subject').first()).toHaveText(topicSubject);
  await expect(page.locator('.graph-commit')).toHaveCount(1);
  await page.getByRole('button', { name: 'Clear filter' }).click();

  const checkout = page.locator('.checkout-bar');
  const remoteTip = commit(source, 'graph-remote.txt', 'Graph upstream update');
  git(source, 'push', 'origin', 'graph-topic');
  await checkout.getByRole('button', { name: 'Check for updates' }).click();
  await expect(checkout).toContainText('1 commit behind');
  await expect(page.locator(`#commit-${remoteTip}`)).toBeVisible();
  assert.equal(git(local, 'rev-parse', 'HEAD'), topic);
  await checkout.getByRole('button', { name: 'Pull', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Pull', exact: true }).click();
  await expect(page.locator(`#commit-${remoteTip}`)).toHaveAttribute('aria-current', 'true');
  await expect(search).toHaveValue('');

  const switchButton = checkout.getByRole('button', { name: 'Switch branch…' });
  const picker = page.locator('#branch-dialog');
  await switchButton.click();
  await page.keyboard.press('Escape');
  await expect(switchButton).toBeFocused();
  await switchButton.click();
  await picker.getByRole('button', { name: /^main/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Switch branch', exact: true }).click();
  await expect(page.locator('.checkout-bar .checkout-state > code').first()).toHaveText('main');
  await expect(page.locator('.graph-subject').first()).toHaveText('Later commit 49');

  git(local, 'switch', 'graph-topic');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('Checkout changed. Reload the graph to see the current history.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Load more commits' })).toBeDisabled();
  await page.getByRole('button', { name: 'Reload graph' }).click();
  await expect(page.locator('.graph-subject').first()).toHaveText('Graph upstream update');
  await capture(page, 'git-graph-checkout-phone.png');

  git(local, 'switch', 'main');
  store.insertEvents([
    {
      id: 'topic-ci',
      repoId: repo.id,
      kind: 'build',
      time,
      title: 'Topic CI',
      data: { buildId: 16, status: 'completed', result: 'failed', sourceVersion: topic, sourceBranch: 'refs/heads/graph-topic' },
    },
  ]);
  await page.getByRole('button', { name: 'Reload graph' }).click();
  await expect(page.locator('.graph-subject').first()).toHaveText('Later commit 49');
  await page.getByRole('button', { name: 'Load more commits' }).click();
  await page.getByRole('link', { name: 'CI · Failed' }).click();
  await page.getByRole('button', { name: 'Switch to graph-topic…' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Switch branch', exact: true }).click();
  await expect(page.locator('.checkout-bar .checkout-state > code').first()).toHaveText('graph-topic');
  await page.getByRole('link', { name: /Back to Git Graph/ }).click();
  await expect(page.locator('.graph-subject').first()).toHaveText('Graph upstream update');
  await expect(search).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Load more commits' })).toHaveCount(0);
});

test('a branch label on Git Graph switches the checkout after the usual confirmation', async t => {
  const { source, local, repo, checkoutGit } = checkoutFixture(cleanupStack(t));
  git(source, 'push', 'origin', 'main:release');
  git(source, 'push', 'origin', 'main:unwatched');
  git(local, 'fetch', 'origin');
  const store = createStore();
  defer(t, () => store.close());
  store.saveRepo(repo);
  store.commitPage({
    repoId: repo.id,
    entities: ['main', 'release'].map(name => ({ type: 'ref' as const, id: `refs/heads/${name}`, data: { active: true } })),
  });
  const url = await listen(t, testApp({ store, checkoutGit }));
  const page = await openPage(t, { key: TEST_KEY });
  await page.goto(`${url}/#graph`);
  const release = page.getByRole('button', { name: 'Switch to release (origin/release)' });
  await expect(release).toBeVisible();
  // The checked-out branch, its upstream and an unwatched branch stay plain.
  await expect(page.locator('.graph-ref', { hasText: /^main \(checked out\)$/ })).toHaveCount(1);
  await expect(page.locator('button.graph-ref', { hasText: 'origin/unwatched' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Switch to main (origin/main)' })).toHaveCount(0);

  await release.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Switch the local checkout from main to release.');
  await page.keyboard.press('Escape');
  await expect(release).toBeFocused();

  await release.click();
  await dialog.getByRole('button', { name: 'Switch branch', exact: true }).click();
  await expect(page.getByText('Switched to release.')).toBeVisible();
  await expect(page.locator('.checkout-bar .checkout-state > code').first()).toHaveText('release');
  assert.equal(git(local, 'branch', '--show-current'), 'release');
  assert.equal(git(local, 'config', 'branch.release.merge'), 'refs/heads/release');
  await expect(page.locator('.graph-ref', { hasText: /^release \(checked out\)$/ })).toHaveCount(1);
  await expect(page.locator('#checkout-state-' + repo.id)).toBeFocused();
  await expect(page.getByRole('button', { name: 'Switch to main (main)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Switch to main (origin/main)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Switch to release (origin/release)' })).toHaveCount(0);
});

test('picking a repository with the pointer leaves no focus ring, while keyboard focus still shows one', async t => {
  const { page } = await setup(t);
  await page.getByRole('link', { name: 'Git Graph', exact: true }).click();
  const select = page.locator('#graph-repo');
  const ring = () =>
    select.evaluate(element => ({ focusVisible: element.matches(':focus-visible'), outline: getComputedStyle(element).outlineStyle }));
  for (const theme of ['Light', 'Dark']) {
    await page.getByRole('button', { name: theme, exact: true }).click();
    const current = await select.inputValue();
    await select.click();
    assert.deepEqual(await ring(), { focusVisible: false, outline: 'none' }, `${theme}: opening with the pointer`);
    const other = page.locator('#graph-repo option:not(:checked)').first();
    const value = present(await other.getAttribute('value'));
    await other.click();
    await expect(select).toHaveValue(value);
    assert.notEqual(value, current);
    await expect(select).toBeFocused();
    assert.deepEqual(await ring(), { focusVisible: false, outline: 'none' }, `${theme}: after a pointer pick`);
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(select).toBeFocused();
    assert.deepEqual(await ring(), { focusVisible: true, outline: 'solid' }, `${theme}: keyboard focus`);
  }
});

test('a long repository name wraps inside the picker on a narrow screen', async t => {
  const { page, runtime } = await setup(t);
  const first = present(runtime.store.listRepos()[0]);
  const name = 'customer-onboarding-and-identity-verification-service';
  runtime.store.saveRepo({ ...first, id: 'long-name', azureId: 'long-name', name, project: 'Regulatory Reporting Platform' });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.reload();
  await page.getByRole('link', { name: 'Git Graph', exact: true }).click();
  await page.locator('#graph-repo').click();
  const option = page.locator('#graph-repo option', { hasText: name });
  await expect(option).toBeVisible();
  const box = present(await option.boundingBox());
  assert.ok(box.x >= 0 && box.x + box.width <= 320, `the option spans ${box.x} to ${box.x + box.width} on a 320px screen`);
  await expect(option).toContainText('Regulatory Reporting Platform');
});

test('a state answer that disables the shown repository moves the graph to the next one while its selector has focus', async t => {
  const cleanup = cleanupStack(t);
  const first = checkoutFixture(cleanup);
  const second = checkoutFixture(cleanup);
  const subjectA = first.commit(first.local, 'a.txt', 'Only in repository A');
  const subjectB = second.commit(second.local, 'b.txt', 'Only in repository B');
  const repoA = { ...first.repo, id: 'repo-a', azureId: 'repo-a', name: 'Alpha' };
  const repoB = { ...second.repo, id: 'repo-b', azureId: 'repo-b', name: 'Beta' };
  const store = createStore();
  defer(t, () => store.close());
  store.saveRepo(repoA);
  store.saveRepo(repoB);
  const app = testApp({
    store,
    checkoutGit: createCheckoutGit({ matchesRemote: url => url === first.remote || url === second.remote }),
  });
  const url = await listen(t, app);
  const page = await openPage(t, { key: TEST_KEY });
  const graphReads: string[] = [];
  page.on('request', request => {
    const match = /\/api\/repos\/([^/]+)\/graph/.exec(new URL(request.url()).pathname);
    if (match?.[1]) graphReads.push(match[1]);
  });
  await page.goto(`${url}/#graph`);
  const select = page.locator('#graph-repo');
  await expect(select).toHaveValue('repo-a');
  await expect(page.locator(`#commit-${subjectA}`)).toBeVisible();
  await select.focus();
  store.saveRepo({ ...repoA, disabled: true });
  await refreshNow(page);
  await expect(select).toHaveValue('repo-b');
  await expect(page.locator(`#commit-${subjectB}`)).toBeVisible();
  await expect(page.locator(`#commit-${subjectA}`)).toHaveCount(0);
  graphReads.length = 0;
  await page.getByRole('button', { name: 'Reload graph' }).click();
  await expect(page.locator(`#commit-${subjectB}`)).toBeVisible();
  assert.deepEqual([...new Set(graphReads)], ['repo-b']);
});

test('a state answer that disables the shown repository moves a focused graph to an unlinked one', async t => {
  const first = checkoutFixture(cleanupStack(t));
  const subjectA = first.commit(first.local, 'a.txt', 'Only in repository A');
  const repoA = { ...first.repo, id: 'repo-a', azureId: 'repo-a', name: 'Alpha' };
  const repoB = { ...first.repo, id: 'repo-b', azureId: 'repo-b', name: 'Beta', localPath: undefined };
  const store = createStore();
  defer(t, () => store.close());
  store.saveRepo(repoA);
  store.saveRepo(repoB);
  const app = testApp({
    store,
    checkoutGit: first.checkoutGit,
  });
  const url = await listen(t, app);
  const page = await openPage(t, { key: TEST_KEY });
  await page.goto(`${url}/#graph`);
  const select = page.locator('#graph-repo');
  await expect(select).toHaveValue('repo-a');
  await expect(page.locator(`#commit-${subjectA}`)).toBeVisible();
  await select.focus();
  store.saveRepo({ ...repoA, disabled: true });
  await refreshNow(page);
  await expect(select).toHaveValue('repo-b');
  await expect(page.locator(`#commit-${subjectA}`)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reload graph' })).toHaveCount(0);
  await expect(select).toBeFocused();
});

test('widening past 640px with the Git Graph Filters button focused moves focus to the search box', async t => {
  const { repo, checkoutGit } = checkoutFixture(cleanupStack(t));
  const store = createStore();
  defer(t, () => store.close());
  store.saveRepo(repo);
  const url = await listen(t, testApp({ store, checkoutGit }));
  const page = await openPage(t, { key: TEST_KEY });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#graph`);
  await page.locator('#graph-filters-toggle').focus();
  await page.setViewportSize({ width: 1100, height: 900 });
  await expect(page.locator('#graph-filters-toggle')).toBeHidden();
  await expect(page.locator('#graph-search')).toBeFocused();
});

test('saved filters sit at the end of the filter row on Activity and Git Graph, after the filters they save', async t => {
  const { repo, checkoutGit } = checkoutFixture(cleanupStack(t));
  const store = createStore();
  defer(t, () => store.close());
  store.saveRepo(repo);
  const url = await listen(t, testApp({ store, checkoutGit }));
  const page = await openPage(t, { key: TEST_KEY });
  // Where the filter controls wrap, the saved filter controls come after all of them on screen, as in keyboard order.
  const expectAfterFilters = async (label: string) => {
    await page.setViewportSize({ width: 800, height: 800 });
    const after = await page.evaluate(() => {
      const first = document.querySelector('.saved-filters')?.firstElementChild?.getBoundingClientRect();
      const controls = [...document.querySelectorAll('.filters-box .toolbar :is(input, select, button)')].map(control =>
        control.getBoundingClientRect(),
      );
      return Boolean(
        first && controls.every(box => box.bottom <= first.top + 1 || (Math.abs(box.top - first.top) < 2 && box.right <= first.left)),
      );
    });
    assert.ok(after, `${label}: saved filters follow every filter control at 800px`);
    await page.setViewportSize({ width: 1280, height: 800 });
  };
  for (const [route, search] of [
    ['activity', '#feed-search'],
    ['graph', '#graph-search'],
  ] as const) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${url}/#${route}`);
    await expect(page.locator(search)).toBeVisible();
    const save = page.getByRole('button', { name: 'Save filter…' });
    await expect(save).toBeVisible();
    await expectAfterFilters(`${route}, untouched`);
    // The page can still be settling after the history loads, so the positions are read until they agree.
    const placement = async () => {
      const [field, button] = await Promise.all([page.locator(search).boundingBox(), save.boundingBox()]);
      return Boolean(field && button && button.x > field.x + field.width && Math.abs(button.y - field.y) < 2);
    };
    await expect.poll(placement, { message: `${route}: Save filter follows the search box on the same line` }).toBe(true);
    // Keyboard order follows the layout: the search box comes before Save filter.
    const order = await page.evaluate(selector => {
      const field = document.querySelector(selector);
      const button = [...document.querySelectorAll('button')].find(element => element.textContent === 'Save filter…');
      return Boolean(field && button && field.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING);
    }, search);
    assert.ok(order, `${route}: Save filter follows the search box in keyboard order`);
    // A saved filter's list opens leftward from the end of the row, so it stays on screen.
    await page.locator(search).fill('initial');
    await save.click();
    await page.getByRole('textbox', { name: 'Filter name' }).fill(`Saved on ${route}`);
    await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await page.locator('#saved-filter-toggle').click();
    const panel = await page.locator('#saved-filter-panel').boundingBox();
    assert.ok(panel && panel.x >= 0 && panel.x + panel.width <= 1280, `${route}: the saved filter list stays on screen`);
    await capture(page, `saved-filters-${route}-wide.png`);
    await page.keyboard.press('Escape');
    await page.locator(search).fill('initial, changed');
    await expect(page.getByRole('button', { name: /^Update/ })).toBeVisible();
    await expectAfterFilters(`${route}, with a modified saved filter`);
    await page.getByRole('button', { name: 'More saved filter actions' }).click();
    await page.getByRole('menuitem', { name: 'Stop using filter' }).click();
    await expectAfterFilters(`${route}, after stopping the saved filter`);
    await capture(page, `saved-filters-${route}-800.png`);
    // On a phone the collapsed filters leave Save filter beside the Filters button, on the same line.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator(search)).toBeHidden();
    await expect(save).toBeVisible();
    // The saved filter controls start beside Filters; with longer text they can continue on the next line.
    const [toggle, first] = await Promise.all([
      page.locator(`#${route}-filters-toggle`).boundingBox(),
      page.locator('.saved-filters button').first().boundingBox(),
    ]);
    const middle = (box: { y: number; height: number }) => box.y + box.height / 2;
    assert.ok(toggle && first && Math.abs(middle(toggle) - middle(first)) < 2, `${route}: saved filters line up with Filters`);
    await capture(page, `saved-filters-${route}-phone.png`);
  }
});

test('clearing the search box stops using the saved filter on Activity and Git Graph, without changing it', async t => {
  const { repo, checkoutGit } = checkoutFixture(cleanupStack(t));
  const store = createStore();
  defer(t, () => store.close());
  store.saveRepo(repo);
  const url = await listen(t, testApp({ store, checkoutGit }));
  const page = await openPage(t, { key: TEST_KEY });
  await page.setViewportSize({ width: 1280, height: 800 });
  const writes: string[] = [];
  page.on('request', request => {
    if (request.method() === 'PATCH') writes.push(request.url());
  });
  for (const [route, search, setting] of [
    ['activity', '#feed-search', 'savedActivityFilters'],
    ['graph', '#graph-search', 'savedGraphFilters'],
  ] as const) {
    await page.goto(`${url}/#${route}`);
    const box = page.locator(search);
    const toggle = page.locator('#saved-filter-toggle');
    await box.fill('initial');
    await page.getByRole('button', { name: 'Save filter…' }).click();
    await page.getByRole('textbox', { name: 'Filter name' }).fill(`Initial on ${route}`);
    await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await expect(toggle).toHaveAccessibleName(`Saved filter: Initial on ${route}`);
    // Deleting the text by hand is an edit: the saved filter stays chosen and offers Update.
    await box.fill('');
    await expect(toggle).toHaveAccessibleName(`Saved filter: Initial on ${route}, modified`);
    await box.fill('initial');
    await expect(toggle).toHaveAccessibleName(`Saved filter: Initial on ${route}`);
    // Escape clears the box the way its clear button does: the saved filter is no longer in use.
    await box.press('Escape');
    await expect(box).toHaveValue('');
    await expect(toggle).toHaveAccessibleName('Saved filters');
    await expect(page.getByRole('button', { name: 'Save filter…' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Update/ })).toHaveCount(0);
    // The clear button fires the same plain input event.
    await toggle.click();
    await page.getByRole('option', { name: new RegExp(`Initial on ${route}`) }).click();
    await expect(box).toHaveValue('initial');
    await box.evaluate(element => {
      if (!(element instanceof HTMLInputElement)) return;
      element.value = '';
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await expect(toggle).toHaveAccessibleName('Saved filters');
    const saved = store.getSetting(setting) as { name: string; filters: { search: string } }[];
    assert.equal(saved.find(filter => filter.name === `Initial on ${route}`)?.filters.search, 'initial');
  }
  assert.deepEqual(writes, []);
});

test('a search shows the newest matches of any term, and an older match of another term follows with Load older matches', async t => {
  const { repo, local, checkoutGit } = checkoutFixture(cleanupStack(t));
  const commit = (message: string) =>
    git(local, '-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '--allow-empty', '-m', message);
  commit('Rare fix');
  for (let i = 0; i < 55; i++) commit(`Routine ${i}`);
  const store = createStore();
  defer(t, () => store.close());
  store.saveRepo(repo);
  const url = await listen(t, testApp({ store, checkoutGit }));
  const page = await openPage(t, { key: TEST_KEY });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${url}/#graph`);
  await page.locator('#graph-search').fill('routine, rare fix');
  const status = page.locator('.graph-match-status');
  // The newest 50 matches are all of the common term, so the older match of the rare term is not among them yet.
  await expect(status).toContainText('Newest 50 matches shown');
  await expect(page.locator('.graph-commit')).toHaveCount(50);
  await expect(page.locator('.graph-subject', { hasText: 'Rare fix' })).toHaveCount(0);
  await capture(page.locator('.graph-filter-bar'), 'graph-newest-matches.png');
  await page.getByRole('button', { name: 'Load older matches' }).click();
  await expect(page.locator('.graph-subject', { hasText: 'Rare fix' })).toHaveCount(1);
  await expect(page.locator('.graph-commit')).toHaveCount(56);
  await expect(status).toContainText('56 matches');
  await expect(status).not.toContainText('Newest');
  await expect(page.getByRole('button', { name: 'Load older matches' })).toHaveCount(0);
});

test('Git Graph badges the open PR of the checked-out branch on its pushed head', async t => {
  const { local, repo, checkoutGit } = checkoutFixture(cleanupStack(t));
  git(local, 'switch', '-c', 'open-topic');
  git(local, 'commit', '--allow-empty', '-m', 'Earlier open work');
  const earlier = git(local, 'rev-parse', 'HEAD');
  git(local, 'commit', '--allow-empty', '-m', 'Latest open work');
  const tip = git(local, 'rev-parse', 'HEAD');
  git(local, 'push', '--set-upstream', 'origin', 'open-topic');
  const store = createStore();
  defer(t, () => store.close());
  store.saveRepo(repo);
  const pr = (id: string, sourceCommit: string, time: string) => ({
    id,
    repoId: repo.id,
    kind: 'pr' as const,
    time,
    title: 'PR 12 · Open topic',
    data: { pullRequestId: 12, status: 'active', sourceRefName: 'refs/heads/open-topic', targetRefName: 'refs/heads/main', sourceCommit },
  });
  store.insertEvents([pr('open-earlier', earlier, '2026-11-20T09:00:00.000Z'), pr('open-tip', tip, '2026-11-21T09:00:00.000Z')]);
  const url = await listen(t, testApp({ store, checkoutGit }));
  const page = await openPage(t, { key: TEST_KEY });
  await page.goto(`${url}/#graph`);
  const badge = page.locator(`#commit-${tip}`).getByRole('link', { name: 'PR · Open PR' });
  await expect(badge).toHaveAttribute('href', '#event/open-tip');
  await expect(page.locator(`#commit-${earlier} .graph-link`)).toHaveCount(0);
  await capture(page.locator(`#commit-${tip}`), 'graph-open-pr.png');
  await badge.click();
  await expect(page).toHaveURL(/#event\/open-tip$/);
});
