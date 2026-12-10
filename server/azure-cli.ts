import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat } from 'node:fs/promises';
import { win32 } from 'node:path';
import { isAllowedRead, type AzureRead } from './azure-reads.ts';
import type { CliLastError as LastError } from '../src/contract.ts';
import { AppError, isAppError } from './errors.ts';

export type ExecFailure = { code?: string; name?: string; stderr?: unknown; killed?: boolean; message?: string };

export type ExecutorOptions = { signal: AbortSignal; timeoutMs: number; retryAfter?: (ms: number) => void; throttledUntil?: () => number };

/** Runs one az command. */
export type Executor = (args: string[], options: ExecutorOptions) => Promise<unknown>;
/** Makes one typed Azure DevOps read and fails only with an error from `failure` (server/azure-rest.ts). */
export type Reader = (read: AzureRead, options: ExecutorOptions) => Promise<unknown>;

export type AzCommand = { file: string; prefix: string[]; env: Record<string, string>; cwd?: string };

type QueueJob = {
  start: (options: ExecutorOptions) => Promise<unknown>;
  /** The error a caller sees for what `start` threw. */
  safe: (error: ExecFailure) => ExecFailure | AppError;
  key: string;
  /** Sync and other unattended work, which leaves the reserve and one slot to reads a person is waiting for. */
  background: boolean;
  /** When the job joined its lane: when it was queued, or when a foreground request promoted it. */
  queuedAt: number;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};

const exec = promisify(execFile);
const MAX_RETRY_AFTER_MS = 10 * 60000;

/** An Azure failure. The HTTP layer answers a missing resource with 404 and any other Azure failure with 502. */
export function cliError(code: string, message: string) {
  return new AppError(code === 'NOT_FOUND' ? 'not-found' : 'upstream', message, code);
}

/** What a person reads for each kind of Azure failure, whether az or a REST read reported it. */
const FAILURES = {
  CLI_MISSING: 'Azure CLI was not found. Install Azure CLI and its azure-devops extension.',
  CLOSED: 'Azure CLI queue is closed.',
  TIMEOUT: 'Azure CLI timed out. Cached activity is retained.',
  THROTTLED: 'Azure DevOps asked us to slow down. Retrying later.',
  FORBIDDEN: 'Azure DevOps refused this read. Check the CLI identity and repository permissions.',
  AUTH_REQUIRED: 'Azure CLI sign-in is unavailable or expired. Reconnect in your terminal, then retry.',
  NOT_FOUND: 'The requested Azure DevOps resource was not found or is not accessible.',
  CLI_SETUP: 'Azure CLI or its azure-devops extension does not support this read. Check the installation.',
  UNAVAILABLE: 'Azure DevOps could not be reached. Check your connection or VPN.',
  CLI_ERROR: 'Azure CLI could not complete this read. Check access and try again.',
} as const;
export type FailureCode = keyof typeof FAILURES;
export const failure = (code: FailureCode) => cliError(code, FAILURES[code]);

/**
 * What a failed az command means, from Azure's own output. Only real az commands come here: the local checks, the
 * token request and the commands that stay az (repos show, repos pr show, devops project list). REST reads map their
 * HTTP status instead (server/azure-rest.ts).
 */
export function classifyCliError(error: ExecFailure | null | undefined) {
  if (error?.code === 'CLOSED') return error;
  // execFile's message repeats the command line, whose arguments must not drive classification.
  const stderr = error?.stderr;
  const text = Buffer.isBuffer(stderr) ? stderr.toString() : typeof stderr === 'string' ? stderr : '';
  if (error?.code === 'ENOENT') return failure('CLI_MISSING');
  // Reads are aborted only by close(); the timeout option kills the process instead.
  if (error?.name === 'AbortError') return failure('CLOSED');
  if (error?.killed || error?.code === 'ETIMEDOUT') return failure('TIMEOUT');
  // Status numbers match as whole words: Azure error numbers such as TF401180 contain 401 without being a status.
  if (/\b429\b|too many requests|rate.limit|TF400733/i.test(text)) return failure('THROTTLED');
  if (/\b403\b|forbidden|TF401027|permission|not authorized/i.test(text)) return failure('FORBIDDEN');
  if (/\b401\b|az login|authentication|unauthorized|AADSTS|token.*expired|sign.in/i.test(text)) return failure('AUTH_REQUIRED');
  if (/\b404\b|not found|TF401019|TF401180/i.test(text)) return failure('NOT_FOUND');
  if (/extension|unrecognized arguments|not in the.*command group|misspelled/i.test(text)) return failure('CLI_SETUP');
  if (/\b5\d\d\b|connection|network|resolve|timeout|SSL|certificate|proxy|unreachable/i.test(text)) return failure('UNAVAILABLE');
  return failure('CLI_ERROR');
}

