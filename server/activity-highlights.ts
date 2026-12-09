import type { DatabaseSync } from 'node:sqlite';
import type { SqlRow } from './store-records.ts';
import type { ActivityEvent, ActivityItem, HighlightReason } from '../src/activity.ts';
import { activeCi, applyCiSummary, ciAttempt, type CiAttempt } from './activity-ci-summary.ts';

type Entry = { event: ActivityEvent; key: string; sequence: number; status: string; time: number; observed: number; defaultRef: string };
type Highlight = { reason: HighlightReason; ci?: CiAttempt[]; host?: string; mergeCommit?: string; fold?: CiFold };
type CiFold = { runKey: string; hostKey: string; hostId: string };
const keyOf = (...parts: unknown[]) => JSON.stringify(parts);
const prNumber = (event: ActivityEvent) => /^refs\/pull\/(\d+)\/merge$/.exec(event.data?.sourceBranch ?? '')?.[1];
const pipeline = (event: ActivityEvent) => (event.data?.definition?.id == null ? undefined : String(event.data.definition.id));
const sha = (value?: string) => (typeof value === 'string' ? value.toLowerCase() : undefined);
const started = (entry: Entry) => Date.parse(entry.event.data?.buildStartedAt ?? '') || entry.time;

function prReason(event: ActivityEvent, before?: ActivityEvent): HighlightReason | undefined {
  const data = event.data;
  if (!data) return;
  if (data.status === 'completed' && before?.data?.status !== 'completed') return 'merged';
  if (data.status === 'abandoned' && before?.data?.status !== 'abandoned') return 'abandoned';
  if (event.imported || data.status !== 'active' || data.isDraft) return;
  if (!before) return 'review-ready';
  if (before.data?.status !== 'active') return 'reopened';
  if (before.data.isDraft) return 'review-ready';
  if (before.data.targetRefName && data.targetRefName && before.data.targetRefName !== data.targetRefName) return 'retargeted';
  if (data.voteChanges?.some(change => change.vote < 0)) return 'review-blocked';
  const approved = (snapshot: ActivityEvent) => {
    const votes = snapshot.data?.reviewers ?? [];
    return votes.some(vote => vote.required) && votes.every(vote => vote.vote >= 0 && (!vote.required || vote.vote >= 5));
  };
  if (data.voteChanges?.some(change => change.vote >= 5) && approved(event) && !approved(before)) return 'review-approved';
}

function ciLink(entry: Entry, validation: boolean, postMerge: boolean, revision = -1, stale = false): CiAttempt {
  const { event, status } = entry;
  return {
    ...ciAttempt({ id: event.id, time: event.time, title: event.title ?? 'CI run', validation, postMerge, stale }, status),
    pipeline: pipeline(event),
    sha: sha(event.data?.sourceVersion),
    startedAt: event.data?.buildStartedAt,
    reason: event.data?.reason,
    revision,
  };
}

