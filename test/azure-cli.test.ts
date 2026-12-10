import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { win32 } from 'node:path';
import { createAzureCli } from '../server/azure-cli.ts';
import { stub, type Thrown } from './fixtures/typed.ts';

const flush = () => new Promise(resolve => setImmediate(resolve));
const read = (repo: string) => [
  'repos',
  'show',
  '--repository',
  repo,
  '--organization',
  'https://dev.azure.com/example',
  '--project',
  'Project',
  '--detect',
  'false',
];

test('budget-delayed reads keep a standalone caller alive until completion', async () => {
  const moduleUrl = new URL('../server/azure-cli.ts', import.meta.url).href;
  const script = `import {createAzureCli} from ${JSON.stringify(moduleUrl)};
    let offset=0;
    const cli=createAzureCli({limitPerMinute:1,now:()=>Date.now()+offset,executor:async()=>({ok:true})});
    await cli.run(['version']); offset=59990;
    await cli.run(['extension','show','--name','azure-devops']); cli.close(); console.log('completed');`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000 });
  assert.match(stdout, /completed/);
});

test('CLI rejects writes and credential operations before execution', async () => {
  let calls = 0;
  const cli = createAzureCli({
    executor: async () => {
      calls++;
      return '{}';
    },
  });
  for (const args of [
    ['login'],
    ['account', 'get-access-token'],
    ['repos', 'delete', '--id', '1'],
    ['devops', 'invoke', '--area', 'git', '--resource', 'pushes', '--api-version', '7.1', '--http-method', 'POST'],
    ['devops', 'invoke', '--area', 'git', '--resource', 'commits', '--api-version', '7.1', '--http-method', 'GET', '--in-file', '/tmp/x'],
  ])
    await assert.rejects(cli.run(args), { code: 'READ_ONLY' });
  assert.equal(calls, 0);
  cli.close();
});

test('CLI shares duplicate reads and bounds concurrency and rolling starts', async () => {
  let time = 0,
    scheduled: (() => void) | undefined;
  const release: ((output: string) => void)[] = [];
  const settle = (output: string) => {
    const next = release.shift();
    assert.ok(next, 'a read is waiting');
    next(output);
  };
  const cli = createAzureCli({
    limitPerMinute: 2,
    concurrency: 1,
    now: () => time,
    setTimer: fn => {
      scheduled = fn;
      return stub<NodeJS.Timeout>({});
    },
    clearTimer: () => {},
    executor: () => new Promise(resolve => release.push(resolve)),
  });
  const a = cli.run(read('a')),
    duplicate = cli.run(read('a')),
    b = cli.run(read('b')),
    c = cli.run(read('c'));
  assert.equal(a, duplicate);
  await flush();
  assert.equal(release.length, 1);
  settle('{"id":"a"}');
  await a;
  await flush();
  assert.equal(release.length, 1);
  settle('{"id":"b"}');
  await b;
  await flush();
  assert.equal(cli.diagnostics().startsLastMinute, 2);
  assert.equal(cli.diagnostics().pending, 1);
  assert.equal(release.length, 0);
  time = 60_000;
  assert.ok(scheduled);
  scheduled();
  await flush();
  assert.equal(release.length, 1);
  settle('{"id":"c"}');
  await c;
  cli.close();
});

test('CLI redacts upstream stderr, rejects invalid JSON and closes queued work', async () => {
  const secret = 'PAT-secret-value';
  const cli = createAzureCli({
    executor: async () => {
      throw Object.assign(new Error(secret), { stderr: `403 token ${secret}` });
    },
  });
  await assert.rejects(cli.run(read('a')), (error: Thrown) => error.code === 'FORBIDDEN' && !error.message.includes(secret));
  assert.equal(JSON.stringify(cli.diagnostics()).includes(secret), false);
  cli.close();
  const malformed = createAzureCli({ executor: async () => 'password=secret' });
  await assert.rejects(malformed.run(read('a')), { code: 'INVALID_RESPONSE' });
  malformed.close();
  const blocked = createAzureCli({
    concurrency: 1,
    executor: async (_args, { signal }) =>
      new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))),
      ),
  });
  const active = blocked.run(read('a'));
  const queued = blocked.run(read('b'));
  await flush();
  blocked.close();
  await assert.rejects(queued, { code: 'CLOSED' });
  await assert.rejects(active);
});

