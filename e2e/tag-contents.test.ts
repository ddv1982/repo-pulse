import assert from 'node:assert/strict';
import test from 'node:test';
import { expect } from '@playwright/test';
import { createAzureClient } from '../server/azure-client.ts';
import { notFound } from '../server/errors.ts';
import { createStore } from '../server/store.ts';
import { readUrl } from '../server/azure-reads.ts';
import { testApp } from '../test/fixtures/app.ts';
import { TEST_KEY } from '../test/fixtures/access.ts';
import { capture, defer, gate, listen, openPage } from './fixtures/app.ts';

const release = 'refs/tags/v1.2.3';
const previous = 'refs/tags/v1.2.2';
const divergent = 'refs/tags/maintenance';
const target = 'a'.repeat(40);
const originalTag = 'b'.repeat(40);
const base = 'c'.repeat(40);
const branch = 'd'.repeat(40);
const moved = 'e'.repeat(40);

test('tag detail compares pinned Azure commits and pages changed files independently', async t => {
  const store = createStore(':memory:');
  defer(t, () => store.close());
  const webUrl = 'https://dev.azure.com/example/Demo/_git/release';
  store.saveRepo({
    id: 'release',
    azureId: 'repository',
    name: 'Release',
    organization: 'https://dev.azure.com/example',
    project: 'Demo',
    defaultBranch: 'refs/heads/main',
    webUrl,
  });
  const ref = (id: string, objectId: string) => ({ type: 'ref' as const, id, data: { objectId, active: true } });
  store.commitPage({
    repoId: 'release',
    events: [
      {
        id: 'release-event',
        kind: 'tag',
        repoId: 'release',
        title: 'Tag moved',
        branch: 'v1.2.3',
        time: '2026-01-01T10:00:00Z',
        data: { name: release, change: 'moved', newObjectId: originalTag },
      },
    ],
    entities: [ref(release, moved), ref(previous, base), ref(divergent, branch)],
  });
  const requests: string[] = [];
  const snapshot = gate(t, 'The tag snapshot');
  let failedFilePage = false;
  let defaultBranch = 'refs/heads/main';
  const provider = createAzureClient({
    cli: {
      run: async args => {
        if (args[0] === 'repos' && args[1] === 'show') {
          assert.equal(args[args.indexOf('--repository') + 1], 'repository');
          return { id: 'repository', name: 'release', project: { id: 'project', name: 'Demo' }, defaultBranch };
        }
        return args[0] === 'version' ? { 'azure-cli': '2.0' } : {};
      },
      async read(read) {
        const url = readUrl(read);
        const path = url.pathname;
        const query = url.searchParams;
        if (read.resource !== 'connectiondata') requests.push(path + url.search);
        if (read.resource === 'connectiondata') return {};
        if (read.resource === 'repository') {
          assert.equal(read.route.repositoryId, 'repository');
          return { id: 'repository', name: 'release', project: { id: 'project', name: 'Demo' }, defaultBranch };
        }
        if (read.resource === 'annotatedtags') {
          assert.ok(path.endsWith(`/annotatedtags/${originalTag}`));
          await snapshot.opened;
          return { objectId: originalTag, taggedObject: { objectId: target, objectType: 'commit' } };
        }
        if (read.resource === 'refs') {
          const value = [
            { name: 'refs/heads/main', objectId: branch },
            { name: 'refs/heads/trunk', objectId: target },
          ];
          const filter = query.get('filter') ?? '';
          return { value: value.filter(item => item.name.slice('refs/'.length).startsWith(filter)) };
        }
        if (read.resource === 'commits' && read.route.commitId) {
          if (read.route.commitId === originalTag) throw notFound('Commit not found.');
          assert.notEqual(read.route.commitId, moved);
          return { commitId: read.route.commitId };
        }
        if (read.resource === 'commits') {
          assert.equal(query.get('searchCriteria.compareVersion.version'), target);
          assert.ok([base, branch].includes(query.get('searchCriteria.itemVersion.version') ?? ''));
          return { value: [{ commitId: target, comment: 'Fix release mapping' }] };
        }
        if (read.resource !== 'diffs') return assert.fail(`Unexpected Azure read ${path}`);
        assert.ok(path.endsWith('/diffs/commits'));
        assert.equal(query.get('targetVersion'), target);
        assert.equal(query.get('diffCommonCommit'), 'false');
        const baseCommit = query.get('baseVersion');
        const relation = { baseCommit, targetCommit: target, commonCommit: base, aheadCount: 1, behindCount: baseCommit === base ? 0 : 20 };
        if (query.get('$top') === '1') return { ...relation, changes: [{ item: { path: '/models', isFolder: true } }] };
        if (query.get('$skip') === '0')
          return {
            ...relation,
            changes: [{ item: { path: '/models', isFolder: true } }, { item: { path: '/models/mapping.sql' }, changeType: 'edit' }],
            ...(baseCommit === branch ? { allChangesIncluded: true } : {}),
          };
        assert.equal(baseCommit, base, 'the second page keeps the selected base even after the tag moves');
        assert.equal(query.get('$skip'), '2', 'Azure counts the directory entry in the offset');
        if (!failedFilePage) {
          failedFilePage = true;
          throw notFound('File page temporarily unavailable.');
        }
        return { ...relation, allChangesIncluded: true, changes: [{ item: { path: '/models/old.sql' }, changeType: 'delete' }] };
      },
    },
  });
  const url = await listen(t, testApp({ store, provider }));
  const page = await openPage(t, { key: TEST_KEY });
  await page.goto(`${url}/#event/release-event`);
  const details = page.locator('.tag-contents');
  const load = details.getByRole('button', { name: 'Load tag contents', exact: true });
  await expect(load).toBeVisible();
  assert.deepEqual(requests, [], 'opening the ordinary detail does not read remote Git data');
  await load.click();
  await expect(details.getByText('Resolving the recorded tag revision…')).toBeVisible();
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  const branchResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/activity/release-event/tag/branch');
  snapshot.release();
  assert.ok((await branchResponse).ok(), 'the comparison completes after leaving the tag detail');
  await page.goBack();
  const picker = details.getByRole('combobox', { name: 'Compare with' });
  await expect(picker).toHaveValue(previous);
  await expect(details.getByText('Fix release mapping')).toBeVisible();
  await expect(details).toContainText('1 ahead · 20 behind');
  await expect(details.getByRole('link', { name: 'Open snapshot in Azure DevOps' })).toHaveAttribute(
    'href',
    `${webUrl}?version=GC${target}&path=%2F`,
  );
  store.commitPage({ repoId: 'release', entities: [ref(previous, moved)] });
  await details.getByRole('button', { name: 'Load more changed files' }).click();
  await expect(details.getByText('File page temporarily unavailable.')).toBeVisible();
  await expect(details.getByText('Fix release mapping')).toBeVisible();
  await details.getByRole('button', { name: 'Retry changed files' }).click();
  await expect(details.getByRole('link', { name: '/models/old.sql' })).toHaveAttribute(
    'href',
    `${webUrl}?version=GC${base}&path=%2Fmodels%2Fold.sql`,
  );
  await capture(details, 'tag-contents.png');
  await picker.selectOption(divergent);
  await expect(details.getByText('The base tag is outside this tag’s history.', { exact: false })).toBeVisible();
  await expect(details.getByRole('link', { name: '/models/old.sql' })).toHaveCount(0);
  defaultBranch = 'refs/heads/trunk';
  await details.getByRole('button', { name: 'Refresh branch comparison' }).click();
  await expect(details).toContainText('trunk contains this tag’s commit. 0 ahead · 0 behind');
});
