import { createHash } from 'node:crypto';
import { activityHighlights, attachHighlights } from './activity-highlights.ts';
import { createHighlightIndex } from './activity-materialized.ts';
import { matchesPeople } from './activity-people.ts';
import { PEOPLE_LIMIT_MESSAGE, foldSearchText, mayMatchNames, nameTerms, parseSearchTerms, peopleNames } from '../src/search-terms.ts';
import { projectActivity } from '../src/activity.ts';
import { treeBranchRefs, treePullRequestSource } from '../src/activity-tree.ts';
import { activityFilterLabel, labels, parseActivityFilter } from '../src/activity-text.ts';
import type { SQLInputValue as SqlValue } from 'node:sqlite';
import type { SqlRow } from './store-records.ts';
import type { ActivityEvent, ActivityItem, ActivityRequest, ActivityPage } from '../src/activity.ts';
import { conflict, invalid } from './errors.ts';

type Group = { key: string; time: number; observed: number; representative: string; ciLatest: number };
type FilterRow = { kind: string; status: string; evidence: string };
type CountRow = {
  kind: string;
  count: number;
  newItems: number;
  newPrimaryItems: number;
  newUpdates: number;
  running: number;
  queued: number;
  failed: number;
};
type Position = { maxSequence: number; filterKey: string; revision?: string; after: Pick<Group, 'key' | 'time' | 'observed'> };

function decodeCursor(cursor: string | undefined, filterKey: string): Position | undefined {
  if (!cursor) return undefined;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Number.isSafeInteger(value.maxSequence) &&
      value.maxSequence >= 0 &&
      value.filterKey === filterKey &&
      Number.isFinite(value.after?.observed) &&
      Number.isFinite(value.after?.time) &&
      typeof value.after?.key === 'string'
    )
      return value;
  } catch {
    /* Invalid or outdated cursor. */
  }
  throw invalid('Activity cursor does not match these filters.', 'BAD_REQUEST');
}

function filterOptions(rows: FilterRow[]) {
  const types = new Set(rows.map(row => row.kind));
  const statuses = new Set<string>();
  const evidence = new Set<string>();
  for (const row of rows) {
    const id = `status:${row.status}`;
    if (row.status && (row.kind === 'branch-deleted' || activityFilterLabel(id) !== activityFilterLabel(row.kind))) statuses.add(id);
    if (row.evidence) evidence.add(`evidence:${row.evidence}`);
  }
  return [
    ...Object.keys(labels).filter(kind => kind !== 'branch-deleted' && types.has(kind)),
    ...[...statuses].sort(),
    ...[...evidence].sort(),
  ];
}

// Most groups have one event. Only look up a representative when several match the scope.
const grouped = (selection: string) => `
  SELECT group_stats.*, member.kind, member.status_id AS status, member.evidence_id AS evidence
  FROM (
    SELECT group_key AS key, MAX(time) AS time, MAX(observed) AS observed, SUM(unseen) AS unseen,
      MAX(time)>MAX(CASE WHEN host_id IS NULL THEN time END) AS ci_latest,
      SUM(CASE WHEN host_id IS NULL THEN unseen ELSE 0 END) AS primary_unseen,
      CASE WHEN MAX(host_id) IS NOT NULL THEN MAX(host_id) WHEN COUNT(*) = 1 THEN MAX(event_id) ELSE (
        SELECT candidate.event_id FROM ${selection} candidate WHERE candidate.group_key = source.group_key
        ORDER BY CASE WHEN candidate.kind='branch-deleted' AND candidate.group_key LIKE '["branch",%' THEN 0 ELSE 1 END,
          candidate.observed DESC, candidate.time DESC, candidate.event_id DESC LIMIT 1
      ) END AS representative
    FROM ${selection} source GROUP BY group_key
  ) group_stats JOIN activity_members member ON member.event_id=group_stats.representative`;

export type ActivityFilter = ReturnType<typeof parseActivityFilter>;
const ciFolds = (highlights: ReturnType<typeof activityHighlights>) =>
  new Map([...highlights.values()].flatMap(({ fold }) => (fold ? [[fold.runKey, fold] as const] : [])));
