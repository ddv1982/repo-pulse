import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/runtime.ts';
import { createStore } from '../server/store.ts';
import type { ActivityEvent } from '../src/activity.ts';
import type { Repository } from '../src/contract.ts';
import { demoProvider, demoSync } from '../server/demo.ts';

const samples = 20;
type Scenario = { repositories: number; events: number; mixedRuns?: boolean; lifecycle?: boolean };
const scenarios: Scenario[] = [
  { repositories: 2, events: 1100 },
  { repositories: 12, events: 25000 },
];
if (process.argv.includes('--large')) scenarios.push({ repositories: 12, events: 75000, mixedRuns: true });
// Measures the slow path alone: the store leaves the fast-path tables empty, as deleting the fast path would.
const slowPath = process.argv.includes('--slow-path');
const hex = (value: number) => value.toString(16).padStart(40, '0');
const minute = (index: number) => new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();

/**
 * A feature branch's life, ten events: created, pushed, its branch CI, a PR opened, the PR's validation run, the merge
 * to main, main's CI, the PR completed and the branch deleted. One main CI run in four fails and folds into its merge.
 */
function lifecycleEvents(scenario: Scenario): ActivityEvent[] {
  const events: ActivityEvent[] = [];
  for (let unit = 0; events.length < scenario.events; unit++) {
    const repoId = `repo-${unit % scenario.repositories}`;
    const at = unit * 10;
    const branch = `feature/${unit}`;
    const ref = `refs/heads/${branch}`;
    const head = hex(unit * 4 + 1);
    const preview = hex(unit * 4 + 2);
    const merge = hex(unit * 4 + 3);
    const seen = unit % 7 !== 0;
    const base = { repoId, seen, actor: `Person ${unit % 9}` };
    const pr = {
      pullRequestId: unit + 1,
      sourceRefName: ref,
      targetRefName: 'refs/heads/main',
      sourceCommit: head,
      previewCommit: preview,
    };
    const build = (index: number, data: Record<string, unknown>, title: string, on: string) => ({
      ...base,
      id: `build-${unit}-${index}`,
      kind: 'build' as const,
      branch: on,
      title,
      time: minute(at + index),
      data: { buildId: unit * 10 + index, status: 'completed', buildStartedAt: minute(at + index - 1), ...data },
    });
    events.push(
      {
        ...base,
        id: `created-${unit}`,
        kind: 'branch-created',
        branch,
        title: branch,
        time: minute(at),
        data: { name: ref, newObjectId: hex(0), evidence: 'push' },
      },
      {
        ...base,
        id: `push-${unit}`,
        kind: 'push',
        branch,
        title: `Push to ${branch}`,
        time: minute(at + 1),
        data: { pushId: unit * 3 + 1, refUpdates: [{ name: ref, oldObjectId: hex(0), newObjectId: head }] },
      },
      build(2, { sourceBranch: ref, sourceVersion: head, reason: 'individualCI', result: 'succeeded' }, 'Branch CI', branch),
      {
        ...base,
        id: `pr-${unit}-open`,
        kind: 'pr',
        branch,
        title: `PR ${unit + 1} · Change ${unit}`,
        time: minute(at + 3),
        data: { ...pr, status: 'active' },
      },
      build(
        4,
        {
          sourceBranch: `refs/pull/${unit + 1}/merge`,
          sourceVersion: preview,
          reason: 'pullRequest',
          result: unit % 5 ? 'succeeded' : 'failed',
        },
        'PR validation',
        branch,
      ),
      {
        ...base,
        id: `merge-${unit}`,
        kind: 'push',
        branch: 'main',
        title: 'Merge to main',
        time: minute(at + 5),
        data: { pushId: unit * 3 + 2, refUpdates: [{ name: 'refs/heads/main', oldObjectId: hex(0), newObjectId: merge }] },
      },
      build(
        6,
        { sourceBranch: 'refs/heads/main', sourceVersion: merge, reason: 'individualCI', result: unit % 4 ? 'succeeded' : 'failed' },
        'Main CI',
        'main',
      ),
      {
        ...base,
        id: `pr-${unit}-done`,
        kind: 'pr',
        branch,
        title: `PR ${unit + 1} · Change ${unit}`,
        time: minute(at + 7),
        data: { ...pr, status: 'completed', mergeStrategy: 'squash' },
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
      {
        ...base,
        id: `push-${unit}-b`,
        kind: 'push',
        branch: 'main',
        title: 'Push to main',
        time: minute(at + 9),
        data: { pushId: unit * 3 + 3, refUpdates: [{ name: 'refs/heads/main', oldObjectId: merge, newObjectId: hex(unit * 4 + 4) }] },
      },
    );
  }
  return events.slice(0, scenario.events);
}

/** A store with the scenario's events behind the app's HTTP server, and the measured reads. */
async function open(scenario: Scenario, slow: boolean) {
  const store = createStore(':memory:', { slowPath: slow });
  const ids = Array.from({ length: scenario.repositories }, (_, index) => `repo-${index}`);
  // The measured reads use only the id and name, and the lifecycle scenario's default branch.
  for (const id of ids) store.saveRepo({ id, name: id, ...(scenario.lifecycle ? { defaultBranch: 'refs/heads/main' } : {}) } as Repository);
  const events = scenario.lifecycle
    ? lifecycleEvents(scenario)
    : Array.from({ length: scenario.events }, (_, index): ActivityEvent => {
        const run = Math.floor(index / 2);
        const isBuild = scenario.mixedRuns && run % 5 === 0;
        return {
          id: `${isBuild ? 'build' : 'push'}-${index}`,
          repoId: `repo-${(isBuild ? run : index) % scenario.repositories}`,
          kind: isBuild ? 'build' : 'push',
          seen: index % 11 !== 0,
          branch: `feature/${index % 100}`,
          title: isBuild ? `Run ${run}` : `Push ${index}`,
          time: minute(index),
          data: isBuild
            ? { buildId: run + 1, status: index % 2 ? 'completed' : 'inProgress', result: index % 2 ? 'succeeded' : undefined }
            : {
                pushId: index + 1,
                // Highlights keeps default-branch pushes, so one in ten lands on main.
                refUpdates: [
                  {
                    name: index % 10 === 3 ? 'refs/heads/main' : `refs/heads/feature/${index % 100}`,
                    oldObjectId: '0'.repeat(40),
                    newObjectId: index.toString(16).padStart(40, '0'),
                  },
                ],
              },
        };
      });
  store.insertEvents(events);
  const toggled = events.find(event => event.kind === 'push')?.id ?? '';
  const accessKey = randomBytes(32).toString('base64url');
  // The measured routes never call Azure or refresh, so demo mode's provider and idle sync stand in.
  const app = createApp({ store, provider: demoProvider, sync: demoSync, accessKey });
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const read = async (path: string) => {
    const response = await fetch(base + path, { headers: { 'x-repo-pulse-key': accessKey } });
    if (!response.ok) throw new Error(`Unexpected HTTP status ${response.status}`);
    const body = await response.text();
    return { data: JSON.parse(body), bytes: Buffer.byteLength(body) };
  };
  const workloads = {
    metadata: () => read('/api/state'),
    firstPage: () => read('/api/activity?limit=50'),
    search: () => read('/api/activity?limit=50&search=feature%2F99'),
    // Seen state alone must not rebuild Highlights, so this read toggles one event before each page.
    afterSeen: () => {
      const seen = !store.getEvent(toggled)?.seen;
      store.acknowledge([toggled], seen);
      return read('/api/activity?limit=50');
    },
    loadedWindow: async () => {
      const first = await read('/api/activity?limit=200');
      if (!first.data.nextCursor) return first;
      const next = await read(`/api/activity?limit=50&cursor=${encodeURIComponent(first.data.nextCursor)}`);
      return { bytes: first.bytes + next.bytes };
    },
  };
  return {
    workloads,
    close: async () => {
      await new Promise(resolve => app.close(resolve));
      store.close();
    },
  };
}

/** The 95th percentile of `samples` timed calls after three warm-up calls. */
async function p95(work: () => Promise<{ bytes?: number }>) {
  for (let warmup = 0; warmup < 3; warmup++) await work();
  const times = [];
  let bytes;
  for (let sample = 0; sample < samples; sample++) {
    const started = performance.now();
    ({ bytes } = await work());
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  // samples is 20, so the 95th percentile is the 19th time.
  return { p95Ms: Number(times[Math.ceil(samples * 0.95) - 1]?.toFixed(1)), bytes };
}

const median = (values: number[]) => Number([...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]?.toFixed(1));

async function measure(scenario: Scenario) {
  const { workloads, close } = await open(scenario, slowPath);
  try {
    const result: Record<string, unknown> = { ...scenario, samples, ...(slowPath ? { slowPath } : {}) };
    for (const [name, work] of Object.entries(workloads)) result[name] = await p95(work);
    console.log(JSON.stringify(result));
  } finally {
    await close();
  }
}

/**
 * Both paths over the lifecycle scenario. Warm is the median over five runs of each run's p95; cold is the first
 * request on a fresh store, fixture construction excluded, as the median over five fresh stores.
 */
async function measureLifecycle() {
  const runs = 5;
  const measured = ['firstPage', 'afterSeen', 'loadedWindow'] as const;
  for (const scenario of [
    { repositories: 2, events: 3000, lifecycle: true },
    { repositories: 12, events: 25000, lifecycle: true },
  ]) {
    for (const slow of [false, true]) {
      const result: Record<string, unknown> = {
        events: scenario.events,
        repositories: scenario.repositories,
        path: slow ? 'slow' : 'fast',
      };
      const warm = await open(scenario, slow);
      try {
        for (const name of measured) {
          const p95s = [];
          for (let run = 0; run < runs; run++) p95s.push((await p95(warm.workloads[name])).p95Ms);
          result[`${name}WarmMs`] = median(p95s);
        }
      } finally {
        await warm.close();
      }
      for (const name of measured) {
        const firsts = [];
        for (let run = 0; run < runs; run++) {
          const cold = await open(scenario, slow);
          try {
            const started = performance.now();
            await cold.workloads[name]();
            firsts.push(performance.now() - started);
          } finally {
            await cold.close();
          }
        }
        result[`${name}ColdMs`] = median(firsts);
      }
      console.log(JSON.stringify(result));
    }
  }
}

if (process.argv.includes('--lifecycle')) await measureLifecycle();
else for (const scenario of scenarios) await measure(scenario);