/** Derive decisions from the pinned history, before text, status, and unread filtering. */
export function activityHighlights(db: DatabaseSync, hydrate: (row: SqlRow) => ActivityEvent, through: number, repos?: string[]) {
  const singleRepo = repos?.length === 1 ? repos[0] : undefined;
  const dataExpr = `CASE WHEN m.kind='push' AND (instr(e.data,'"commits":[{')>0 OR instr(e.data,'"mergeEvidence"')>0)
    THEN json_remove(e.data,'$.data.commits','$.data.mergeEvidence.commits','$.data.mergeEvidence.refRanges')
    ELSE e.data END AS data`;
  const enrichExpr = `CASE WHEN m.kind='push' AND n.data IS NOT NULL
    THEN json_remove(n.data,'$.mergeEvidence.commits','$.mergeEvidence.refRanges') END AS enrichment`;
  const rows = singleRepo
    ? db
        .prepare(
          `SELECT e.id,e.seen,e.imported,m.group_key,m.sequence,m.status_id,m.time,m.observed,${dataExpr},${enrichExpr},
            json_extract(r.data,'$.defaultBranch') AS default_ref
          FROM events e JOIN activity_members m ON m.event_id=e.id JOIN repositories r ON r.id=e.repo_id
          LEFT JOIN enrichment n ON n.event_id=e.id
          WHERE e.repo_id=? AND m.sequence<=? AND m.kind<>'branch-created' ORDER BY m.sequence`,
        )
        .all(singleRepo, through)
    : db
        .prepare(
          `SELECT e.id,e.seen,e.imported,m.group_key,m.sequence,m.status_id,m.time,m.observed,${dataExpr},${enrichExpr},
            json_extract(r.data,'$.defaultBranch') AS default_ref
          FROM activity_members m JOIN events e ON e.id=m.event_id JOIN repositories r ON r.id=e.repo_id
          LEFT JOIN enrichment n ON n.event_id=e.id
          WHERE m.sequence<=? AND m.kind<>'branch-created'
            AND (? IS NULL OR e.repo_id IN (SELECT value FROM json_each(?))) ORDER BY m.sequence`,
        )
        .all(through, repos ? JSON.stringify(repos) : null, repos ? JSON.stringify(repos) : null);
  const entries = rows.map(row => {
    const event = hydrate(row);
    const branch = String(row.default_ref || 'main');
    return {
      event,
      key: String(row.group_key),
      sequence: Number(row.sequence),
      status: String(row.status_id),
      time: Number(row.time),
      observed: Number(row.observed),
      defaultRef: branch.startsWith('refs/heads/') ? branch : `refs/heads/${branch}`,
    };
  });
  // A push records an annotated tag's object, while its CI tests the commit it peels to. The ref cache holds that commit
  // for the exact object, as attachTaggedCommits in activity-query.ts uses it.
  let readRef: ReturnType<DatabaseSync['prepare']> | undefined;
  const peel: Peel = (repo, name, object) => {
    readRef ??= db.prepare(`SELECT json_extract(data,'$.peeledObjectId') AS commit_id FROM entities
      WHERE repo_id=? AND type='ref' AND id=? AND lower(json_extract(data,'$.objectId'))=?`);
    const commit = readRef.get(repo, name, object.toLowerCase())?.commit_id;
    return typeof commit === 'string' ? commit : undefined;
  };
  return projectHighlights(entries, peel);
}

type Peel = (repo: string, name: string, object: string) => string | undefined;

const observedOrder = (a: Entry, b: Entry) =>
  a.observed - b.observed || a.time - b.time || (a.event.id < b.event.id ? -1 : Number(a.event.id > b.event.id));
const terminalKey = (event: ActivityEvent) => keyOf(event.repoId, String(event.data?.pullRequestId), event.data?.status);
const landingKey = (repo: string, ref?: string, commit?: string) => keyOf(repo, ref, sha(commit));

function projectHighlights(entries: Entry[], peel: Peel) {
  const highlights = new Map<string, Highlight>();
  const pullRequests = new Map<string, Entry[]>();
  const builds = new Map<string, Entry>();
  const landings = new Map<string, Entry>();
  const latestHosts = new Map<string, Entry>();
  const add = (entry: Entry, reason: HighlightReason) => highlights.set(entry.event.id, { reason });
  for (const entry of entries) {
    const { event, key } = entry;
    if (event.kind === 'pr') {
      const pr = keyOf(event.repoId, String(event.data?.pullRequestId ?? event.id));
      const history = pullRequests.get(pr) ?? [];
      if (!pullRequests.has(pr)) pullRequests.set(pr, history);
      history.push(entry);
    } else if (event.kind === 'build') {
      const before = builds.get(key);
      if (!before || observedOrder(before, entry) < 0) builds.set(key, entry);
    } else if (event.kind === 'tag' && event.data?.evidence !== 'snapshot') {
      add(entry, 'tag');
    }
  }
  for (const [pr, history] of pullRequests) {
    recordPrHighlights(
      history,
      (entry, reason) => {
        add(entry, reason);
        latestHosts.set(pr, entry);
      },
      landings,
      highlights,
    );
  }
  const activePrs = activePrIndex(pullRequests);
  applyRefHighlights(entries, activePrs, landings, add);
  projectCi([...builds.values()], pullRequests, activePrs, latestHosts, landings, pushHosts(entries, peel), highlights);
  return highlights;
}