type MemberScope = {
  maxSequence: number;
  scope: string;
  params: SqlValue[];
  loadScope: string;
  loadParams: SqlValue[];
  people: boolean;
  needsRepo: boolean;
  folds?: ReturnType<typeof ciFolds>;
};

/**
 * Member-level WHERE clause shared by the page query and the member lookup.
 */
function memberScope(
  maxSequence: number,
  selected: string[] | undefined,
  needles: string[],
  people: string[],
  highlights?: string[] | { attached: 0 | 1 },
): MemberScope {
  const conditions = ['m.sequence<=?'];
  const params: SqlValue[] = [maxSequence];
  const loadConditions = ['m.sequence<=?'];
  const loadParams: SqlValue[] = [maxSequence];
  if (highlights) {
    if (Array.isArray(highlights)) {
      conditions.push(`m.group_key IN (
        SELECT highlight.group_key FROM json_each(?) ids JOIN activity_members highlight ON highlight.event_id=ids.value)`);
      params.push(JSON.stringify(highlights));
    } else {
      conditions.push('m.group_key IN (SELECT group_key FROM temp_highlight_keys WHERE attached<=?)');
      params.push(highlights.attached);
    }
  }
  if (selected) {
    const repoClause = selected.length ? 'e.repo_id IN (SELECT value FROM json_each(?))' : '0';
    conditions.push(repoClause);
    loadConditions.push(repoClause);
    if (selected.length) {
      const reposJson = JSON.stringify(selected);
      params.push(reposJson);
      loadParams.push(reposJson);
    }
  }
  // A text term of two or more words also matches a person by word starts, as People does.
  const names = nameTerms(needles);
  if (needles.length) {
    const repoName = "json_extract(r.data,'$.name')";
    const match = `instr(m.search_text,?)>0 OR instr(lower(${repoName}),?)>0`;
    const folded = [...new Set(needles.map(foldSearchText))];
    const direct = [...new Set([...needles, ...folded])];
    const placeholders = folded.map(() => '?').join(',');
    // Run Unicode normalization only after the substring lookup misses and only on non-ASCII text.
    const textClause = `(CASE
      WHEN ${direct.map(() => match).join(' OR ')} THEN 1
      WHEN m.search_text GLOB '*[^ -~]*' AND matches_folded(m.search_text,${placeholders}) THEN 1
      WHEN ${repoName} GLOB '*[^ -~]*' AND matches_folded(${repoName},${placeholders}) THEN 1
      ${names.length ? `WHEN matches_name_terms(m.search_text,e.id,e.data,n.data,${names.map(() => '?').join(',')}) THEN 1` : ''}
      ELSE 0 END)`;
    const textParams = [...direct.flatMap(needle => [needle, needle]), ...folded, ...folded, ...names];
    conditions.push(textClause);
    loadConditions.push(textClause);
    params.push(...textParams);
    loadParams.push(...textParams);
  }
  if (people.length) {
    const peopleClause = `matches_people(e.id,e.data,n.data,${people.map(() => '?').join(',')})`;
    conditions.push(peopleClause);
    loadConditions.push(peopleClause);
    params.push(...people);
    loadParams.push(...people);
  }
  return {
    maxSequence,
    scope: conditions.join(' AND '),
    params,
    loadScope: loadConditions.join(' AND '),
    loadParams,
    people: people.length > 0 || names.length > 0,
    needsRepo: needles.length > 0,
  };
}

const attachedRuns = (highlights: ReturnType<typeof activityHighlights>) =>
  [...highlights.values()].flatMap(({ ci }) => ci?.map(run => run.id) ?? []);

type Prep = (sql: string) => import('node:sqlite').StatementSync;

/** Kinds and statuses of the runs shown under other rows, which a CI type or status filter lists as rows. */
function attachedOptions(prep: Prep, member: MemberScope, view: string): FilterRow[] {
  const { sql, params } = matchedScope(member, { type: 'all' }, view);
  return prep(`${sql} SELECT DISTINCT kind,status,NULL AS evidence FROM matched`).all(...params) as FilterRow[];
}

