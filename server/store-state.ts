import { readActivityRevision, readAnyJob, readEntity, readJob, readRepository, readSetting, readStream } from './store-records.ts';
import type { Repository, StreamState } from '../src/contract.ts';
import type { AppSettingKey, Entity, EntityData, EntityType, Job, JobType, JobOf, Settings, SettingKey } from './store-records.ts';
import type { Followup } from './checkout-branches.ts';
import type { Observation } from './checkout-observations.ts';
import type { StoreDb } from './store-db.ts';
import { invalid, notFound } from './errors.ts';

/** The prefixes of the settings keys a repository owns. Each key is `<prefix>:<repo ID>` or `<prefix>:<repo ID>:<part>`. */
const REPO_SETTING_PREFIXES = ['baseline', 'checkout', 'checkout-followup'] as const;
type RepoSettingPrefix = (typeof REPO_SETTING_PREFIXES)[number];
const repoKey =
  <P extends RepoSettingPrefix>(prefix: P) =>
  (repoId: string) =>
    `${prefix}:${repoId}` as const;
const repoPartKey =
  <P extends RepoSettingPrefix>(prefix: P) =>
  (repoId: string, part: string) =>
    `${prefix}:${repoId}:${part}` as const;

/**
 * Every settings key a repository owns is built here from a prefix in REPO_SETTING_PREFIXES, and removing the
 * repository deletes every key with those prefixes, so no key outlives its repository.
 */
export const repoSettingKeys = {
  /** When the first sync of the repository started; the first window and history imports count back from it. */
  baseline: repoKey('baseline'),
  /** The checkout observation for one linked checkout identity. */
  checkout: repoPartKey('checkout'),
  /** The checkout observation older versions kept under one key per repository. Read only. */
  legacyCheckout: repoKey('checkout'),
  /** The saved PR branch follow-up plan. */
  followup: repoKey('checkout-followup'),
};

type JobQuery = { repoId?: string; status?: string; dueBefore?: string };
type JobFilter = JobQuery & { type?: JobType };

/**
 * The state rows around events: repositories, sync streams, entities, jobs, and settings, including the activity and
 * CI-seen revision counters kept in `settings`. None of these writes opens a transaction; the facade owns them.
 */
