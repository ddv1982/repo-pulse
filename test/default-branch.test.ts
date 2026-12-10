import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../server/store.ts';
import { createAzureClients, createDefaultBranchCheck } from '../server/runtime.ts';
import { createAzureCli } from '../server/azure-cli.ts';
import { stub } from './fixtures/typed.ts';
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

test('route reads and unattended reads use their own lanes of the one Azure queue', async () => {
  const started: string[] = [];
  const cli = createAzureCli({
    limitPerMinute: 2,
    concurrency: 2,
    reserve: 1,
    setTimer: () => stub<NodeJS.Timeout>({}),
    clearTimer: () => {},
    reader: async request => {
      started.push(String(request.route.commitId));
      return {};
    },
  });
  const { foreground, background } = createAzureClients(cli);
  const commit = (id: string) => id.repeat(40);
  const quiet = (work: Promise<unknown>) => work.catch(() => undefined);
  // The background client stops at the limit less the reserve; the route client still starts.
  const first = quiet(background.commit(repo, commit('1')));
  const waiting = quiet(background.commit(repo, commit('2')));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [commit('1')]);
  const route = quiet(foreground.commit(repo, commit('3')));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [commit('1'), commit('3')]);
  await Promise.all([first, route]);
  cli.close();
  await waiting;
});