function highlightScope(
  through: number,
  selected: string[] | undefined,
  needles: string[],
  names: string[],
  filter: ActivityFilter,
  highlights: ReturnType<typeof activityHighlights>,
  materialized = false,
) {
  // CI filters and search also list the runs shown under another row, as rows of their own.
  const ciFilter = (filter.type === 'kind' && filter.id === 'build') || filter.type === 'status';
  const includeAttached = ciFilter || needles.length > 0;
  const highlightFilter = materialized
    ? ({ attached: includeAttached ? 1 : 0 } as const)
    : [...highlights.keys(), ...(includeAttached ? attachedRuns(highlights) : [])];
  const scope = memberScope(through, selected, needles, names, highlightFilter);
  if (filter.type === 'all' && !needles.length && !names.length) {
    const folds = ciFolds(highlights);
    if (folds.size) scope.folds = folds;
  }
  if (filter.type === 'kind' && filter.id === 'push') {
    const pushIds = JSON.stringify([...highlights.keys()]);
    scope.scope += ' AND m.event_id IN (SELECT value FROM json_each(?))';
    scope.params.push(pushIds);
    scope.loadScope += ' AND m.event_id IN (SELECT value FROM json_each(?))';
    scope.loadParams.push(pushIds);
  }
  return scope;
}

function matchedScope({ scope, params, people, needsRepo, folds }: MemberScope, filter: ActivityFilter, view: string) {
  const rawKind = filter.type === 'kind';
  const selection = rawKind ? 'kind_scope' : 'scoped';
  const kindScope = rawKind ? ', kind_scope AS (SELECT * FROM scoped WHERE kind=?)' : '';
  const visible = view === 'new' ? 'WHERE unseen>0' : '';
  const match = filter.type === 'status' ? 'WHERE status=?' : filter.type === 'evidence' ? 'WHERE evidence=?' : '';
  const queryParams: SqlValue[] = folds ? [JSON.stringify([...folds.values()]), ...params] : [...params];
  if (rawKind || match) {
    if (filter.type !== 'all') queryParams.push(filter.id);
  }
  const sql = `
      WITH ${
        folds
          ? `linked_ci AS MATERIALIZED (
        SELECT json_extract(value,'$.runKey') AS run_key,json_extract(value,'$.hostKey') AS host_key,
          json_extract(value,'$.hostId') AS host_id FROM json_each(?)
      ),`
          : ''
      } scoped AS (
        SELECT m.event_id,${folds ? 'COALESCE(ci.host_key,m.group_key) AS group_key,m.group_key AS original_key,ci.host_id' : 'm.group_key,NULL AS host_id'},
          m.kind,m.status_id,m.evidence_id,m.observed,m.time,
          CASE WHEN e.seen=0 AND e.imported=0 THEN 1 ELSE 0 END AS unseen
        FROM activity_members m JOIN events e ON e.id=m.event_id${needsRepo ? ' JOIN repositories r ON r.id=e.repo_id' : ''}
        ${people ? 'LEFT JOIN enrichment n ON n.event_id=e.id' : ''}
        ${folds ? 'LEFT JOIN linked_ci ci ON ci.run_key=m.group_key' : ''}
        WHERE ${scope}
      )${kindScope}, visible AS MATERIALIZED (SELECT * FROM (${grouped(selection)}) ${visible}),
      matched AS (SELECT * FROM visible ${match})`;
  return { sql, params: queryParams, selection };
}

/**
 * One statement returns the page of groups (plus one to detect more), per-kind counts and, on the first page, filter choices.
 */