function recordPrHighlights(
  history: Entry[],
  add: (entry: Entry, reason: HighlightReason) => void,
  landings: Map<string, Entry>,
  highlights: Map<string, Highlight>,
) {
  history.sort(
    (a, b) =>
      Number(Boolean(b.event.imported)) - Number(Boolean(a.event.imported)) ||
      (a.event.imported ? a.time - b.time : a.observed - b.observed) ||
      a.sequence - b.sequence,
  );
  const terminals = new Set(
    history
      .filter(({ event }) => !event.imported && ['completed', 'abandoned'].includes(event.data?.status ?? ''))
      .map(({ event }) => terminalKey(event)),
  );
  const skip = ({ event }: Entry) => Boolean(event.imported && terminals.has(terminalKey(event)));
  const revision = newestRevision(history, skip);
  let previous: ActivityEvent | undefined;
  let completion: Entry | undefined;
  let milestone = false;
  for (const entry of history) {
    const { event } = entry;
    if (skip(entry)) continue;
    const reason = prReason(event, previous) ?? (entry === revision ? 'new-revision' : undefined);
    previous = event;
    if (reason) {
      add(entry, reason);
      milestone = true;
    }
    if (event.data?.status !== 'completed') {
      completion = undefined;
      continue;
    }
    if (reason === 'merged') completion = entry;
    const commit = event.data.mergeCommit;
    if (!completion || !commit || !event.data.targetRefName) continue;
    landings.set(landingKey(event.repoId, event.data.targetRefName, commit), completion);
    const highlight = highlights.get(completion.event.id);
    if (highlight) highlight.mergeCommit = commit;
  }
  // A PR that was already open when monitoring started has no live milestone yet. Its latest imported snapshot
  // stands for it, seen and in Imported history, until a live milestone or a closure takes over.
  const baseline = history.findLast(entry => entry.event.imported);
  if (!milestone && baseline && openPr(baseline.event) && openPr(history.at(-1)?.event)) add(baseline, 'open');
}

const openPr = (event?: ActivityEvent) => event?.data?.status === 'active' && !event.data.isDraft;
/** A PR whose source branch lives in the repository it targets, not in a fork. */
const sameRepoPr = ({ data }: ActivityEvent) =>
  !data?.fork && !(data?.sourceRepositoryId && data.targetRepositoryId && sha(data.sourceRepositoryId) !== sha(data.targetRepositoryId));

/**
 * The newest live snapshot that moved an open PR to another known source commit without another milestone. Only it
 * keeps the highlight, so the PR has one revision row with its current data. A draft or closed state since then clears it.
 */
function newestRevision(history: Entry[], skip: (entry: Entry) => boolean) {
  let previous: ActivityEvent | undefined;
  let newest: Entry | undefined;
  for (const entry of history) {
    if (skip(entry)) continue;
    const { event } = entry;
    const before = sha(previous?.data?.sourceCommit);
    const after = sha(event.data?.sourceCommit);
    if (!event.imported && openPr(event) && sameRepoPr(event) && before && after && before !== after && !prReason(event, previous))
      newest = entry;
    else if (!openPr(event)) newest = undefined;
    previous = event;
  }
  return newest;
}