test('CLI errors are classified from Azure output, not from the command arguments', async () => {
  const failing = (stderr: string) =>
    createAzureCli({
      executor: async args => {
        // execFile puts the whole command line in error.message.
        throw Object.assign(new Error(`Command failed: az ${args.join(' ')}\n${stderr}`), { code: 1, stderr });
      },
    });
  const args = [
    'repos',
    'show',
    '--repository',
    'repo-403-connection-500',
    '--organization',
    'https://dev.azure.com/example',
    '--project',
    'Project',
    '--detect',
    'false',
  ];
  const plain = failing('ERROR: something unexpected');
  await assert.rejects(plain.run(args), { code: 'CLI_ERROR' });
  plain.close();
  const forbidden = failing('ERROR: TF401027: You need the Git Read permission');
  await assert.rejects(forbidden.run(args), { code: 'FORBIDDEN' });
  forbidden.close();
  // Azure error numbers such as TF401180 contain 401 or 404 without being HTTP statuses.
  for (const [stderr, code] of [
    ['ERROR: TF401180: The requested pull request was not found.', 'NOT_FOUND'],
    ['ERROR: Operation returned a 401 (Unauthorized) status code.', 'AUTH_REQUIRED'],
  ] satisfies [string, string][]) {
    const cli = failing(stderr);
    await assert.rejects(cli.run(args), { code }, stderr);
    cli.close();
  }
});

test('closing the CLI reports running reads as closed, not timed out', async () => {
  const cli = createAzureCli({
    executor: async (_args, { signal }) =>
      new Promise((_, reject) =>
        signal.addEventListener('abort', () =>
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })),
        ),
      ),
  });
  const running = cli.run(read('a'));
  await flush();
  cli.close();
  await assert.rejects(running, { code: 'CLOSED' });
  assert.notEqual(cli.diagnostics().lastError?.code, 'TIMEOUT');
});

test('Windows runs the interpreter each official az launcher calls, never through a shell', async () => {
  const { resolveAzCommand } = await import('../server/azure-cli.ts');
  const on =
    (...files: string[]) =>
    async (path: string) =>
      files.includes(path);
  const msi = 'C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2';
  assert.deepEqual(
    await resolveAzCommand({
      platform: 'win32',
      env: { Path: `C:\\Windows\\system32;"${msi}\\wbin"` },
      exists: on(`${msi}\\wbin\\az.cmd`, `${msi}\\python.exe`),
    }),
    { file: `${msi}\\python.exe`, prefix: ['-IBm', 'azure.cli'], env: { AZ_INSTALLER: 'MSI' } },
  );
  assert.deepEqual(
    (await resolveAzCommand({ platform: 'win32', env: { PATH: 'D:\\az\\bin' }, exists: on('D:\\az\\bin\\az.cmd', 'D:\\az\\python.exe') }))
      .env,
    { AZ_INSTALLER: 'ZIP' },
  );
  assert.deepEqual(
    await resolveAzCommand({
      platform: 'win32',
      env: { PATH: 'C:\\venv\\Scripts' },
      exists: on('C:\\venv\\Scripts\\az.bat', 'C:\\venv\\Scripts\\python.exe'),
    }),
    {
      file: 'C:\\venv\\Scripts\\python.exe',
      prefix: ['-m', 'azure.cli'],
      env: { AZ_INSTALLER: 'PIP', PYTHONPATH: 'C:\\venv\\Scripts\\src' },
      cwd: 'C:\\venv\\Scripts',
    },
  );
  const relative = await resolveAzCommand({
    platform: 'win32',
    env: { PATH: '.venv\\Scripts' },
    exists: on('.venv\\Scripts\\az.bat', '.venv\\Scripts\\python.exe'),
  });
  assert(win32.isAbsolute(relative.cwd ?? ''));
  assert.equal(relative.file, win32.join(relative.cwd ?? '', 'python.exe'));
  // The pip launcher runs from its Scripts folder, so a relative config folder is resolved where the app started, as
  // the other launchers and the account-switch watcher read it.
  const configured = await resolveAzCommand({
    platform: 'win32',
    env: { PATH: 'C:\\venv\\Scripts', AZURE_CONFIG_DIR: 'profiles' },
    exists: on('C:\\venv\\Scripts\\az.bat', 'C:\\venv\\Scripts\\python.exe'),
  });
  assert.equal(configured.env.AZURE_CONFIG_DIR, win32.resolve('profiles'));
  assert.deepEqual(await resolveAzCommand({ platform: 'win32', env: { PATH: 'C:\\tools' }, exists: on('C:\\tools\\az.exe') }), {
    file: 'C:\\tools\\az.exe',
    prefix: [],
    env: {},
  });
  await assert.rejects(resolveAzCommand({ platform: 'win32', env: { PATH: 'C:\\broken\\wbin' }, exists: on('C:\\broken\\wbin\\az.cmd') }), {
    code: 'ENOENT',
  });
  assert.deepEqual(await resolveAzCommand({ platform: 'linux', env: {}, exists: on() }), { file: 'az', prefix: [], env: {} });
});