function pageQuery(member: MemberScope, filter: ActivityFilter, view: string, position: Position | undefined, pageSize: number) {
  const { sql: cte, params } = matchedScope(member, filter, view);
  const rawKind = filter.type === 'kind';
  const visible = view === 'new' ? 'WHERE unseen>0' : '';
  const after = position?.after;
  const boundary = after ? 'AND (time, observed, key) < (?, ?, ?)' : '';
  const originalCi = member.folds
    ? `, original_ci AS (
    SELECT event_id,original_key AS group_key,kind,time,observed,unseen,NULL AS host_id FROM scoped WHERE kind='build'
  ), ci_groups AS MATERIALIZED (${grouped('original_ci')})`
    : '';
  const optionsQuery = position
    ? 'NULL'
    : rawKind
      ? `(SELECT json_group_array(json_object('kind',kind,'status',status,'evidence',evidence)) FROM
          (SELECT DISTINCT kind,status,evidence FROM (${grouped('scoped')}) ${visible}))`
      : `(SELECT json_group_array(json_object('kind',kind,'status',status,'evidence',evidence)) FROM
          (SELECT DISTINCT kind,status,evidence FROM visible${member.folds ? ` UNION SELECT kind,status,evidence FROM ci_groups ${visible}` : ''}))`;

  if (after) params.push(after.time, after.observed, after.key);
  params.push(pageSize + 1);
  const sql = `${cte}${originalCi},
      selected_page AS (SELECT * FROM matched WHERE 1 ${boundary} ORDER BY time DESC,observed DESC,key DESC LIMIT ?)
      SELECT
        (SELECT json_group_array(json_object('key',key,'time',time,'observed',observed,'representative',representative,'ciLatest',ci_latest)) FROM selected_page) AS groups,
        (SELECT json_group_array(json_object('kind',kind,'count',count,'newItems',newItems,'newPrimaryItems',newPrimaryItems,'newUpdates',newUpdates,
          'running',running,'queued',queued,'failed',failed))
          FROM (SELECT kind,COUNT(*) AS count,SUM(unseen>0) AS newItems,SUM(primary_unseen>0) AS newPrimaryItems,SUM(unseen) AS newUpdates,
            SUM(unseen>0 AND status='running') AS running,SUM(unseen>0 AND status='queued') AS queued,
            SUM(unseen>0 AND status='failed') AS failed FROM matched GROUP BY kind)) AS counts,
        ${optionsQuery} AS options,
        ${
          member.folds
            ? `(SELECT json_object('newItems',COALESCE(SUM(unseen>0),0),
          'running',COALESCE(SUM(unseen>0 AND status='running'),0),'queued',COALESCE(SUM(unseen>0 AND status='queued'),0),
          'failed',COALESCE(SUM(unseen>0 AND status='failed'),0)) FROM ci_groups)`
            : 'NULL'
        } AS original_ci_counts
    `;
  return { sql, params };
}

/**
 * Loads and hydrates every event in the selected groups, keyed by group.
 */
function loadMembers(
  prep: Prep,
  hydrate: (row: SqlRow) => ActivityEvent,
  { loadScope, loadParams, needsRepo, folds }: MemberScope,
  filter: ActivityFilter,
  keys: string[],
) {
  const rawKind = filter.type === 'kind';
  const groupScope = rawKind ? `${loadScope} AND m.kind=?` : loadScope;
  const rowParams = rawKind && filter.type === 'kind' ? [...loadParams, filter.id] : loadParams;
  const selected = new Set(keys);
  const originalKeys = [...keys, ...[...(folds?.values() ?? [])].filter(fold => selected.has(fold.hostKey)).map(fold => fold.runKey)];
  const raw = keys.length
    ? prep(
        `
      SELECT e.id,e.data,e.seen,e.imported,n.data AS enrichment,m.group_key AS activity_key
      FROM events e LEFT JOIN enrichment n ON n.event_id=e.id
      JOIN activity_members m ON m.event_id=e.id${needsRepo ? ' JOIN repositories r ON r.id=e.repo_id' : ''}
      WHERE ${groupScope} AND m.group_key IN (SELECT value FROM json_each(?))
    `,
      ).all(...rowParams, JSON.stringify(originalKeys))
    : [];
  const members: Map<string, ActivityEvent[]> = new Map();
  for (const row of raw) {
    const original = String(row.activity_key);
    const key = folds?.get(original)?.hostKey ?? original;
    const rows = members.get(key);
    if (rows) rows.push(hydrate(row));
    else members.set(key, [hydrate(row)]);
  }
  return members;
}

function markLatestPrMilestones(prep: Prep, items: ActivityItem[], through: number) {
  let latest: import('node:sqlite').StatementSync | undefined;
  for (const item of items) {
    if (item.kind === 'pr' && item.data?.pullRequestId && item.data.reviewers?.length) {
      latest ??= prep(`SELECT e.id FROM events e JOIN activity_members m ON m.event_id=e.id
        WHERE e.repo_id=? AND json_extract(e.data,'$.kind')='pr' AND CAST(json_extract(e.data,'$.data.pullRequestId') AS TEXT)=?
          AND m.sequence<=? ORDER BY m.time DESC,m.observed DESC,m.event_id DESC LIMIT 1`);
      item.latestPrMilestone = latest.get(item.repoId, String(item.data.pullRequestId), through)?.id === item.id;
    }
  }
}

