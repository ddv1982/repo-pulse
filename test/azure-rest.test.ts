import test from 'node:test';
import assert from 'node:assert/strict';
import { createAzureCli } from '../server/azure-cli.ts';
import { createRestReader, AZURE_DEVOPS_RESOURCE, azureProfileStamp } from '../server/azure-rest.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { azureRead, type AzureArea, type AzureResource } from '../server/azure-reads.ts';
import { portOf } from './fixtures/access.ts';
import { fakeTimer, present, stub, type Thrown } from './fixtures/typed.ts';

const ORG = 'https://dev.azure.com/example';
const TOKEN = 'secret-token-value';
/** `key=value` pairs as an object, split at the first `=`. */
const pairs = (entries: string[]) =>
  Object.fromEntries(entries.map(entry => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
/** A typed read of `resource` with its route and query given as `key=value` pairs. */
const invoke = <A extends AzureArea>(area: A, resource: AzureResource<A>, route: string[], query: string[] = [], apiVersion = '7.1') =>
  azureRead(area, resource, { organization: ORG, route: pairs(route), query: pairs(query), apiVersion });

/** The request options the executor sends: its headers are a plain object. */
type SentInit = RequestInit & { headers: Record<string, string> };

/** What the fake fetch answers: a JSON body with a status and headers, a Response of its own, or a thrown error. */
type FakeResponse = {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  raw?: Response | Promise<Response>;
  error?: unknown;
};

function harness({
  responses = [],
  expiresIn = 3600,
  start = Date.parse('2026-11-18T10:00:00Z'),
  tokenOutput,
  tokenDelay = false,
  setTimer,
  profileStamp,
}: {
  responses?: FakeResponse[] | ((init: SentInit) => FakeResponse);
  expiresIn?: number;
  start?: number;
  tokenOutput?: (call: number) => unknown;
  tokenDelay?: boolean;
  setTimer?: (callback: () => void, ms: number) => NodeJS.Timeout;
  profileStamp?: () => string | undefined;
} = {}) {
  let time = start;
  const requests: { url: string; init: SentInit }[] = [],
    cliCalls: string[][] = [];
  const cliExecutor = async (args: string[]) => {
    cliCalls.push(args);
    if (args[0] === 'account' && args[1] === 'get-access-token') {
      if (tokenDelay) await new Promise(setImmediate);
      const custom = tokenOutput?.(cliCalls.length);
      if (custom !== undefined) return custom;
      return JSON.stringify({
        accessToken: `${TOKEN}-${cliCalls.length}`,
        expires_on: Math.floor(time / 1000) + expiresIn,
        tokenType: 'Bearer',
      });
    }
    return JSON.stringify({ via: 'cli', args });
  };
  const fetch = async (url: string | URL | Request, options?: RequestInit) => {
    // The executor always passes its options, with the headers as a plain object.
    const init = options as SentInit;
    requests.push({ url: url instanceof Request ? url.url : String(url), init });
    const next = (typeof responses === 'function' ? responses(init) : responses.shift()) || { status: 200, body: { count: 0, value: [] } };
    if (next.error) throw next.error;
    if (next.raw) return next.raw;
    // Leaving a field out is how ResponseInit reads undefined.
    const responseInit = {
      ...(next.status === undefined ? {} : { status: next.status }),
      ...(next.headers ? { headers: next.headers } : {}),
    };
    return new Response(JSON.stringify(next.body ?? {}), responseInit);
  };
  const reader = createRestReader({ cliExecutor, fetch, now: () => time, ...(profileStamp && { profileStamp }) });
  const cli = createAzureCli({
    executor: cliExecutor,
    reader,
    limitPerMinute: 1000,
    now: () => time,
    ...(setTimer && { setTimer, clearTimer: () => {} }),
  });
  return {
    cli,
    requests,
    cliCalls,
    advance(this: void, ms: number) {
      time += ms;
    },
  };
}

test('invoke reads go to the matching REST URL with a bearer token and keep the continuation token', async () => {
  const { cli, requests, cliCalls } = harness({
    responses: [
      { status: 200, body: { count: 1, value: [{ name: 'refs/heads/main' }] }, headers: { 'x-ms-continuationtoken': 'next-page' } },
    ],
  });
  const result = await cli.read(invoke('git', 'refs', ['project=Proj Id', 'repositoryId=repo-1'], ['filter=heads/', '$top=100']));
  assert.deepEqual(result, { count: 1, value: [{ name: 'refs/heads/main' }], continuationToken: 'next-page' });
  const url = new URL(present(requests[0]).url);
  assert.equal(url.origin + url.pathname, `${ORG}/Proj%20Id/_apis/git/repositories/repo-1/refs`);
  assert.equal(url.searchParams.get('filter'), 'heads/');
  assert.equal(url.searchParams.get('$top'), '100');
  assert.equal(url.searchParams.get('api-version'), '7.1');
  assert.equal(present(requests[0]).init.method, 'GET');
  assert.equal(present(requests[0]).init.headers.authorization, `Bearer ${TOKEN}-1`);
  assert.equal(
    present(requests[0]).init.headers['x-tfs-fedauthredirect'],
    'Suppress',
    'a rejected token is answered with 401, not a sign-in redirect',
  );
  assert.deepEqual(cliCalls, [['account', 'get-access-token', '--resource', AZURE_DEVOPS_RESOURCE]]);
  cli.close();
});

test('commit, build and connection reads use their own routes', async () => {
  const { cli, requests } = harness();
  await cli.read(invoke('git', 'commits', ['project=P', 'repositoryId=r', `commitId=${'a'.repeat(40)}`], ['changeCount=0']));
  await cli.read(invoke('build', 'builds', ['project=P'], ['buildIds=1,2']));
  await cli.read(invoke('location', 'connectiondata', []));
  assert.deepEqual(
    requests.map(request => new URL(request.url).pathname),
    [`/example/P/_apis/git/repositories/r/commits/${'a'.repeat(40)}`, '/example/P/_apis/build/builds', '/example/_apis/connectionData'],
  );
  cli.close();
});

test('the token is reused until shortly before it expires and replaced after a 401', async () => {
  const { cli, requests, cliCalls, advance } = harness({
    responses: [{ status: 200 }, { status: 200 }, { status: 200 }, { status: 401 }, { status: 200 }],
  });
  const read = () => cli.read(invoke('git', 'pushes', ['project=P', 'repositoryId=r'], [`$skip=${requests.length}`]));
  await read();
  await read();
  assert.equal(cliCalls.length, 1, 'one token for both reads');
  advance(56 * 60000);
  await read();
  assert.equal(cliCalls.length, 2, 'a token within five minutes of expiry is renewed');
  await read();
  assert.equal(cliCalls.length, 3, 'a rejected token is renewed once and the read retried');
  assert.equal(present(requests.at(-1)).init.headers.authorization, `Bearer ${TOKEN}-3`);
  cli.close();
});

test('other CLI commands still run through az, and writes and token requests are still refused', async () => {
  const { cli, requests, cliCalls } = harness();
  assert.deepEqual(await cli.run(['account', 'show']), { via: 'cli', args: ['account', 'show'] });
  for (const args of [
    ['account', 'get-access-token'],
    ['devops', 'invoke', '--area', 'git', '--resource', 'pushes', '--api-version', '7.1', '--http-method', 'DELETE'],
  ]) {
    await assert.rejects(cli.run(args), { code: 'READ_ONLY' });
  }
  assert.equal(requests.length, 0);
  assert.deepEqual(cliCalls, [['account', 'show']]);
  cli.close();
});

test('HTTP and network failures are classified without exposing the token', async () => {
  const cases: [FakeResponse, string][] = [
    [{ status: 429 }, 'THROTTLED'],
    [{ status: 403 }, 'FORBIDDEN'],
    [{ status: 404 }, 'NOT_FOUND'],
    [{ status: 503 }, 'UNAVAILABLE'],
    [{ error: new TypeError('fetch failed') }, 'UNAVAILABLE'],
    [{ error: Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }, 'TIMEOUT'],
  ];
  for (const [response, code] of cases) {
    const { cli } = harness({ responses: [response] });
    const error = await cli.read(invoke('git', 'pushes', ['project=P', 'repositoryId=r'])).then(
      () => null,
      failure => failure,
    );
    assert.equal(error?.code, code, JSON.stringify(response));
    assert.doesNotMatch(JSON.stringify({ message: error.message, ...error }), new RegExp(TOKEN));
    assert.doesNotMatch(JSON.stringify(cli.diagnostics()), new RegExp(TOKEN));
    cli.close();
  }
});

test('a missing Azure CLI is reported as missing when the token is requested', async () => {
  const reader = createRestReader({
    cliExecutor: async () => {
      throw Object.assign(new Error('spawn az ENOENT'), { code: 'ENOENT' });
    },
    fetch: async () => assert.fail('no request without a token'),
  });
  const cli = createAzureCli({ reader });
  await assert.rejects(cli.read(invoke('git', 'pushes', ['project=P', 'repositoryId=r'])), { code: 'CLI_MISSING' });
  cli.close();
});

test('az invoke writes, unlisted reads and dot or missing route segments are refused before any request', async () => {
  const { cli, requests } = harness();
  const write = ['devops', 'invoke', '--area', 'git', '--resource', 'refs', '--api-version', '7.1', '--http-method', 'POST'];
  await assert.rejects(cli.run(write), { code: 'READ_ONLY' });
  const unlisted = { ...invoke('git', 'refs', ['project=P', 'repositoryId=r']), resource: 'items' } as unknown as ReturnType<typeof invoke>;
  await assert.rejects(cli.read(unlisted), { code: 'READ_ONLY' });
  for (const route of [['project=..', 'repositoryId=r'], ['project=P', 'repositoryId=.'], ['project=P']]) {
    await assert.rejects(cli.read(invoke('git', 'refs', route)), { code: 'CLI_SETUP' }, JSON.stringify(route));
  }
  assert.equal(requests.length, 0);
  cli.close();
});

test('an unusable token response is not cached and does not leak into the error', async () => {
  const { cli, cliCalls } = harness({ tokenOutput: call => (call === 1 ? `{"accessToken":"${TOKEN}-broken"` : undefined) });
  const error = await cli.read(invoke('git', 'pushes', ['project=P', 'repositoryId=r'])).then(
    () => null,
    failure => failure,
  );
  assert.equal(error?.code, 'AUTH_REQUIRED');
  assert.doesNotMatch(JSON.stringify({ message: error.message, ...error }), new RegExp(TOKEN));
  await cli.read(invoke('git', 'pushes', ['project=P', 'repositoryId=r'], ['$skip=1']));
  assert.equal(cliCalls.length, 2, 'the next read asks for a new token');
  cli.close();
});

test('concurrent 401s for one token share a single renewal', async () => {
  const { cli, cliCalls } = harness({
    tokenDelay: true,
    responses: init => (present(init.headers.authorization).endsWith('-1') ? { status: 401 } : { status: 200 }),
  });
  await Promise.all([0, 1].map(skip => cli.read(invoke('git', 'pushes', ['project=P', 'repositoryId=r'], [`$skip=${skip}`]))));
  assert.equal(cliCalls.length, 2, 'one initial token and one shared renewal');
  cli.close();
});

test('response body failures keep their timeout and invalid-response classification', async () => {
  const body = (json: () => Promise<unknown>) => ({ raw: stub<Response>({ ok: true, status: 200, headers: new Headers(), json }) });
  const timeout = Object.assign(new Error('body stalled'), { name: 'TimeoutError' });
  for (const [response, code] of [
    [
      body(async () => {
        throw timeout;
      }),
      'TIMEOUT',
    ],
    [
      body(async () => {
        throw new SyntaxError('bad json');
      }),
      'INVALID_RESPONSE',
    ],
  ] satisfies [FakeResponse, string][]) {
    const { cli } = harness({ responses: [response] });
    await assert.rejects(cli.read(invoke('git', 'pushes', ['project=P', 'repositoryId=r'])), { code });
    cli.close();
  }
});

test('a token with an unusable expiry is reported as a sign-in problem', async () => {
  const { cli } = harness({ tokenOutput: () => JSON.stringify({ accessToken: TOKEN, expiresOn: { toString: null } }) });
  await assert.rejects(cli.read(invoke('git', 'pushes', ['project=P', 'repositoryId=r'])), { code: 'AUTH_REQUIRED' });
  cli.close();
});

test('a replacement token rejected on the retry is not sent again', async () => {
  const { cli, requests } = harness({
    responses: init => (present(init.headers.authorization).endsWith('-3') ? { status: 200 } : { status: 401 }),
  });
  await assert.rejects(cli.read(invoke('git', 'pushes', ['project=P', 'repositoryId=r'])), { code: 'AUTH_REQUIRED' });
  const before = requests.length;
  await cli.read(invoke('git', 'pushes', ['project=P', 'repositoryId=r'], ['$skip=1']));
  assert.deepEqual(
    requests.slice(before).map(request => request.init.headers.authorization),
    [`Bearer ${TOKEN}-3`],
  );
  cli.close();
});

test('discarded error responses have their bodies cancelled', async () => {
  const cancelled: number[] = [];
  const failing = (status: number) => ({
    raw: new Response(
      new ReadableStream({
        cancel() {
          cancelled.push(status);
        },
      }),
      { status },
    ),
  });
  const { cli } = harness({ responses: [failing(401), failing(503)] });
  await assert.rejects(cli.read(invoke('git', 'pushes', ['project=P', 'repositoryId=r'])), { code: 'UNAVAILABLE' });
  assert.deepEqual(cancelled, [401, 503]);
  cli.close();
});

for (const scheme of ['http://', ''])
  test(`live network settings send REST reads through the configured proxy${scheme ? '' : ' without a scheme'} and trust the system certificates`, async () => {
    const { createServer } = await import('node:http');
    const { execFile } = await import('node:child_process');
    let hits = 0;
    const proxy = createServer().on('connect', (request, socket) => {
      hits++;
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    await new Promise<void>(done => proxy.listen(0, '127.0.0.1', done));
    const moduleUrl = new URL('../server/azure-rest.ts', import.meta.url).href;
    const script = `import tls from 'node:tls'; import { useSystemNetworkSettings } from ${JSON.stringify(moduleUrl)};
    const before = tls.getCACertificates('default').length;
    useSystemNetworkSettings();
    const after = new Set(tls.getCACertificates('default'));
    const system = tls.getCACertificates('system').every(cert => after.has(cert));
    await fetch('https://dev.azure.com/', { signal: AbortSignal.timeout(5000) }).catch(() => {});
    console.log(JSON.stringify({ system, grew: after.size >= before }));`;
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(
        process.execPath,
        ['--input-type=module', '-e', script],
        {
          env: {
            ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(https?|no|all)_proxy$/i.test(key))),
            HTTPS_PROXY: `${scheme}127.0.0.1:${portOf(proxy)}`,
          },
          timeout: 10000,
        },
        (error, out) => (error ? reject(error) : resolve(out)),
      ),
    ).finally(() => proxy.close());
    assert.deepEqual(JSON.parse(present(stdout.trim().split('\n').at(-1))), { system: true, grew: true });
    assert.equal(hits, 1, 'the REST request went through the proxy');
  });

test('PR thread and policy evaluation reads use their own routes and the policy preview version', async () => {
  const { cli, requests } = harness();
  await cli.read(invoke('git', 'pullrequestthreads', ['project=P', 'repositoryId=r', 'pullRequestId=12']));
  const policy = invoke('policy', 'evaluations', ['project=P'], ['artifactId=vstfs:///CodeReview/CodeReviewId/p/12'], '7.1-preview.1');
  await cli.read(policy);
  assert.deepEqual(
    requests.map(request => new URL(request.url).pathname),
    ['/example/P/_apis/git/repositories/r/pullRequests/12/threads', '/example/P/_apis/policy/evaluations'],
  );
  assert.equal(new URL(present(requests[1]).url).searchParams.get('api-version'), '7.1-preview.1');
  await assert.rejects(cli.read(invoke('git', 'pullrequestthreads', ['project=P', 'repositoryId=r', 'pullRequestId=..'])));
  cli.close();
});

/** A harness whose queue timers are recorded instead of run, so a pause can be stepped through on the fake clock. */
function pausing(responses: FakeResponse[]) {
  const timers: { callback: () => void; ms: number }[] = [];
  const h = harness({
    responses,
    setTimer: (callback, ms) => {
      timers.push({ callback, ms });
      return fakeTimer();
    },
  });
  return { ...h, timers };
}
/** Why a settled read failed, or undefined when it did not. */
const reasonOf = (result: PromiseSettledResult<unknown>): Thrown | undefined => (result.status === 'rejected' ? result.reason : undefined);
const flush = () => new Promise(resolve => setImmediate(resolve));
const refs = (repo: string) => invoke('git', 'refs', ['project=P', `repositoryId=${repo}`]);

test('a 200 with Retry-After returns its data and starts no other call until the wait has passed', async () => {
  const { cli, requests, timers, advance } = pausing([{ status: 200, body: { value: [1] }, headers: { 'retry-after': '30' } }]);
  const start = Date.parse('2026-11-18T10:00:00Z');
  assert.deepEqual(await cli.read(refs('a')), { value: [1] });
  assert.equal(cli.diagnostics().throttledUntil, new Date(start + 30000).toISOString());
  const next = cli.read(refs('b'));
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(timers.at(-1)?.ms, 30000);
  advance(29999);
  present(timers.at(-1)).callback();
  await flush();
  assert.equal(requests.length, 1, 'still paused one millisecond before the end');
  advance(1);
  present(timers.at(-1)).callback();
  await next;
  assert.equal(requests.length, 2);
  assert.equal(cli.diagnostics().throttledUntil, null);
  cli.close();
});

test('a 429 with Retry-After is a throttled read and pauses the queue the same way', async () => {
  const { cli, requests, timers } = pausing([{ status: 429, headers: { 'retry-after': '30' } }]);
  await assert.rejects(cli.read(refs('a')), { code: 'THROTTLED' });
  cli.read(refs('b')).catch(() => {});
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(timers.at(-1)?.ms, 30000);
  cli.close();
});

test('Retry-After as an HTTP date pauses until that moment', async () => {
  const start = Date.parse('2026-11-18T10:00:00Z');
  const { cli, timers } = pausing([{ status: 200, headers: { 'retry-after': new Date(start + 45000).toUTCString() } }]);
  await cli.read(refs('a'));
  cli.read(refs('b')).catch(() => {});
  await flush();
  assert.equal(timers.at(-1)?.ms, 45000);
  cli.close();
});

test('a 401 that arrives while a Retry-After pause is active is not retried until the pause ends', async () => {
  const { cli, requests } = pausing([{ status: 200, headers: { 'retry-after': '30' } }, { status: 401 }, { status: 200 }]);
  const [first, second] = await Promise.allSettled([cli.read(refs('a')), cli.read(refs('b'))]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(reasonOf(second)?.code, 'THROTTLED');
  assert.equal(requests.length, 2, 'no token-refresh retry is sent during the pause');
  cli.close();
});

test('a pause that starts while a rejected token is renewed still stops the retry', async () => {
  let releaseFirst = () => {};
  const firstResponse = new Promise<Response>(resolve => {
    releaseFirst = () => resolve(new Response('{}', { status: 200, headers: { 'retry-after': '30' } }));
  });
  let calls = 0;
  const timers: { callback: () => void; ms: number }[] = [];
  const h = harness({
    responses: () => (++calls === 1 ? { raw: firstResponse } : calls === 2 ? { status: 401 } : { status: 200 }),
    setTimer: (callback, ms) => {
      timers.push({ callback, ms });
      return fakeTimer();
    },
    tokenOutput: n =>
      n === 1
        ? undefined
        : (async () => {
            releaseFirst();
            for (let i = 0; i < 5; i++) await flush();
            return JSON.stringify({ accessToken: `${TOKEN}-renewed`, expires_on: 4102444800, tokenType: 'Bearer' });
          })(),
  });
  const [first, second] = await Promise.allSettled([h.cli.read(refs('a')), h.cli.read(refs('b'))]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(reasonOf(second)?.code, 'THROTTLED');
  assert.equal(h.requests.length, 2, 'the retry is not sent once the pause has started');
  h.cli.close();
});

test('a pause that starts while a first token is fetched stops the first send too', async () => {
  let releaseFirst = () => {};
  const firstResponse = new Promise<Response>(resolve => {
    releaseFirst = () => resolve(new Response('{}', { status: 200, headers: { 'retry-after': '30' } }));
  });
  let calls = 0;
  let tokens = 0;
  const h = harness({
    responses: () => (++calls === 1 ? { raw: firstResponse } : { status: 200 }),
    setTimer: () => fakeTimer(),
    expiresIn: 1,
    tokenOutput: () =>
      ++tokens === 1
        ? undefined
        : (async () => {
            releaseFirst();
            for (let i = 0; i < 5; i++) await flush();
            return JSON.stringify({ accessToken: `${TOKEN}-fresh`, expires_on: 4102444800, tokenType: 'Bearer' });
          })(),
  });
  const first = h.cli.read(refs('a'));
  await flush();
  h.advance(5 * 60000);
  const [a, b] = await Promise.allSettled([first, h.cli.read(refs('b'))]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(reasonOf(b)?.code, 'THROTTLED');
  assert.equal(h.requests.length, 1, 'the second read is not sent once the pause has started');
  h.cli.close();
});

test('an HTTP-date Retry-After is measured from the response Date, so a fast local clock keeps the wait', async () => {
  const start = Date.parse('2026-11-18T10:00:00Z');
  const server = start - 120000;
  const headers = { date: new Date(server).toUTCString(), 'retry-after': new Date(server + 45000).toUTCString() };
  const { cli, timers } = pausing([{ status: 200, headers }]);
  await cli.read(refs('a'));
  cli.read(refs('b')).catch(() => {});
  await flush();
  assert.equal(timers.at(-1)?.ms, 45000);
  cli.close();

  const unreadable = pausing([{ status: 200, headers: { date: 'whenever', 'retry-after': new Date(start + 45000).toUTCString() } }]);
  await unreadable.cli.read(refs('a'));
  unreadable.cli.read(refs('b')).catch(() => {});
  await flush();
  assert.equal(unreadable.timers.at(-1)?.ms, 45000, 'an unreadable Date falls back to the local clock');
  unreadable.cli.close();
});

test('an absurd Retry-After is capped at ten minutes and an unreadable one is ignored', async () => {
  const capped = pausing([{ status: 200, headers: { 'retry-after': '99999999' } }]);
  await capped.cli.read(refs('a'));
  capped.cli.read(refs('b')).catch(() => {});
  await flush();
  assert.equal(capped.timers.at(-1)?.ms, 10 * 60000);
  capped.cli.close();

  for (const value of ['soon', '-5', '1.5', '']) {
    const ignored = pausing([{ status: 200, headers: { 'retry-after': value } }]);
    await ignored.cli.read(refs('a'));
    await ignored.cli.read(refs('b'));
    assert.equal(ignored.requests.length, 2, `Retry-After ${JSON.stringify(value)} is ignored`);
    assert.equal(ignored.cli.diagnostics().throttledUntil, null);
    ignored.cli.close();
  }
});

test('REST responses over 16 MiB are rejected by Content-Length and by streamed byte count, and a UTF-8 BOM still parses', async () => {
  const cliExecutor = async () => JSON.stringify({ accessToken: TOKEN, expires_on: 4102444800 });
  const read = (response: Response) =>
    createRestReader({ cliExecutor, fetch: async () => response })(invoke('git', 'refs', ['project=P', 'repositoryId=r']), {
      signal: new AbortController().signal,
      timeoutMs: 5000,
    });
  const tooLarge = (error: Thrown) => error.code === 'INVALID_RESPONSE' && /unexpectedly large/.test(error.message);
  await assert.rejects(
    read(new Response('{"value":[]}', { status: 200, headers: { 'content-length': String(17 * 1024 * 1024) } })),
    tooLarge,
  );
  // One reused 1 MiB chunk streamed 17 times, with no Content-Length.
  const chunk = new Uint8Array(1024 * 1024).fill(0x20);
  let sent = 0;
  const stream = new ReadableStream({ pull: controller => (sent++ < 17 ? controller.enqueue(chunk) : controller.close()) });
  await assert.rejects(read(new Response(stream, { status: 200 })), tooLarge);
  assert.deepEqual(await read(new Response('\uFEFF{"value":[]}', { status: 200 })), { value: [] });
});

const bearers = (requests: { init: SentInit }[]) => requests.map(request => request.init.headers.authorization);
const tokenFetches = (cliCalls: string[][]) => cliCalls.filter(args => args[1] === 'get-access-token').length;
// Each read names its own repository: the CLI layer answers a repeated identical read without sending it.
let reads = 0;
const refsRead = () => invoke('git', 'refs', ['project=P', `repositoryId=r${++reads}`]);

test('a changed Azure CLI profile drops the cached token, so the next read uses the account now signed in', async () => {
  let profile: string | undefined = 'signed-in-as-a';
  const { cli, requests, cliCalls } = harness({ profileStamp: () => profile });
  await cli.read(refsRead());
  await cli.read(refsRead());
  assert.equal(tokenFetches(cliCalls), 1, 'without a switch the token is reused');
  profile = 'signed-in-as-b';
  await cli.read(refsRead());
  await cli.read(refsRead());
  assert.deepEqual(bearers(requests), [`Bearer ${TOKEN}-1`, `Bearer ${TOKEN}-1`, `Bearer ${TOKEN}-2`, `Bearer ${TOKEN}-2`]);
  // A profile that cannot be read says nothing about a switch, so the token stays.
  profile = undefined;
  await cli.read(refsRead());
  assert.equal(tokenFetches(cliCalls), 2);
  cli.close();
});

test('a profile change during a token fetch renews the token on the following read', async () => {
  let profile = 'signed-in-as-a';
  const { cli, requests, cliCalls } = harness({
    profileStamp: () => profile,
    // The switch lands while the CLI is fetching, so the fetched token may belong to either account.
    tokenOutput: call => {
      if (call === 1) profile = 'signed-in-as-b';
      return undefined;
    },
  });
  await cli.read(refsRead());
  await cli.read(refsRead());
  await cli.read(refsRead());
  assert.equal(tokenFetches(cliCalls), 2, 'the token is stamped with the profile its fetch began under');
  assert.deepEqual(bearers(requests), [`Bearer ${TOKEN}-1`, `Bearer ${TOKEN}-2`, `Bearer ${TOKEN}-2`]);
  cli.close();
});

test('the profile stamp follows azureProfile.json in the CLI config folder and is undefined without it', t => {
  const home = mkdtempSync(join(tmpdir(), 'repo-pulse-azure-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const configured = join(home, 'custom');
  const stamp = azureProfileStamp({ AZURE_CONFIG_DIR: configured }, home);
  assert.equal(stamp(), undefined, 'no profile file yet');
  mkdirSync(configured, { recursive: true });
  writeFileSync(join(configured, 'azureProfile.json'), '{"subscriptions":[{"user":{"name":"a@example.test"}}]}');
  const first = stamp();
  assert.ok(first);
  assert.equal(stamp(), first, 'unchanged file, same stamp');
  writeFileSync(join(configured, 'azureProfile.json'), '{"subscriptions":[{"user":{"name":"bb@example.test"}}]}');
  assert.notEqual(stamp(), first, 'a rewrite with another account changes the stamp');
  // Without AZURE_CONFIG_DIR the CLI uses .azure in the home folder.
  const fallback = azureProfileStamp({}, home);
  mkdirSync(join(home, '.azure'));
  writeFileSync(join(home, '.azure', 'azureProfile.json'), '{}');
  assert.ok(fallback());
});