function allowed(args: unknown) {
  if (!Array.isArray(args) || args.some(a => typeof a !== 'string' || a.includes('\0'))) return false;
  if (args.some(a => ['--debug', '--verbose', '--query', '--in-file', '--out-file', '--subscription'].includes(a))) return false;
  const command = args.slice(0, 3).join(' ');
  if (args[0] === 'version') return args.length === 1;
  if (command === 'extension show --name') return args[3] === 'azure-devops' && args.length === 4;
  if (args.slice(0, 2).join(' ') === 'account show') return args.length === 2;
  if (args.slice(0, 3).join(' ') === 'repos pr show' && args.includes('--id')) return true;
  return ['repos show --repository', 'devops project list'].includes(command);
}

const isFile = (path: string) =>
  stat(path).then(
    entry => entry.isFile(),
    () => false,
  );

/**
 * Windows ships az as a batch file, which Node runs only through cmd.exe, and cmd.exe would
 * reparse arguments such as project names (CVE-2024-27980). Instead run the interpreter each
 * official launcher calls, with the same flags, so arguments go to Python unparsed.
 */
export async function resolveAzCommand({
  platform = process.platform,
  env = process.env,
  exists = isFile,
}: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; exists?: (path: string) => Promise<boolean> } = {}): Promise<AzCommand> {
  if (platform !== 'win32') return { file: 'az', prefix: [], env: {} };
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  const dirs = String(env[String(pathKey)] || '')
    .split(';')
    .map(dir => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  for (const dir of dirs) {
    // A native az.exe, if Azure CLI ever ships one, can run directly.
    if (await exists(win32.join(dir, 'az.exe'))) return { file: win32.join(dir, 'az.exe'), prefix: [], env: {} };
    // MSI (wbin\az.cmd) and ZIP (bin\az.cmd): "%~dp0\..\python.exe" -IBm azure.cli %*
    const bundled = win32.join(dir, '..', 'python.exe');
    if ((await exists(win32.join(dir, 'az.cmd'))) && (await exists(bundled))) {
      return {
        file: bundled,
        prefix: ['-IBm', 'azure.cli'],
        env: { AZ_INSTALLER: win32.basename(dir).toLowerCase() === 'wbin' ? 'MSI' : 'ZIP' },
      };
    }
    // pip (venv Scripts\az.bat): "%~dp0\python.exe" -m azure.cli %*
    if ((await exists(win32.join(dir, 'az.bat'))) && (await exists(win32.join(dir, 'python.exe')))) {
      // Absolute, because the child runs from this folder and a relative PATH entry would resolve twice.
      const scripts = win32.resolve(dir);
      return {
        file: win32.join(scripts, 'python.exe'),
        prefix: ['-m', 'azure.cli'],
        env: {
          AZ_INSTALLER: 'PIP',
          PYTHONPATH: [win32.join(scripts, 'src'), env.PYTHONPATH].filter(Boolean).join(';'),
          // Read where the app started, as other launchers and the account-switch watcher read it, not from Scripts.
          ...(env.AZURE_CONFIG_DIR ? { AZURE_CONFIG_DIR: win32.resolve(env.AZURE_CONFIG_DIR) } : {}),
        },
        // python -m puts the working directory on sys.path; run from the venv instead of wherever the app started.
        cwd: scripts,
      };
    }
  }
  throw Object.assign(new Error('Azure CLI was not found on PATH.'), { code: 'ENOENT' });
}

let azCommand: Promise<AzCommand> | undefined;
export async function defaultExecutor(args: string[], { signal, timeoutMs }: ExecutorOptions): Promise<string> {
  // Resolve once per process; a failed lookup is retried so a later install is picked up.
  azCommand ||= resolveAzCommand().catch(error => {
    azCommand = undefined;
    throw error;
  });
  const { file, prefix, env, cwd } = await azCommand;
  const { stdout } = await exec(file, [...prefix, ...args, '--output', 'json', '--only-show-errors'], {
    cwd,
    signal,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, ...env, AZURE_CORE_COLLECT_TELEMETRY: 'false', AZURE_EXTENSION_USE_DYNAMIC_INSTALL: 'no' },
  });
  return stdout;
}