const PULL_REF = /^refs\/pull\/(\d+)\//;

/**
 * A CI run on refs/pull/N names no branch. Each such run in the page gets the refs of the newest stored event of
 * that pull request, so a reader sees the source branch without the PR being on the same page. Saved events stay as they are.
 */
function attachPullRequests(prep: Prep, groups: Iterable<ActivityEvent[]>) {
  const runs: Map<string, ActivityEvent[]> = new Map();
  for (const events of groups)
    for (const event of events) {
      const id = event.kind === 'build' ? PULL_REF.exec(event.branch ?? '')?.[1] : undefined;
      if (!id) continue;
      const key = JSON.stringify([event.repoId, id]);
      const list = runs.get(key);
      if (list) list.push(event);
      else runs.set(key, [event]);
    }
  if (!runs.size) return;
  const wanted = [...runs.keys()].map(key => JSON.parse(key) as [string, string]);
  const repoIds = [...new Set(wanted.map(([repoId]) => repoId))];
  const ids = [...new Set(wanted.map(([, id]) => id))];
  const rows = prep(
    `SELECT repo_id, CAST(json_extract(data,'$.data.pullRequestId') AS TEXT) AS id,
        COALESCE(json_extract(data,'$.data.sourceRefName'), NULLIF(json_extract(data,'$.branch'),'')) AS source, json_extract(data,'$.data.targetRefName') AS target,
        json_extract(data,'$.data.fork') AS fork, json_extract(data,'$.data.pullRequestCreatedAt') AS created_at
      FROM events WHERE repo_id IN (SELECT value FROM json_each(?)) AND json_extract(data,'$.kind')='pr'
        AND CAST(json_extract(data,'$.data.pullRequestId') AS TEXT) IN (SELECT value FROM json_each(?))
        AND source IS NOT NULL
      ORDER BY julianday(time) DESC, julianday(observed_at) DESC, rowid DESC`,
  ).all(JSON.stringify(repoIds), JSON.stringify(ids));
  const done = new Set();
  for (const row of rows) {
    const key = JSON.stringify([row.repo_id, row.id]);
    const events = runs.get(key);
    if (!events || done.has(key)) continue;
    done.add(key);
    const pullRequest = {
      id: Number(row.id),
      sourceRefName: String(row.source),
      ...(row.target ? { targetRefName: String(row.target) } : {}),
      ...(row.created_at ? { createdAt: String(row.created_at) } : {}),
      ...(row.fork ? { fork: JSON.parse(String(row.fork)) } : {}),
    };
    for (const event of events) event.data = { ...event.data, pullRequest };
  }
}

/** A cached peeled commit applies only to the exact tag object recorded by the push. */
function attachTaggedCommits(prep: Prep, items: ActivityItem[]) {
  let readRef: import('node:sqlite').StatementSync | undefined;
  for (const item of items) {
    const { name, newObjectId, evidence, change } = item.data ?? {};
    if (item.kind !== 'tag' || evidence !== 'push' || change !== 'created' || !name?.startsWith('refs/tags/') || !newObjectId) continue;
    readRef ??= prep(`SELECT json_extract(data,'$.peeledObjectId') AS commit_id FROM entities
      WHERE repo_id=? AND type='ref' AND id=? AND lower(json_extract(data,'$.objectId'))=?`);
    const commit = readRef.get(item.repoId, name, newObjectId.toLowerCase())?.commit_id;
    if (typeof commit === 'string') item.data = { ...item.data, peeledObjectId: commit };
  }
}

