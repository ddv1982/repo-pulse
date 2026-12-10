import type { DatabaseSync, SQLInputValue as SqlValue, StatementSync } from 'node:sqlite';
import { activityHighlights } from './activity-highlights.ts';
import type { ActivityEvent } from '../src/activity.ts';
import type { SqlRow } from './store-records.ts';

export type HighlightsMap = ReturnType<typeof activityHighlights>;
export type Prep = (sql: string) => StatementSync;

// Most groups have one event. Only look up a representative when several match the scope.
export const grouped = (selection: string) => `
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

const GROUPED_REPO = grouped('scoped');

const GROUPED_CI = `
  SELECT group_stats.*, member.kind, member.status_id AS status, member.evidence_id AS evidence
  FROM (
    SELECT group_key AS key, MAX(time) AS time, MAX(observed) AS observed, SUM(unseen) AS unseen,
      CASE WHEN COUNT(*) = 1 THEN MAX(event_id) ELSE (
        SELECT candidate.event_id FROM original_ci candidate WHERE candidate.group_key = source.group_key
        ORDER BY candidate.observed DESC, candidate.time DESC, candidate.event_id DESC LIMIT 1
      ) END AS representative
    FROM original_ci source GROUP BY group_key
  ) group_stats JOIN activity_members member ON member.event_id=group_stats.representative`;

/**
 * Per-repository highlight cache and in-memory SQLite temp-table materialization for unfiltered Activity pages.
 * Highlights never cross repositories, so a sync update to one repository recomputes only that repository, and
 * seen-state acknowledgements patch only the affected group rows in place.
 */
export function createHighlightIndex(
  db: DatabaseSync,
  prep: Prep,
  hydrate: (row: SqlRow) => ActivityEvent,
  revisions: {
    contentRevision: () => string;
    repoContentRevision: (repoId: string) => string;
    seenRevision: () => number;
  },
  /** Measurement only (scripts/measure-activity.ts): leaves the fast-path tables empty, as deleting the fast path would. */
  slowPath = false,
) {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS temp_activity_groups (
      repo_id TEXT NOT NULL,
      group_key TEXT NOT NULL PRIMARY KEY,
      time REAL NOT NULL,
      observed REAL NOT NULL,
      unseen INTEGER NOT NULL,
      ci_latest INTEGER NOT NULL,
      primary_unseen INTEGER NOT NULL,
      representative TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      evidence TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS temp_activity_groups_order ON temp_activity_groups(time DESC, observed DESC, group_key DESC);
    CREATE INDEX IF NOT EXISTS temp_activity_groups_repo ON temp_activity_groups(repo_id);
    CREATE TEMP TABLE IF NOT EXISTS temp_ci_groups (
      repo_id TEXT NOT NULL,
      group_key TEXT NOT NULL PRIMARY KEY,
      unseen INTEGER NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      evidence TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS temp_ci_groups_repo ON temp_ci_groups(repo_id);
    CREATE TEMP TABLE IF NOT EXISTS temp_activity_folds (
      repo_id TEXT NOT NULL,
      run_key TEXT NOT NULL PRIMARY KEY,
      host_key TEXT NOT NULL,
      host_id TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS temp_activity_folds_repo ON temp_activity_folds(repo_id);
    CREATE INDEX IF NOT EXISTS temp_activity_folds_host ON temp_activity_folds(host_key);
    CREATE TEMP TABLE IF NOT EXISTS temp_highlight_keys (
      repo_id TEXT NOT NULL,
      group_key TEXT NOT NULL,
      attached INTEGER NOT NULL,
      PRIMARY KEY (repo_id, group_key, attached)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS temp_highlight_keys_lookup ON temp_highlight_keys(attached, group_key);
  `);

  const repoCache = new Map<string, { rev: string; highlights: HighlightsMap }>();
  const materialized = new Map<string, string>();
  const mergedCache = new Map<string, HighlightsMap>();
  const historicalCache = new Map<string, HighlightsMap>();
  let historicalRev: string | undefined;
  let materializedSeq = -1;
  let materializedSeenRev = -1;

  const allRepoIdsStmt = prep('SELECT id FROM repositories');
  const maxSeqStmt = prep('SELECT COALESCE(MAX(sequence),0) AS id FROM activity_members');
  const delGroups = prep('DELETE FROM temp_activity_groups WHERE repo_id=?');
  const delCi = prep('DELETE FROM temp_ci_groups WHERE repo_id=?');
  const delFolds = prep('DELETE FROM temp_activity_folds WHERE repo_id=?');
  const delKeys = prep('DELETE FROM temp_highlight_keys WHERE repo_id=?');
  const clearGroups = prep('DELETE FROM temp_activity_groups');
  const clearCi = prep('DELETE FROM temp_ci_groups');
  const clearFolds = prep('DELETE FROM temp_activity_folds');
  const clearKeys = prep('DELETE FROM temp_highlight_keys');
  const insFold = prep('INSERT OR REPLACE INTO temp_activity_folds(repo_id,run_key,host_key,host_id) VALUES(?,?,?,?)');
  const insKeys = prep(`
    INSERT OR IGNORE INTO temp_highlight_keys(repo_id,group_key,attached)
    SELECT ?, m.group_key, ?
    FROM json_each(?) ids JOIN activity_members m ON m.event_id=ids.value`);

  const insGroupsPlain = prep(`
    WITH scoped AS (
      SELECT m.event_id, m.group_key, NULL AS host_id, m.kind, m.status_id, m.evidence_id, m.observed, m.time,
        CASE WHEN e.seen=0 AND e.imported=0 THEN 1 ELSE 0 END AS unseen
      FROM activity_members m JOIN events e ON e.id=m.event_id
      WHERE m.sequence<=? AND e.repo_id=? AND m.group_key IN (
        SELECT highlight.group_key FROM json_each(?) ids JOIN activity_members highlight ON highlight.event_id=ids.value
      )
    )
    INSERT OR REPLACE INTO temp_activity_groups(repo_id,group_key,time,observed,unseen,ci_latest,primary_unseen,representative,kind,status,evidence)
    SELECT ?, key, time, observed, unseen, ci_latest, primary_unseen, representative, kind, status, evidence
    FROM (${GROUPED_REPO})`);

  const insGroupsFolded = prep(`
    WITH linked_ci AS MATERIALIZED (
      SELECT run_key, host_key, host_id FROM temp_activity_folds WHERE repo_id=?
    ), scoped AS (
      SELECT m.event_id, COALESCE(ci.host_key, m.group_key) AS group_key, m.group_key AS original_key, ci.host_id,
        m.kind, m.status_id, m.evidence_id, m.observed, m.time,
        CASE WHEN e.seen=0 AND e.imported=0 THEN 1 ELSE 0 END AS unseen
      FROM activity_members m JOIN events e ON e.id=m.event_id
      LEFT JOIN linked_ci ci ON ci.run_key=m.group_key
      WHERE m.sequence<=? AND e.repo_id=? AND m.group_key IN (
        SELECT highlight.group_key FROM json_each(?) ids JOIN activity_members highlight ON highlight.event_id=ids.value
      )
    )
    INSERT OR REPLACE INTO temp_activity_groups(repo_id,group_key,time,observed,unseen,ci_latest,primary_unseen,representative,kind,status,evidence)
    SELECT ?, key, time, observed, unseen, ci_latest, primary_unseen, representative, kind, status, evidence
    FROM (${GROUPED_REPO})`);

  const insCiGroups = prep(`
    WITH original_ci AS (
      SELECT m.event_id, m.group_key, m.kind, m.time, m.observed,
        CASE WHEN e.seen=0 AND e.imported=0 THEN 1 ELSE 0 END AS unseen
      FROM activity_members m JOIN events e ON e.id=m.event_id
      WHERE m.sequence<=? AND e.repo_id=? AND m.kind='build' AND m.group_key IN (
        SELECT highlight.group_key FROM json_each(?) ids JOIN activity_members highlight ON highlight.event_id=ids.value
      )
    )
    INSERT OR REPLACE INTO temp_ci_groups(repo_id,group_key,unseen,kind,status,evidence)
    SELECT ?, key, unseen, kind, status, evidence FROM (${GROUPED_CI})`);

  function clearMaterialized() {
    clearGroups.run();
    clearCi.run();
    clearFolds.run();
    clearKeys.run();
    materialized.clear();
    materializedSeq = -1;
    materializedSeenRev = -1;
  }

  function materializeRepo(repoId: string, rev: string, highlights: HighlightsMap, seq: number) {
    delGroups.run(repoId);
    delCi.run(repoId);
    delFolds.run(repoId);
    delKeys.run(repoId);
    if (highlights.size) {
      const idsJson = JSON.stringify([...highlights.keys()]);
      insKeys.run(repoId, 0, idsJson);
      const attachedIds: string[] = [];
      let hasFolds = false;
      for (const { fold, ci } of highlights.values()) {
        if (ci) for (const run of ci) attachedIds.push(run.id);
        if (!fold || slowPath) continue;
        hasFolds = true;
        insFold.run(repoId, fold.runKey, fold.hostKey, fold.hostId);
      }
      if (attachedIds.length) insKeys.run(repoId, 1, JSON.stringify(attachedIds));
      if (slowPath) {
        // Only the highlight keys, which the slow path reads.
      } else if (hasFolds) insGroupsFolded.run(repoId, seq, repoId, idsJson, repoId);
      else insGroupsPlain.run(seq, repoId, idsJson, repoId);
      // A selection with a fold anywhere reads every selected repository's CI groups, folded or not.
      if (!slowPath) insCiGroups.run(seq, repoId, idsJson, repoId);
    }
    materialized.set(repoId, rev);
  }

  function repoHighlights(repoId: string, latestSeq: number) {
    const rev = revisions.repoContentRevision(repoId);
    const cached = repoCache.get(repoId);
    if (cached && cached.rev === rev) return cached;
    const highlights = activityHighlights(db, hydrate, latestSeq, [repoId]);
    const entry = { rev, highlights };
    repoCache.set(repoId, entry);
    return entry;
  }

  function pruneRepos(existing: Set<string>) {
    for (const id of repoCache.keys()) if (!existing.has(id)) repoCache.delete(id);
    for (const id of materialized.keys()) {
      if (existing.has(id)) continue;
      delGroups.run(id);
      delCi.run(id);
      delFolds.run(id);
      delKeys.run(id);
      materialized.delete(id);
    }
  }

  function readHighlights(
    through: number,
    selected: string[] | undefined,
  ): { highlights: HighlightsMap; isLatest: boolean; repos: string[] } {
    const latestSeq = Number(maxSeqStmt.get()?.id);
    const allRepos = allRepoIdsStmt.all().map(row => String(row.id));
    const existing = new Set(allRepos);
    pruneRepos(existing);
    const repos = selected ?? allRepos;
    if (through < latestSeq) {
      const rev = revisions.contentRevision();
      if (historicalRev !== rev) {
        historicalRev = rev;
        historicalCache.clear();
      }
      const key = JSON.stringify([through, selected]);
      const cached = historicalCache.get(key);
      if (cached) return { highlights: cached, isLatest: false, repos };
      const projection = activityHighlights(db, hydrate, through, selected);
      if (historicalCache.size >= 4) historicalCache.delete(historicalCache.keys().next().value ?? '');
      historicalCache.set(key, projection);
      return { highlights: projection, isLatest: false, repos };
    }
    const perRepo = repos.map(id => [id, repoHighlights(id, latestSeq)] as const);
    if (perRepo.length === 1 && perRepo[0]) {
      return { highlights: perRepo[0][1].highlights, isLatest: true, repos };
    }
    const mergedKey = JSON.stringify([through, perRepo.map(([id, entry]) => `${id}@${entry.rev}`)]);
    const cachedMerged = mergedCache.get(mergedKey);
    if (cachedMerged) return { highlights: cachedMerged, isLatest: true, repos };
    const merged: HighlightsMap = new Map();
    for (const [, entry] of perRepo) for (const [id, value] of entry.highlights) merged.set(id, value);
    if (mergedCache.size >= 8) mergedCache.delete(mergedCache.keys().next().value ?? '');
    mergedCache.set(mergedKey, merged);
    return { highlights: merged, isLatest: true, repos };
  }

  function ensureMaterialized(repos: string[], seq: number) {
    const seenRev = revisions.seenRevision();
    if (!slowPath && materialized.size && materializedSeenRev !== seenRev) clearMaterialized();
    for (const repoId of repos) {
      const entry = repoHighlights(repoId, seq);
      if (materialized.get(repoId) !== entry.rev) materializeRepo(repoId, entry.rev, entry.highlights, seq);
    }
    materializedSeq = seq;
    materializedSeenRev = seenRev;
  }

  const touchedKeysStmt = prep(`
    SELECT DISTINCT m.group_key AS original_key, COALESCE(f.host_key, m.group_key) AS host_key
    FROM json_each(?) ids
    JOIN activity_members m ON m.event_id=ids.value
    LEFT JOIN temp_activity_folds f ON f.run_key=m.group_key`);

  const updateGroupSeenStmt = prep(`
    UPDATE temp_activity_groups SET
      unseen = (
        SELECT COALESCE(SUM(CASE WHEN e.seen=0 AND e.imported=0 THEN 1 ELSE 0 END), 0)
        FROM activity_members m JOIN events e ON e.id=m.event_id
        WHERE m.sequence<=? AND (m.group_key=temp_activity_groups.group_key
          OR m.group_key IN (SELECT run_key FROM temp_activity_folds WHERE host_key=temp_activity_groups.group_key))
      ),
      primary_unseen = (
        SELECT COALESCE(SUM(CASE WHEN e.seen=0 AND e.imported=0 THEN 1 ELSE 0 END), 0)
        FROM activity_members m JOIN events e ON e.id=m.event_id
        WHERE m.sequence<=? AND m.group_key=temp_activity_groups.group_key
      )
    WHERE group_key=?`);

  const updateCiSeenStmt = prep(`
    UPDATE temp_ci_groups SET
      unseen = (
        SELECT COALESCE(SUM(CASE WHEN e.seen=0 AND e.imported=0 THEN 1 ELSE 0 END), 0)
        FROM activity_members m JOIN events e ON e.id=m.event_id
        WHERE m.sequence<=? AND m.group_key=temp_ci_groups.group_key
      )
    WHERE group_key=?`);

  function notifySeen(changedIds: string[]) {
    if (slowPath || !materialized.size || materializedSeq < 0 || !changedIds.length) return;
    const rows = touchedKeysStmt.all(JSON.stringify(changedIds)) as { original_key: string; host_key: string }[];
    const hosts = new Set<string>();
    const originals = new Set<string>();
    for (const row of rows) {
      hosts.add(row.host_key);
      originals.add(row.original_key);
    }
    for (const key of hosts) updateGroupSeenStmt.run(materializedSeq, materializedSeq, key);
    for (const key of originals) updateCiSeenStmt.run(materializedSeq, key);
    materializedSeenRev = revisions.seenRevision();
  }

  function queryFastPage(
    selected: string[] | undefined,
    view: string,
    hasFolds: boolean,
    after: { time: number; observed: number; key: string } | undefined,
    pageSize: number,
    includeOptions: boolean,
  ) {
    const params: SqlValue[] = [];
    const conditions: string[] = [];
    if (selected) {
      if (!selected.length) conditions.push('0');
      else {
        conditions.push('repo_id IN (SELECT value FROM json_each(?))');
        params.push(JSON.stringify(selected));
      }
    }
    const ciRepoClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const ciParams = [...params];
    if (view === 'new') conditions.push('unseen>0');
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const boundary = after ? 'AND (time, observed, group_key) < (?, ?, ?)' : '';
    const ciVisible = view === 'new' ? 'WHERE unseen>0' : '';
    const ciCte = hasFolds ? `, ci_scope AS MATERIALIZED (SELECT * FROM temp_ci_groups ${ciRepoClause})` : '';
    const optionsQuery = !includeOptions
      ? 'NULL'
      : `(SELECT json_group_array(json_object('kind',kind,'status',status,'evidence',evidence)) FROM
          (SELECT DISTINCT kind,status,evidence FROM visible${hasFolds ? ` UNION SELECT kind,status,evidence FROM ci_scope ${ciVisible}` : ''}))`;
    const ciCountsQuery = hasFolds
      ? `(SELECT json_object('newItems',COALESCE(SUM(unseen>0),0),
          'running',COALESCE(SUM(unseen>0 AND status='running'),0),'queued',COALESCE(SUM(unseen>0 AND status='queued'),0),
          'failed',COALESCE(SUM(unseen>0 AND status='failed'),0)) FROM ci_scope)`
      : 'NULL';
    const sql = `
      WITH visible AS (
        SELECT group_key, time, observed, unseen, ci_latest, primary_unseen, representative, kind, status, evidence
        FROM temp_activity_groups ${whereClause}
      )${ciCte},
      selected_page AS (
        SELECT group_key AS key, time, observed, representative, ci_latest
        FROM visible WHERE 1 ${boundary} ORDER BY time DESC, observed DESC, group_key DESC LIMIT ?
      )
      SELECT
        (SELECT json_group_array(json_object('key',key,'time',time,'observed',observed,'representative',representative,'ciLatest',ci_latest)) FROM selected_page) AS groups,
        (SELECT json_group_array(json_object('kind',kind,'count',count,'newItems',newItems,'newPrimaryItems',newPrimaryItems,'newUpdates',newUpdates,
          'running',running,'queued',queued,'failed',failed))
          FROM (SELECT kind,COUNT(*) AS count,SUM(unseen>0) AS newItems,SUM(primary_unseen>0) AS newPrimaryItems,SUM(unseen) AS newUpdates,
            SUM(unseen>0 AND status='running') AS running,SUM(unseen>0 AND status='queued') AS queued,
            SUM(unseen>0 AND status='failed') AS failed FROM visible GROUP BY kind)) AS counts,
        ${optionsQuery} AS options,
        ${ciCountsQuery} AS original_ci_counts`;
    const fullParams: SqlValue[] = [...params, ...(hasFolds ? ciParams : [])];
    if (after) fullParams.push(after.time, after.observed, after.key);
    fullParams.push(pageSize + 1);
    return prep(sql).get(...fullParams);
  }

  return { readHighlights, ensureMaterialized, notifySeen, queryFastPage };
}