function landingPushes(entries: Entry[], landings: Map<string, Entry>) {
  const closest = new Map<string, { id: string; distance: number }>();
  for (const { event, time } of entries) {
    if (event.kind !== 'push') continue;
    const ref = event.data?.refUpdates?.[0];
    if (!ref?.newObjectId || event.data?.refUpdates?.length !== 1) continue;
    const evidence = event.data.mergeEvidence;
    if (
      evidence?.status === 'complete' &&
      evidence.introducedCommitIds &&
      !evidence.introducedCommitIds.some(commit => sha(commit) === sha(ref.newObjectId))
    )
      continue;
    if (evidence?.rewrite?.some(update => update.ref === ref.name && update.status === 'rewrite')) continue;
    const key = landingKey(event.repoId, ref.name, ref.newObjectId);
    const landing = landings.get(key);
    if (!landing) continue;
    const distance = Math.abs(time - landing.time);
    // Push and closure are separate Azure records. Match one nearby observation, even if it was recorded much later.
    if (distance <= 10 * 60_000 && distance < (closest.get(key)?.distance ?? Infinity)) closest.set(key, { id: event.id, distance });
  }
  return new Set([...closest.values()].map(push => push.id));
}

type ActivePrs = (repo: string, ref: string | undefined, time: number, deletion?: boolean) => Entry[];

/** The latest snapshot of each same-repository PR from a branch that was active at a time. */
function activePrIndex(pullRequests: Map<string, Entry[]>): ActivePrs {
  const branches = new Map<string, Entry[]>();
  for (const history of pullRequests.values()) {
    for (const entry of history) {
      const { event } = entry;
      const data = event.data;
      if (!data?.sourceRefName || !sameRepoPr(event)) continue;
      const key = keyOf(event.repoId, data.sourceRefName);
      const tracked = branches.get(key) ?? [];
      if (!branches.has(key)) branches.set(key, tracked);
      tracked.push(entry);
    }
  }
  return (repo, ref, time, deletion = false) => {
    const latest = new Map<string, Entry>();
    for (const entry of branches.get(keyOf(repo, ref)) ?? []) {
      const skew = deletion && entry.event.data?.status === 'completed' ? 1000 : 0;
      if (entry.time > time + skew) continue;
      const pr = String(entry.event.data?.pullRequestId);
      const before = latest.get(pr);
      if (!before || entry.time > before.time || (entry.time === before.time && entry.sequence > before.sequence)) latest.set(pr, entry);
    }
    return [...latest.values()].filter(entry => entry.event.data?.status === 'active');
  };
}

function applyRefHighlights(
  entries: Entry[],
  activePrs: ActivePrs,
  landings: Map<string, Entry>,
  add: (entry: Entry, reason: HighlightReason) => void,
) {
  const activeAt = (repo: string, ref: string | undefined, time: number, deletion = false) =>
    activePrs(repo, ref, time, deletion).length > 0;
  const mergePushIds = landingPushes(entries, landings);
  for (const entry of entries) {
    const { event, time, defaultRef } = entry;
    const data = event.data;
    if (event.kind === 'push') {
      const refs = data?.refUpdates ?? [];
      const rewrite = data?.mergeEvidence?.rewrite?.some(
        update => update.status === 'rewrite' && (update.ref === defaultRef || activeAt(event.repoId, update.ref, time)),
      );
      if (rewrite) add(entry, 'rewrite');
      else if (refs.some(ref => ref.name === defaultRef && ref.newObjectId && !/^0+$/.test(ref.newObjectId) && !mergePushIds.has(event.id)))
        add(entry, 'default-push');
    } else if (event.kind === 'branch-deleted' && entry.status === 'branch-deleted' && activeAt(event.repoId, data?.name, time, true)) {
      add(entry, 'active-branch-deleted');
    }
  }
}

