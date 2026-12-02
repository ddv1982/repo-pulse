import type { TagFiles } from '../src/contract.ts';
import { cliError } from './azure-cli.ts';
import { isRecord } from './azure-records.ts';

export function objectId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value) && !/^0+$/.test(value) ? value.toLowerCase() : undefined;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function tagFilesOf(raw: unknown, base: string, target: string, skip: number): TagFiles {
  const invalidDiff = () => cliError('INVALID_RESPONSE', 'Azure returned an invalid commit comparison.');
  if (!isRecord(raw)) throw invalidDiff();
  const { baseCommit, targetCommit, commonCommit, aheadCount, behindCount, changes, allChangesIncluded } = raw;
  const common = objectId(commonCommit);
  if (
    objectId(baseCommit) !== base ||
    objectId(targetCommit) !== target ||
    (commonCommit != null && commonCommit !== '' && !common && commonCommit !== '0'.repeat(40)) ||
    !isCount(aheadCount) ||
    !isCount(behindCount) ||
    !Array.isArray(changes) ||
    (allChangesIncluded !== undefined && typeof allChangesIncluded !== 'boolean')
  )
    throw invalidDiff();
  const items = [];
  for (const change of changes as unknown[]) {
    if (!isRecord(change) || !isRecord(change.item)) throw invalidDiff();
    const { changeType, sourceServerItem } = change;
    const { path, isFolder, gitObjectType } = change.item;
    if (isFolder === true || gitObjectType === 'tree') continue;
    if (typeof path !== 'string' || !path.startsWith('/') || typeof changeType !== 'string' || !changeType) throw invalidDiff();
    items.push({
      path,
      change: changeType,
      ...(typeof sourceServerItem === 'string' && sourceServerItem.startsWith('/') ? { previousPath: sourceServerItem } : {}),
    });
  }
  return {
    comparison: { base, target, common: common ?? null, ahead: aheadCount, behind: behindCount },
    items,
    // Azure omits a false allChangesIncluded flag, and its offset counts folders.
    nextSkip: allChangesIncluded || changes.length === 0 ? null : skip + changes.length,
  };
}