/** A queue with the production limits, a manual clock and timer, and reads that finish when released or at once. */
function lanes({ limitPerMinute = 60, concurrency = 4, reserve = 12, hold = false } = {}) {
  let time = 0;
  let scheduled: (() => void) | undefined;
  const started: string[] = [];
  const release: (() => void)[] = [];
  const cli = createAzureCli({
    limitPerMinute,
    concurrency,
    reserve,
    now: () => time,
    setTimer: fn => {
      scheduled = fn;
      return stub<NodeJS.Timeout>({});
    },
    clearTimer: () => {},
    executor: command => {
      started.push(String(command[3]));
      return hold ? new Promise(resolve => release.push(() => resolve('{}'))) : Promise.resolve('{}');
    },
  });
  return {
    cli,
    started,
    release,
    at: async (ms: number) => {
      time = ms;
      scheduled?.();
      await flush();
    },
  };
}

test('background reads leave the reserve of the rolling minute to foreground reads', async () => {
  const { cli, started } = lanes();
  const background = Array.from({ length: 100 }, (_, i) => cli.background.run(read(`b${i}`)));
  await flush();
  assert.equal(started.length, 48, 'background stops at the limit less the reserve');
  const foreground = Array.from({ length: 12 }, (_, i) => cli.run(read(`f${i}`)));
  await flush();
  assert.deepEqual(
    started.slice(48),
    Array.from({ length: 12 }, (_, i) => `f${i}`),
    'every reserved start goes to foreground',
  );
  await Promise.all(foreground);
  cli.close();
  await Promise.allSettled(background);
});

test('foreground reads beyond the reserve go before waiting background reads when the minute rolls', async () => {
  const { cli, started, at } = lanes();
  const background = Array.from({ length: 100 }, (_, i) => cli.background.run(read(`b${i}`)));
  await flush();
  const foreground = Array.from({ length: 15 }, (_, i) => cli.run(read(`f${i}`)));
  await flush();
  assert.equal(started.filter(name => name.startsWith('f')).length, 12);
  await at(60_000);
  assert.deepEqual(started.slice(60, 63), ['f12', 'f13', 'f14']);
  await Promise.all(foreground);
  cli.close();
  await Promise.allSettled(background);
});