/** A reader for a queue that makes no REST reads: every read is refused as not allowed. */
const noReads: Reader = () => Promise.reject(cliError('READ_ONLY', 'This Azure CLI operation is not allowed.'));
/** A REST read reports its failure already classified; anything else it throws is an unexpected failure. */
const readFailure = (error: ExecFailure) => (isAppError(error) ? error : failure('CLI_ERROR'));
/** An az command's failure, classified from its output; a response that is not JSON keeps its own error. */
const commandFailure = (error: ExecFailure) => (error?.code === 'INVALID_RESPONSE' ? error : classifyCliError(error));

/**
 * One process-wide queue for az commands (`run`) and REST reads (`read`): callers cannot bypass rate or concurrency
 * limits, and one Retry-After pause holds back both. `background` is the same queue for unattended work: it starts
 * only while `reserve` starts of the rolling minute and one slot are left for foreground work, which goes first.
 */
export function createAzureCli({
  limitPerMinute = 12,
  concurrency = 2,
  reserve = 0,
  timeoutMs = 30_000,
  executor = defaultExecutor,
  reader = noReads,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}: {
  limitPerMinute?: number;
  concurrency?: number;
  reserve?: number;
  timeoutMs?: number;
  executor?: Executor;
  reader?: Reader;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => NodeJS.Timeout;
  clearTimer?: (timer: NodeJS.Timeout) => void;
} = {}) {
  if (
    !Number.isInteger(limitPerMinute) ||
    limitPerMinute < 1 ||
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    !Number.isInteger(reserve) ||
    reserve < 0 ||
    reserve >= limitPerMinute
  )
    throw new Error('Invalid CLI limits');
  const backgroundLimit = limitPerMinute - reserve;
  const backgroundSlots = Math.max(1, concurrency - 1);
  let runningBackground = 0;
  const pending: QueueJob[] = [],
    inFlight: Map<string, Promise<unknown>> = new Map(),
    running: Set<AbortController> = new Set(),
    starts: number[] = [],
    // The rolling minute's starts with their lane and queue wait, for diagnostics.
    laneStarts: { at: number; background: boolean; waitMs: number }[] = [];
  let timer: NodeJS.Timeout | undefined,
    closed = false,
    totalStarts = 0,
    // Azure DevOps asks for this wait in a Retry-After header, which any response can carry.
    throttledUntil = 0,
    throttledCount = 0,
    lastError: LastError | null = null;
  function enqueue(key: string, start: QueueJob['start'], safe: QueueJob['safe'], background: boolean): Promise<unknown> {
    const existing = inFlight.get(key);
    if (existing) {
      // A person now waits for a read sync queued, so it moves to the foreground lane.
      const waiting = background ? undefined : pending.find(job => job.key === key);
      if (waiting?.background) {
        waiting.background = false;
        waiting.queuedAt = now();
        pump();
      }
      return existing;
    }
    const promise = new Promise((resolve, reject) => pending.push({ start, safe, key, background, queuedAt: now(), resolve, reject }));
    inFlight.set(key, promise);
    pump();
    return promise;
  }
  function retryAfter(ms: number) {
    throttledCount++;
    if (ms > 0) throttledUntil = Math.max(throttledUntil, now() + Math.min(ms, MAX_RETRY_AFTER_MS));
  }
  function pump() {
    if (closed) return;
    if (timer) {
      clearTimer(timer);
      timer = undefined;
    }
    const time = now();
    if (pending.length && time < throttledUntil) {
      timer = setTimer(pump, throttledUntil - time);
      return;
    }
    while (starts[0] !== undefined && starts[0] <= time - 60_000) starts.shift();
    while (laneStarts[0] && laneStarts[0].at <= time - 60_000) laneStarts.shift();
    while (pending.length && running.size < concurrency) {
      const foreground = pending.findIndex(job => !job.background);
      const index =
        foreground >= 0 && starts.length < limitPerMinute
          ? foreground
          : starts.length < backgroundLimit && runningBackground < backgroundSlots
            ? pending.findIndex(job => job.background)
            : -1;
      if (index < 0) break;
      const [job] = pending.splice(index, 1) as [QueueJob];
      const controller = new AbortController();
      running.add(controller);
      if (job.background) runningBackground++;
      starts.push(now());
      laneStarts.push({ at: now(), background: job.background, waitMs: now() - job.queuedAt });
      totalStarts++;
      Promise.resolve()
        .then(() => job.start({ signal: controller.signal, timeoutMs, retryAfter, throttledUntil: () => throttledUntil }))
        .then(result => {
          if (closed) throw cliError('CLOSED', 'Azure CLI queue is closed.');
          try {
            return typeof result === 'string' ? JSON.parse(result) : result;
          } catch {
            throw cliError('INVALID_RESPONSE', 'Azure CLI returned an invalid JSON response.');
          }
        })
        .then(job.resolve, error => {
          const safe = job.safe(error);
          lastError = { code: safe.code, message: safe.message };
          job.reject(safe);
        })
        .finally(() => {
          running.delete(controller);
          if (job.background) runningBackground--;
          inFlight.delete(job.key);
          pump();
        });
    }
    // Waiting work starts once enough of this minute's starts roll off: all but `limit` of them for foreground work,
    // all but `limit - reserve` when only background work waits. Each threshold is at least 1.
    const threshold = pending.some(job => !job.background) ? limitPerMinute : backgroundLimit;
    const freedBy = starts[starts.length - threshold];
    if (pending.length && freedBy !== undefined && running.size < concurrency) {
      timer = setTimer(pump, Math.max(1, freedBy + 60_000 - now()));
    }
  }
  function run(args: string[], background: boolean) {
    if (closed) return Promise.reject(cliError('CLOSED', 'Azure CLI queue is closed.'));
    if (!allowed(args)) return Promise.reject(cliError('READ_ONLY', 'This Azure CLI operation is not allowed.'));
    const command = [...args];
    return enqueue(JSON.stringify(command), options => executor(command, options), commandFailure, background);
  }
  function read(request: AzureRead, background: boolean) {
    if (closed) return Promise.reject(cliError('CLOSED', 'Azure CLI queue is closed.'));
    if (!isAllowedRead(request)) return Promise.reject(cliError('READ_ONLY', 'This Azure CLI operation is not allowed.'));
    return enqueue(JSON.stringify(['read', request]), options => reader(request, options), readFailure, background);
  }
  return {
    run: (args: string[]) => run(args, false),
    /** One Azure DevOps REST read, through the same queue as az commands. */
    read: (request: AzureRead) => read(request, false),
    /** The same queue for unattended work: sync, history import and background checks. */
    background: {
      run: (args: string[]) => run(args, true),
      read: (request: AzureRead) => read(request, true),
    },
    diagnostics(): import('../src/contract.ts').CliDiagnostics {
      const time = now();
      const recent = starts.filter(at => at > time - 60_000);
      while (laneStarts[0] && laneStarts[0].at <= time - 60_000) laneStarts.shift();
      const lane = (background: boolean) => {
        const started = laneStarts.filter(entry => entry.background === background);
        const waiting = pending.filter(job => job.background === background);
        return {
          startsLastMinute: started.length,
          pending: waiting.length,
          running: background ? runningBackground : running.size - runningBackground,
          longestWaitMs: Math.max(0, ...started.map(entry => entry.waitMs)),
          oldestPendingAgeMs: waiting.length ? time - Math.min(...waiting.map(job => job.queuedAt)) : null,
        };
      };
      return {
        lanes: { foreground: lane(false), background: lane(true) },
        reserve,
        throttledCount,
        startsLastMinute: recent.length,
        totalStarts,
        pending: pending.length,
        running: running.size,
        limitPerMinute,
        concurrency,
        lastError,
        throttledUntil: throttledUntil > now() ? new Date(throttledUntil).toISOString() : null,
      };
    },
    close() {
      closed = true;
      if (timer) clearTimer(timer);
      for (const job of pending.splice(0)) {
        inFlight.delete(job.key);
        job.reject(cliError('CLOSED', 'Azure CLI queue is closed.'));
      }
      for (const controller of running) controller.abort();
    },
  };
}