/** Resolve boundaries from the cached events even when the corresponding rows are seen, filtered out, or off-page. */
function attachBranchLifetimes(prep: Prep, items: ActivityItem[], maxSequence: number) {
  const wanted = items.flatMap((item, index) => {
    const pushId = Number(item.data?.pushId);
    const sequence = Number.isSafeInteger(pushId) && pushId > 0 ? pushId : null;
    const refs = treeBranchRefs(item).map((ref, position) => [
      index,
      item.repoId,
      ref,
      item.time,
      false,
      sequence,
      position === 0 && item.kind === 'branch-created',
    ]);
    const source = treePullRequestSource(item);
    if (source) refs.push([index, item.repoId, source.ref, source.createdAt, true, null, false]);
    return refs;
  });
  if (!wanted.length) return;
  const boundaries = prep(
    `WITH refs AS (
        SELECT json_extract(value,'$[0]') AS idx, json_extract(value,'$[1]') AS repo,
          json_extract(value,'$[2]') AS ref, julianday(json_extract(value,'$[3]')) AS at,
          json_extract(value,'$[4]') AS pr_source, json_extract(value,'$[5]') AS push_id,
          json_extract(value,'$[6]') AS find_pr_targets
        FROM json_each(?)
      ), wanted AS (
        SELECT idx,repo,ref,at,pr_source,push_id FROM refs
        UNION
        SELECT refs.idx,refs.repo,json_extract(p.data,'$.data.targetRefName'),refs.at,0,refs.push_id
        FROM refs JOIN events p ON p.repo_id=refs.repo AND json_extract(p.data,'$.data.sourceRefName')=refs.ref
        JOIN activity_members pm ON pm.event_id=p.id
        WHERE refs.find_pr_targets AND json_extract(p.data,'$.kind')='pr' AND json_extract(p.data,'$.data.status')='active'
          AND json_extract(p.data,'$.data.targetRefName') GLOB 'refs/heads/*' AND pm.sequence<=?
      ) SELECT idx,ref,pr_source,COALESCE((
        SELECT e.id FROM events e JOIN activity_members m ON m.event_id=e.id
        WHERE e.repo_id=wanted.repo AND json_extract(e.data,'$.data.name')=wanted.ref
          AND json_extract(e.data,'$.kind') IN ('branch-created','branch-deleted')
          AND json_extract(e.data,'$.data.evidence')='push' AND m.sequence<=?
          AND julianday(e.time)<=wanted.at
          AND (julianday(e.time)<wanted.at OR CASE
            WHEN wanted.push_id IS NULL OR json_extract(e.data,'$.data.pushId') IS NULL THEN m.kind='branch-created'
            WHEN m.kind='branch-created' THEN CAST(json_extract(e.data,'$.data.pushId') AS INTEGER)<=wanted.push_id
            ELSE CAST(json_extract(e.data,'$.data.pushId') AS INTEGER)<wanted.push_id END)
        ORDER BY julianday(e.time) DESC, CAST(json_extract(e.data,'$.data.pushId') AS INTEGER) DESC, e.id DESC LIMIT 1
      ),'') AS boundary FROM wanted`,
  ).all(JSON.stringify(wanted), maxSequence, maxSequence);
  for (const { idx, ref, boundary, pr_source } of boundaries) {
    const item = items[Number(idx)];
    if (!item) continue;
    if (pr_source) item.prSourceLifetime = String(boundary);
    else (item.branchLifetimes ??= {})[String(ref)] = String(boundary);
  }
}

type CiCounts = Pick<CountRow, 'newItems' | 'running' | 'queued' | 'failed'>;

function summarizeCounts(countRows: CountRow[], originalCi?: CiCounts) {
  const counts: Record<string, number> = {};
  const newCounts: Record<string, number> = {};
  let newBuildCounts = { running: 0, queued: 0, failed: 0 };
  let total = 0,
    newItems = 0,
    newUpdates = 0;
  for (const row of countRows) {
    counts[row.kind] = row.count;
    newCounts[row.kind] = row.newPrimaryItems;
    if (row.kind === 'build') newBuildCounts = { running: row.running, queued: row.queued, failed: row.failed };
    total += row.count;
    newItems += row.newItems;
    newUpdates += row.newUpdates;
  }
  if (originalCi) {
    newCounts.build = originalCi.newItems;
    newBuildCounts = { running: originalCi.running, queued: originalCi.queued, failed: originalCi.failed };
  }
  return { counts, newCounts, newBuildCounts, total, newItems, newUpdates };
}

function encodeCursor(last: Group | undefined, maxSequence: number, filterKey: string, revision: string | undefined) {
  return last
    ? Buffer.from(
        JSON.stringify({ maxSequence, filterKey, revision, after: { observed: last.observed, time: last.time, key: last.key } }),
      ).toString('base64url')
    : null;
}

