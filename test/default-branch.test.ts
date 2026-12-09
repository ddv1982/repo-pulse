import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../server/store.ts';
import { createDefaultBranchCheck } from '../server/runtime.ts';
import { repo } from './fixtures/repository.ts';

test('a default branch changed in Azure is picked up on the next start, once per repository', async () => {
  const store = createStore();
  store.saveRepo({ ...repo, defaultBranch: 'refs/heads/main' });
  let lookups = 0;
  const check = createDefaultBranchCheck(store, {
    resolveRepository: async () => {
      lookups++;
      return { ...repo, projectId: 'p', defaultBranch: 'refs/heads/release', disabled: false as const };
    },
  });
  assert.equal(await check(), true);
  assert.equal(store.getRepo('one')?.defaultBranch, 'refs/heads/release');
  assert.equal(await check(), false, 'each repository is looked up once per start');
  assert.equal(lookups, 1);
  store.close();
});