/** Default-branch pushes and recorded tag rows, by the ref and commit they point at, as hosts for the CI that tested them. */
function pushHosts(entries: Entry[], peel: Peel) {
  const candidates = new Map<string, Entry[]>();
  const host = (key: string, entry: Entry) => {
    const sameTip = candidates.get(key);
    if (sameTip) sameTip.push(entry);
    else candidates.set(key, [entry]);
  };
  for (const entry of entries) {
    const { event } = entry;
    const data = event.data;
    // An annotated tag's run tests the commit it peels to; without that commit the tag hosts nothing.
    if (event.kind === 'tag' && data?.evidence !== 'snapshot' && data?.change !== 'deleted' && data?.name?.startsWith('refs/tags/')) {
      const object = data.newObjectId;
      const commit = data.peeledObjectId ?? (object ? peel(event.repoId, data.name, object) : undefined) ?? object;
      host(landingKey(event.repoId, data.name, commit), entry);
    }
    if (event.kind !== 'push') continue;
    for (const ref of data?.refUpdates ?? []) {
      if (ref.name !== entry.defaultRef || !ref.newObjectId || /^0+$/.test(ref.newObjectId)) continue;
      host(landingKey(event.repoId, ref.name, ref.newObjectId), entry);
    }
  }
  return candidates;
}

function testedPush(run: Entry, candidates: Entry[] | undefined, highlights: Map<string, Highlight>) {
  const queuedAt = Date.parse(run.event.data?.buildStartedAt ?? '');
  const eligible = candidates?.filter(candidate => candidate.time <= queuedAt);
  const push = eligible?.length === 1 ? eligible[0] : undefined;
  if (push && push.event.data?.refUpdates?.length === 1 && highlights.get(push.event.id)?.reason === 'default-push') return push;
}

/** A failed run on a tag links to the one tag row at the commit it tested, and keeps its own row. */
function testedTag(ref: string | undefined, key: string | undefined, hosts: Map<string, Entry[]>) {
  if (!ref?.startsWith('refs/tags/') || !key) return;
  const tags = hosts.get(key)?.filter(({ event }) => event.kind === 'tag');
  return tags?.length === 1 ? tags[0] : undefined;
}

function projectBranchCi(
  entry: Entry,
  landings: Map<string, Entry>,
  pushes: Map<string, Entry[]>,
  highlights: Map<string, Highlight>,
  attach: (host: Entry | undefined, link: CiAttempt) => void,
  fail: (run: Entry, host: Entry | undefined, fold: boolean) => void,
) {
  const { event, status, defaultRef } = entry;
  const ref = event.data?.sourceBranch;
  const tested = sha(event.data?.sourceVersion);
  const reason = event.data?.reason ?? '';
  const key = ref && tested ? landingKey(event.repoId, ref, tested) : undefined;
  const scheduled = ['schedule', 'scheduleForced'].includes(reason);
  const landing = key && !scheduled ? landings.get(key) : undefined;
  const beforeLanding = Boolean(landing && started(entry) < landing.time);
  const push =
    key && !landing && ['individualCI', 'batchedCI'].includes(reason) ? testedPush(entry, pushes.get(key), highlights) : undefined;
  const host = landing ?? push;
  if (host) attach(host, { ...ciLink(entry, false, Boolean(landing)), beforeLanding });
  const bad = status === 'failed' || status === 'partially-succeeded';
  const tag = host ? undefined : testedTag(ref, key, pushes);
  if (bad && ((host && !beforeLanding) || ref === defaultRef || ref?.startsWith('refs/tags/') || !ref))
    fail(entry, host ?? tag, !beforeLanding && !tag);
}

/** The PR a branch run tested: the one open PR on its non-default source branch, when no landing claims the run. */
function branchPr(entry: Entry, activePrs: ActivePrs, hosts: Map<string, Entry>, landings: Map<string, Entry>) {
  const { event, defaultRef } = entry;
  const ref = event.data?.sourceBranch;
  const tested = sha(event.data?.sourceVersion);
  if (!ref?.startsWith('refs/heads/') || ref === defaultRef || !tested) return;
  if (!['individualCI', 'batchedCI'].includes(event.data?.reason ?? '')) return;
  if (landings.has(landingKey(event.repoId, ref, tested))) return;
  const [pr, ...others] = activePrs(event.repoId, ref, started(entry));
  const number = pr?.event.data?.pullRequestId;
  if (others.length || number == null || !hosts.has(keyOf(event.repoId, String(number)))) return;
  return String(number);
}