export function createStoreState({ q }: StoreDb) {
  // `settings.data` is a TEXT column, so the incremented counter reads back as a string.
  const activityRevision = () => {
    const row = q("SELECT data FROM settings WHERE key='activityRevision'").get();
    return row ? readActivityRevision(row.data) : '0';
  };
  const bump = (key: 'activityRevision' | 'contentRevision') =>
    q(`INSERT INTO settings(key,data) VALUES(?,'1') ON CONFLICT(key) DO UPDATE SET data=CAST(data AS INTEGER)+1`).run(key);
  // `activityRevision` tells the browser to read Activity again. `contentRevision` moves only when what rows say or
  // which rows exist changes, so seen state alone keeps the Highlights projection and filtered cursors.
  const contentRevision = () => String(q("SELECT data FROM settings WHERE key='contentRevision'").get()?.data ?? '0');
  let resetGen = 0;
  let seenGen = 0;
  const repoRevs = new Map<string, number>();
  const bumpActivity = (repoIds?: string | Iterable<string>) => {
    bump('activityRevision');
    bump('contentRevision');
    if (typeof repoIds === 'string') {
      repoRevs.set(repoIds, (repoRevs.get(repoIds) ?? 0) + 1);
    } else if (repoIds) {
      for (const id of repoIds) repoRevs.set(id, (repoRevs.get(id) ?? 0) + 1);
    } else {
      resetGen++;
      repoRevs.clear();
    }
  };
  const repoContentRevision = (repoId: string) => `${resetGen}:${repoRevs.get(repoId) ?? 0}`;
  const seenRevision = () => seenGen;
  const bumpSeen = () => {
    seenGen++;
    bump('activityRevision');
  };

  function readKey<K extends SettingKey>(key: K): Settings[K] | undefined {
    const row = q('SELECT data FROM settings WHERE key=?').get(key);
    return row ? readSetting(key, row.data) : undefined;
  }
  function writeKey<K extends SettingKey>(key: K, value: Settings[K]) {
    q('INSERT INTO settings(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data').run(key, JSON.stringify(value));
  }
  /** An app setting. Per-repository values have their own accessors below. */
  function getSetting<K extends AppSettingKey>(key: K): Settings[K] | undefined;
  function getSetting<K extends AppSettingKey, F>(key: K, fallback: F): Settings[K] | F;
  function getSetting<K extends AppSettingKey, F>(key: K, fallback?: F): Settings[K] | F | undefined {
    const value = readKey(key);
    return value === undefined ? fallback : value;
  }
  const setSetting = <K extends AppSettingKey>(key: K, value: Settings[K]) => writeKey(key, value);

  /**
   * Writes a per-repository key only while the repository is watched. A sync page or checkout Check that finishes after
   * the repository was removed would otherwise leave a key behind that a re-added repository could read.
   */
  function writeRepoKey<K extends SettingKey>(repoId: string, key: K, value: Settings[K]) {
    if (q('SELECT 1 FROM repositories WHERE id=?').get(repoId)) writeKey(key, value);
  }
  const getBaseline = (repoId: string) => readKey(repoSettingKeys.baseline(repoId));
  const setBaseline = (repoId: string, at: string) => writeRepoKey(repoId, repoSettingKeys.baseline(repoId), at);
  /** Deletes the baseline of every repository. */
  const clearBaselines = () => q("DELETE FROM settings WHERE key LIKE 'baseline:%'").run();
  /** The observation saved for this checkout identity, also from the key older versions used. */
  function getCheckoutObservation(repoId: string, identity: string): Observation | undefined {
    const saved = readKey(repoSettingKeys.checkout(repoId, identity)) ?? readKey(repoSettingKeys.legacyCheckout(repoId));
    return saved?.identity === identity ? saved : undefined;
  }
  const saveCheckoutObservation = (repoId: string, observation: Observation) =>
    writeRepoKey(repoId, repoSettingKeys.checkout(repoId, observation.identity), observation);
  const getCheckoutFollowup = (repoId: string) => readKey(repoSettingKeys.followup(repoId));
  const saveCheckoutFollowup = (repoId: string, followup: Followup) => writeRepoKey(repoId, repoSettingKeys.followup(repoId), followup);
  /** Deletes every settings key the repository owns. */
  function deleteRepoSettings(repoId: string) {
    const exact = q('DELETE FROM settings WHERE key=?');
    const parts = q('DELETE FROM settings WHERE substr(key,1,length(?))=?');
    for (const prefix of REPO_SETTING_PREFIXES) exact.run(`${prefix}:${repoId}`);
    // Only checkout observations carry a suffix (the checkout identity). Baseline and follow-up keys are exact, so
    // removing `one` keeps the keys of a repository with the ID `one:two`.
    parts.run(`checkout:${repoId}:`, `checkout:${repoId}:`);
  }
  const compactPending = () => Boolean(q("SELECT 1 FROM settings WHERE key='compactPending'").get());
  const requestCompact = () => q("INSERT OR REPLACE INTO settings(key,data) VALUES('compactPending','true')").run();
  const clearCompact = () => q("DELETE FROM settings WHERE key='compactPending'").run();

  const listRepos = () => q('SELECT id,data FROM repositories ORDER BY rowid').all().map(readRepository);
  /** The stored repository, or undefined. */
  const findRepo = (id: string) => {
    const row = q('SELECT id,data FROM repositories WHERE id=?').get(id);
    return row && readRepository(row);
  };
  const requireRepo = (id: string) => {
    const repo = findRepo(id);
    if (!repo) throw notFound('Repository is not watched.', 'NOT_FOUND');
    return repo;
  };
  const writeRepo = (repo: Repository) =>
    q('INSERT INTO repositories(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(repo.id, JSON.stringify(repo));
  const deleteRepo = (id: string) => q('DELETE FROM repositories WHERE id=?').run(id);

  function saveStream(state: StreamState) {
    requireRepo(state.repoId);
    q('INSERT INTO streams(repo_id,stream,data) VALUES(?,?,?) ON CONFLICT(repo_id,stream) DO UPDATE SET data=excluded.data').run(
      state.repoId,
      state.stream,
      JSON.stringify(state),
    );
  }
  const getStreams = () => q('SELECT repo_id,stream,data FROM streams').all().map(readStream);

  function saveEntities(repoId: string, entities: Entity[]) {
    const upsert = q(
      'INSERT INTO entities(repo_id,type,id,data) VALUES(?,?,?,?) ON CONFLICT(repo_id,type,id) DO UPDATE SET data=excluded.data',
    );
    const peeled = q(`SELECT lower(json_extract(data,'$.objectId')) AS object_id,lower(json_extract(data,'$.peeledObjectId')) AS commit_id
      FROM entities WHERE repo_id=? AND type='ref' AND id=?`);
    // Highlights link a failed tag run through a ref's peeled commit for its exact tag object, so a change to either
    // must refresh them.
    const text = (value: unknown) => (typeof value === 'string' ? value.toLowerCase() : '');
    const peel = (objectId: unknown, commit: unknown) =>
      typeof commit === 'string' ? JSON.stringify([text(objectId), text(commit)]) : null;
    let repeel = false;
    for (const entity of entities) {
      if (entity.type === 'ref') {
        const before = peeled.get(repoId, String(entity.id));
        const data = entity.data as { objectId?: string; peeledObjectId?: string };
        repeel ||= peel(before?.object_id, before?.commit_id) !== peel(data.objectId, data.peeledObjectId);
      }
      upsert.run(repoId, entity.type, String(entity.id), JSON.stringify(entity.data));
    }
    if (repeel) bumpActivity(repoId);
  }
  function getEntity<T extends EntityType>(repoId: string, type: T, id: string | number): EntityData[T] | undefined {
    const row = q('SELECT repo_id,id,data FROM entities WHERE repo_id=? AND type=? AND id=?').get(repoId, type, String(id));
    return row && readEntity(type, row);
  }
  const listEntities = <T extends EntityType>(repoId: string, type: T) =>
    q('SELECT repo_id,id,data FROM entities WHERE repo_id=? AND type=?')
      .all(repoId, type)
      .map(row => ({ id: String(row.id), data: readEntity(type, row) }));

  function saveJob(job: Job) {
    requireRepo(job.repoId);
    if (typeof job.id !== 'string' || !job.id || typeof job.type !== 'string' || !job.type) throw invalid('Job ID and type are required.');
    q(`INSERT INTO jobs(id,repo_id,type,next_at,data) VALUES(?,?,?,?,?) ON CONFLICT(id)
       DO UPDATE SET repo_id=excluded.repo_id,type=excluded.type,next_at=excluded.next_at,data=excluded.data`).run(
      job.id,
      job.repoId,
      job.type,
      job.nextAt || '1970-01-01T00:00:00.000Z',
      JSON.stringify(job),
    );
  }
  const deleteJob = (id: string) => q('DELETE FROM jobs WHERE id=?').run(id);
  /** The jobs that match, oldest due first. */
  function jobRows({ type, repoId, status, dueBefore }: JobFilter) {
    const where: string[] = [],
      params: string[] = [];
    if (type) {
      where.push('type=?');
      params.push(type);
    }
    if (repoId) {
      requireRepo(repoId);
      where.push('repo_id=?');
      params.push(repoId);
    }
    if (status) {
      // Let the reader report invalid JSON with a job ID, even when the caller filters by status.
      where.push("CASE WHEN json_valid(data) THEN json_extract(data,'$.status')=? ELSE 1 END");
      params.push(status);
    }
    if (dueBefore) {
      where.push('next_at<=?');
      params.push(dueBefore);
    }
    return q(`SELECT id,repo_id,type,data FROM jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY next_at,id`).all(
      ...params,
    );
  }
  /** Jobs of one type are read as that type; without a type, each row is read as the type its column names. */
  function listJobs<T extends JobType>(filter: JobQuery & { type: T }): JobOf<T>[];
  function listJobs(filter?: JobFilter): Job[];
  function listJobs(filter: JobFilter = {}): Job[] {
    const { type } = filter;
    return type ? jobRows(filter).map(row => readJob(type, row)) : jobRows(filter).map(readAnyJob);
  }

  return {
    activityRevision,
    bumpActivity,
    contentRevision,
    repoContentRevision,
    seenRevision,
    bumpSeen,
    getSetting,
    setSetting,
    getBaseline,
    setBaseline,
    clearBaselines,
    getCheckoutObservation,
    saveCheckoutObservation,
    getCheckoutFollowup,
    saveCheckoutFollowup,
    deleteRepoSettings,
    compactPending,
    requestCompact,
    clearCompact,
    listRepos,
    findRepo,
    requireRepo,
    writeRepo,
    deleteRepo,
    saveStream,
    getStreams,
    saveEntities,
    getEntity,
    listEntities,
    saveJob,
    deleteJob,
    listJobs,
  };
}

export type StoreState = ReturnType<typeof createStoreState>;