export function createActivityQuery(
  db: import('node:sqlite').DatabaseSync,
  hydrate: (row: SqlRow) => ActivityEvent,
  requireRepo: (repoId: string) => unknown,
  contentRevision: () => string,
  {
    repoContentRevision = () => contentRevision(),
    seenRevision = () => 0,
  }: { repoContentRevision?: (repoId: string) => string; seenRevision?: () => number } = {},
) {
  db.function('matches_folded', { deterministic: true, varargs: true }, (text, ...terms) => {
    if (typeof text !== 'string') return 0;
    const folded = foldSearchText(text);
    return Number(terms.some(term => folded.includes(term as string)));
  });
  db.function('matches_people', { deterministic: true, varargs: true }, (id, data, enrichment, ...terms) =>
    Number(matchesPeople(hydrate({ id, data, enrichment }), terms.map(String))),
  );
  // Every name People reads is in the member's search text, so a row whose text lacks a term's words is skipped unread.
  db.function('matches_name_terms', { deterministic: true, varargs: true }, (text, id, data, enrichment, ...terms) => {
    const names = terms.map(String);
    if (typeof text !== 'string' || !mayMatchNames(text, names)) return 0;
    return Number(matchesPeople(hydrate({ id, data, enrichment }), names));
  });
  function readScope({ repoIds, activityFilter = '', search = '', people = '' }: ActivityRequest) {
    if (typeof search !== 'string' || typeof people !== 'string' || typeof activityFilter !== 'string') {
      throw invalid('Invalid activity filter.', 'BAD_REQUEST');
    }
    if (search.length > 300) {
      throw invalid('Enter up to 300 characters in Activity search.', 'BAD_REQUEST');
    }
    const selected = repoIds ? [...new Set(repoIds)].sort() : undefined;
    selected?.forEach(requireRepo);
    const filter = parseActivityFilter(activityFilter);
    const needles = parseSearchTerms(search);
    const names = peopleNames(people);
    if (!names) throw invalid(PEOPLE_LIMIT_MESSAGE, 'BAD_REQUEST');
    return { selected, filter, needles, names };
  }

  const statements = new Map<string, import('node:sqlite').StatementSync>();
  const prep: Prep = sql => {
    const cached = statements.get(sql);
    if (cached) return cached;
    if (statements.size >= 64) statements.delete(statements.keys().next().value ?? '');
    const stmt = db.prepare(sql);
    statements.set(sql, stmt);
    return stmt;
  };
  const maxSeqStmt = prep('SELECT COALESCE(MAX(sequence),0) AS id FROM activity_members');
  const index = createHighlightIndex(db, prep, hydrate, { contentRevision, repoContentRevision, seenRevision });
  const stampCache = new WeakMap<ReturnType<typeof activityHighlights>, { plain?: string; folded?: string }>();

  function pageRevision(
    highlights: ReturnType<typeof activityHighlights>,
    filtered: boolean,
    activityFilter: string,
    folds: MemberScope['folds'],
  ) {
    // Late inserts are pinned out. A label or rewrite change to an existing row may invalidate the window.
    let stamps = stampCache.get(highlights);
    if (!stamps) stampCache.set(highlights, (stamps = {}));
    const slot = folds ? 'folded' : 'plain';
    const stamp =
      stamps[slot] ??
      (stamps[slot] = createHash('sha256')
        // Sorted: the latest and historical projections insert the same highlights in different orders.
        .update(JSON.stringify([[...highlights.keys()].sort(), [...(folds?.values() ?? [])].map(fold => JSON.stringify(fold)).sort()]))
        .digest('base64url'));
    // Read state never moves a group in the order, so marking rows seen keeps the cursor of every view valid.
    return `highlights:${stamp}:${filtered || activityFilter ? contentRevision() : ''}`;
  }

  function materializePage(
    member: MemberScope,
    filter: ActivityFilter,
    selectedGroups: Group[],
    highlights: ReturnType<typeof activityHighlights>,
  ) {
    const members = loadMembers(
      prep,
      hydrate,
      member,
      filter,
      selectedGroups.map(group => group.key),
    );
    attachPullRequests(prep, members.values());
    const items = selectedGroups.flatMap(group => {
      const item = projectActivity(group.key, members.get(group.key) || [], group.representative);
      if (!item) return [];
      if (group.ciLatest) item.ciUpdateTime = group.time;
      return item;
    });
    attachHighlights(items, highlights);
    return items;
  }

  function readPageRow(
    member: MemberScope,
    filter: ActivityFilter,
    view: string,
    position: Position | undefined,
    pageSize: number,
    useFastPath: boolean,
    selected: string[] | undefined,
  ) {
    if (useFastPath) {
      return index.queryFastPage(selected, view, Boolean(member.folds?.size), position?.after, pageSize, !position);
    }
    const query = pageQuery(member, filter, view, position, pageSize);
    return prep(query.sql).get(...query.params);
  }

  function queryActivity({
    repoIds,
    view = 'all',
    activityFilter = '',
    search = '',
    people = '',
    limit = 50,
    cursor,
  }: ActivityRequest = {}): ActivityPage {
    const pageSize = Math.max(1, Math.min(Number(limit) || 50, 200));
    const { selected, filter, needles, names } = readScope({ repoIds, activityFilter, search, people });
    const filterKey = JSON.stringify({ selected, view, filter, search: needles, people: names });
    const position = decodeCursor(cursor, filterKey);
    const maxSequence = position?.maxSequence ?? Number(maxSeqStmt.get()?.id);
    const { highlights, isLatest, repos } = index.readHighlights(maxSequence, selected);
    const useFastPath = isLatest && filter.type === 'all' && !needles.length && !names.length;
    if (isLatest) index.ensureMaterialized(repos, maxSequence);
    const member = highlightScope(maxSequence, selected, needles, names, filter, highlights, isLatest);
    const revision = pageRevision(highlights, Boolean(needles.length || names.length), activityFilter, member.folds);
    if (position && position.revision !== revision) {
      throw conflict('Activity changed while loading results. Try again.', 'ACTIVITY_CHANGED');
    }
    const page = readPageRow(member, filter, view, position, pageSize, useFastPath, selected);
    const groups = JSON.parse(String(page?.groups)) as Group[];
    const countRows = JSON.parse(String(page?.counts)) as CountRow[];
    const runs = page?.options && !needles.length ? attachedRuns(highlights) : [];
    const attached = runs.length ? attachedOptions(prep, memberScope(maxSequence, selected, [], names, runs), view) : [];
    const options =
      typeof page?.options === 'string' ? filterOptions([...(JSON.parse(page.options) as FilterRow[]), ...attached]) : undefined;
    const selectedGroups = groups.slice(0, pageSize);
    const items = materializePage(member, filter, selectedGroups, highlights);
    markLatestPrMilestones(prep, items, maxSequence);
    attachTaggedCommits(prep, items);
    attachBranchLifetimes(prep, items, maxSequence);
    const counts = summarizeCounts(
      countRows,
      typeof page?.original_ci_counts === 'string' ? (JSON.parse(page.original_ci_counts) as CiCounts) : undefined,
    );
    const nextCursor = groups.length > pageSize ? encodeCursor(selectedGroups.at(-1), maxSequence, filterKey, revision) : null;
    return { items, nextCursor, ...counts, filterOptions: options, asOf: maxSequence };
  }
  // `through` is the snapshot a page was read at, so updates recorded after the user saw the page stay unread.
  queryActivity.unseenIds = (input: ActivityRequest & { through?: number | undefined }) => {
    const { selected, filter, needles, names } = readScope(input);
    const latest = Number(maxSeqStmt.get()?.id);
    const maxSequence = input.through === undefined ? latest : Math.min(input.through, latest);
    const { highlights, isLatest, repos } = index.readHighlights(maxSequence, selected);
    if (isLatest) index.ensureMaterialized(repos, maxSequence);
    const { sql, params, selection } = matchedScope(
      highlightScope(maxSequence, selected, needles, names, filter, highlights, isLatest),
      filter,
      'new',
    );
    return prep(
      `${sql} SELECT source.event_id FROM ${selection} source
      JOIN matched ON matched.key=source.group_key WHERE source.unseen>0`,
    )
      .all(...params)
      .map(row => String(row.event_id));
  };
  queryActivity.notifySeen = index.notifySeen;
  return queryActivity;
}