function projectCi(
  builds: Entry[],
  pullRequests: Map<string, Entry[]>,
  activePrs: ActivePrs,
  hosts: Map<string, Entry>,
  landings: Map<string, Entry>,
  pushes: Map<string, Entry[]>,
  highlights: Map<string, Highlight>,
) {
  builds.sort((a, b) => started(a) - started(b) || a.time - b.time || a.sequence - b.sequence);
  const failures = new Map<string, Map<string, number>>();
  const attach = (host: Entry | undefined, link: CiAttempt) => {
    const highlight = host && highlights.get(host.event.id);
    if (highlight) (highlight.ci ??= []).push(link);
  };
  // A live run never folds into an imported row: the row would leave Imported history and take the run's time.
  const fail = (run: Entry, host: Entry | undefined, fold: boolean) =>
    highlights.set(run.event.id, {
      reason: 'ci-failed',
      ...(host ? { host: host.event.id } : {}),
      ...(host && fold && Boolean(host.event.imported) === Boolean(run.event.imported)
        ? { fold: { runKey: run.key, hostKey: host.key, hostId: host.event.id } }
        : {}),
    });
  const firstQueued = firstQueuedCommits(builds);
  for (const entry of builds) {
    const { event, status } = entry;
    if (!['succeeded', 'failed', 'partially-succeeded', 'queued', 'running', 'canceling'].includes(status)) continue;
    const validation = prNumber(event);
    const number = validation ?? branchPr(entry, activePrs, hosts, landings);
    if (!number) {
      projectBranchCi(entry, landings, pushes, highlights, attach, fail);
      continue;
    }
    // Validation runs test the PR's merge preview. Branch runs test the head of its source branch.
    const commit = validation ? 'previewCommit' : 'sourceCommit';
    const pr = keyOf(event.repoId, number);
    const host = hosts.get(pr);
    const history = pullRequests.get(pr) ?? [];
    const evidence = validationRevision(entry, history, commit);
    const latest = history.findLast(item => !item.event.imported) ?? history.at(-1);
    // Only a pull request trigger checks out the merge ref as it stands, so only its queue time dates the preview.
    const head =
      !validation || event.data?.reason === 'pullRequest'
        ? firstQueued.get(landingKey(event.repoId, event.data?.sourceBranch, latest?.event.data?.[commit]))
        : undefined;
    const link = validationLink(entry, latest, evidence, commit, head);
    const current = latest?.event.data?.status === 'active' && evidence.revision >= 0 && !link.stale && !link.revisionUnverified;
    // A branch run counts only for the PR's current source commit; others stay in the PR's CI history.
    if (activeCi(link) || (!validation && (!current || sha(latest?.event.data?.sourceCommit) !== link.sha))) {
      attach(host, link);
      continue;
    }
    const track = keyOf(event.repoId, number, commit, pipeline(event) ?? event.id, event.imported);
    const state = failures.get(track) ?? new Map<string, number>();
    if (!failures.has(track)) failures.set(track, state);
    const decision = validationDecision(entry, latest, evidence, state);
    attach(host, decision.recovered ? { ...link, outcome: 'passing again' } : link);
    if (decision.highlight) fail(entry, host, current);
  }
}

/**
 * When each commit of a ref was first queued for its trigger, by Azure's clock. A branch run queued before the PR head's
 * first CI run tested a commit the head replaced, and a validation run queued before the current preview's first PR
 * run tested an earlier preview, whether or not a PR snapshot ever recorded it. Only those triggers count: a manual or
 * scheduled run can retest an older commit after a newer push.
 */
function firstQueuedCommits(builds: Entry[]) {
  const firstQueued = new Map<string, number>();
  for (const { event } of builds) {
    const queued = Date.parse(event.data?.buildStartedAt ?? '');
    const ref = event.data?.sourceBranch;
    const tested = sha(event.data?.sourceVersion);
    const reason = event.data?.reason ?? '';
    const triggered = ref?.startsWith('refs/pull/') ? reason === 'pullRequest' : ['individualCI', 'batchedCI'].includes(reason);
    if (!triggered || !Number.isFinite(queued) || !ref?.startsWith('refs/') || !tested) continue;
    const key = landingKey(event.repoId, ref, tested);
    firstQueued.set(key, Math.min(queued, firstQueued.get(key) ?? queued));
  }
  return firstQueued;
}