test('background reads keep one slot free and recover on their own after the rolling minute', async () => {
  const held = lanes({ hold: true });
  const slow = Array.from({ length: 5 }, (_, i) => held.cli.background.run(read(`b${i}`)));
  await flush();
  assert.equal(held.started.length, 3, 'one of the four slots stays free');
  const user = held.cli.run(read('user'));
  await flush();
  assert.equal(held.started.at(-1), 'user');
  while (held.release.length) {
    for (const done of held.release.splice(0)) done();
    await flush();
  }
  await Promise.all([user, ...slow]);
  held.cli.close();

  const quick = lanes({ limitPerMinute: 4, concurrency: 2, reserve: 1 });
  const all = Array.from({ length: 5 }, (_, i) => quick.cli.background.run(read(`b${i}`)));
  await flush();
  assert.equal(quick.started.length, 3);
  await quick.at(60_000);
  assert.equal(quick.started.length, 5, 'the waiting background reads start once the minute rolls');
  await Promise.all(all);
  quick.cli.close();
});

test('a foreground request for a waiting background read starts it at once for both callers', async () => {
  const { cli, started } = lanes({ limitPerMinute: 2, concurrency: 2, reserve: 1 });
  const first = cli.background.run(read('x'));
  const waiting = cli.background.run(read('y'));
  await flush();
  assert.deepEqual(started, ['x']);
  const user = cli.run(read('y'));
  assert.equal(user, waiting);
  await flush();
  assert.deepEqual(started, ['x', 'y']);
  await Promise.all([first, waiting, user]);
  cli.close();
});

test('Retry-After holds both lanes, close rejects waiting background reads, and one slot still runs background work', async () => {
  let time = 0;
  let throttle = true;
  const started: string[] = [];
  const cli = createAzureCli({
    limitPerMinute: 60,
    concurrency: 1,
    reserve: 12,
    now: () => time,
    setTimer: () => stub<NodeJS.Timeout>({}),
    clearTimer: () => {},
    executor: async (command, options) => {
      started.push(String(command[3]));
      if (throttle) {
        throttle = false;
        options.retryAfter?.(30_000);
      }
      return '{}';
    },
  });
  await cli.background.run(read('a'));
  assert.deepEqual(started, ['a'], 'concurrency 1 runs background work');
  const user = cli.run(read('user'));
  const later = cli.background.run(read('b'));
  await flush();
  assert.deepEqual(started, ['a'], 'neither lane starts during Retry-After');
  assert.equal(cli.diagnostics().throttledCount, 1);
  cli.close();
  await assert.rejects(user, { code: 'CLOSED' });
  await assert.rejects(later, { code: 'CLOSED' });
});

test('diagnostics report each lane, and a promoted read counts once as foreground with its wait from promotion', async () => {
  const { cli, release, at } = lanes({ hold: true });
  const background = Array.from({ length: 5 }, (_, i) => cli.background.run(read(`b${i}`)));
  await flush();
  await at(1000);
  const user = cli.run(read('user'));
  await flush();
  const saturated = cli.diagnostics();
  assert.deepEqual(saturated.lanes.foreground, { startsLastMinute: 1, pending: 0, running: 1, longestWaitMs: 0, oldestPendingAgeMs: null });
  assert.deepEqual(saturated.lanes.background, { startsLastMinute: 3, pending: 2, running: 3, longestWaitMs: 0, oldestPendingAgeMs: 1000 });
  assert.equal(saturated.reserve, 12);
  assert.equal(saturated.throttledCount, 0);
  // b0 ends at 3 s, so b3 starts after waiting 3 s in the background lane.
  await at(3000);
  release.shift()?.();
  await flush();
  // A person asks for b4 at 4 s; it starts at 4.5 s when the foreground read ends.
  await at(4000);
  const promoted = cli.run(read('b4'));
  await flush();
  await at(4500);
  release.splice(release.length - 2, 1)[0]?.();
  await flush();
  const after = cli.diagnostics();
  assert.deepEqual(after.lanes.foreground, { startsLastMinute: 2, pending: 0, running: 1, longestWaitMs: 500, oldestPendingAgeMs: null });
  assert.deepEqual(after.lanes.background, { startsLastMinute: 4, pending: 0, running: 3, longestWaitMs: 3000, oldestPendingAgeMs: null });
  assert.equal(after.totalStarts, 6);
  while (release.length) {
    for (const done of release.splice(0)) done();
    await flush();
  }
  await Promise.all([user, promoted, ...background]);
  cli.close();
});