type PrCommit = 'previewCommit' | 'sourceCommit';

function validationRevision(entry: Entry, history: Entry[], commit: PrCommit) {
  const tested = sha(entry.event.data?.sourceVersion);
  const matchesPreview = (item: Entry) => Boolean(tested && sha(item.event.data?.[commit]) === tested);
  const knownAtStart = history.findLastIndex(item => item.time <= started(entry) && matchesPreview(item));
  const revision = knownAtStart >= 0 ? knownAtStart : history.findIndex(matchesPreview);
  const stale =
    revision >= 0 &&
    history.some(
      (item, index) =>
        index > revision && item.time <= started(entry) && Boolean(item.event.data?.[commit] && sha(item.event.data[commit]) !== tested),
    );
  return { revision, stale };
}

function validationLink(
  entry: Entry,
  latest: Entry | undefined,
  { revision, stale }: ReturnType<typeof validationRevision>,
  commit: PrCommit,
  headQueued?: number,
) {
  const link = ciLink(entry, commit === 'previewCommit', false, revision, stale);
  const preview = latest?.event.data?.status === 'active' ? sha(latest.event.data[commit]) : undefined;
  if (preview && link.sha !== preview) {
    const queued = Date.parse(entry.event.data?.buildStartedAt ?? '');
    if (revision >= 0 || (link.sha && headQueued !== undefined && queued < headQueued)) link.stale = true;
    else link.revisionUnverified = true;
  }
  return link;
}

function validationDecision(
  entry: Entry,
  latest: Entry | undefined,
  { revision, stale }: ReturnType<typeof validationRevision>,
  unresolved: Map<string, number>,
) {
  const { event, status } = entry;
  const tested = sha(event.data?.sourceVersion);
  const closed = latest && ['completed', 'abandoned'].includes(latest.event.data?.status ?? '') && latest.time <= started(entry);
  const open = unresolved.size > 0;
  if (stale || closed) return { highlight: false, stale, recovered: false };
  if (tested) {
    for (const [commit, rank] of unresolved) {
      if (commit === tested || (rank >= 0 && revision > rank)) unresolved.delete(commit);
    }
  }
  if (status === 'succeeded') {
    const recovered = open && !unresolved.size;
    // A verified pass starts a new observation window for incomparable failures.
    // Those earlier attempts stay in history without an assertion of recovery.
    if (revision >= 0) {
      for (const [commit, rank] of unresolved) if (rank < 0) unresolved.delete(commit);
    }
    return { highlight: false, stale, recovered };
  }
  // A missing SHA can establish a failure, but never proves a recovery.
  unresolved.set(tested || event.id, revision);
  return { highlight: !open || pipeline(event) == null, stale, recovered: false };
}

export function attachHighlights(items: ActivityItem[], highlights: Map<string, Highlight>) {
  for (const item of items) {
    const highlight = highlights.get(item.id) ?? item.events.map(event => highlights.get(event.id)).find(Boolean);
    if (!highlight) continue;
    item.highlight = highlight.reason;
    if (highlight.host) item.ciHost = highlight.host;
    if (highlight.mergeCommit) item.data = { ...item.data, mergeCommit: highlight.mergeCommit };
    if (item.kind === 'push' && item.data?.refUpdates?.length === 1 && item.data.mergeEvidence) {
      item.data = { ...item.data, mergeEvidence: { ...item.data.mergeEvidence, prs: [] } };
    }
    // PR detail has a separate full activity history. Pushes expose their exact-revision runs within the row.
    if (highlight.ci) applyCiSummary(item, highlight.ci, item.kind === 'push' ? Infinity : 6);
  }
}
