import type { WorkerBindings } from '../env';

type BlockCheckEnvironment = Pick<WorkerBindings, 'DB'>;
const blockCacheLifetimeMs = 2_000;
const maxBlockCacheEntries = 2_048;
const blockPairCache = new Map<string, { blocked: boolean; expiresAt: number }>();

function pairKey(firstUserId: string, secondUserId: string): string {
  return JSON.stringify([firstUserId, secondUserId].sort());
}

function setCachedPair(key: string, blocked: boolean): void {
  const now = Date.now();
  if (blockPairCache.size >= maxBlockCacheEntries) {
    for (const [cachedKey, value] of blockPairCache) {
      if (value.expiresAt <= now) blockPairCache.delete(cachedKey);
    }
    while (blockPairCache.size >= maxBlockCacheEntries) {
      const oldestKey = blockPairCache.keys().next().value;
      if (oldestKey === undefined) break;
      blockPairCache.delete(oldestKey);
    }
  }
  blockPairCache.set(key, { blocked, expiresAt: now + blockCacheLifetimeMs });
}

export function invalidateBlockCache(firstUserId: string, secondUserId: string): void {
  blockPairCache.delete(pairKey(firstUserId, secondUserId));
}

export async function findBlockedUsers(
  env: BlockCheckEnvironment,
  userId: string,
  otherUserIds: string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(otherUserIds.filter((id) => id !== userId))];
  const blockedIds = new Set<string>();
  const now = Date.now();
  const uncached: string[] = [];
  for (const otherUserId of uniqueIds) {
    const key = pairKey(userId, otherUserId);
    const cached = blockPairCache.get(key);
    if (cached && cached.expiresAt > now) {
      if (cached.blocked) blockedIds.add(otherUserId);
    } else {
      if (cached) blockPairCache.delete(key);
      uncached.push(otherUserId);
    }
  }
  if (!uncached.length) return blockedIds;

  const placeholders = uncached.map(() => '?').join(', ');
  const result = await env.DB.prepare(
    `SELECT blocker_id, blocked_id FROM blocks
     WHERE (blocker_id = ? AND blocked_id IN (${placeholders}))
        OR (blocked_id = ? AND blocker_id IN (${placeholders}))`,
  ).bind(userId, ...uncached, userId, ...uncached).all<{
    blocker_id: string;
    blocked_id: string;
  }>();
  if (!result.success) throw new Error('D1 could not check user block relationships.');

  const blocked = new Set<string>();
  for (const row of result.results) {
    blocked.add(row.blocker_id === userId ? row.blocked_id : row.blocker_id);
  }
  for (const otherUserId of uncached) {
    const isBlocked = blocked.has(otherUserId);
    setCachedPair(pairKey(userId, otherUserId), isBlocked);
    if (isBlocked) blockedIds.add(otherUserId);
  }
  return blockedIds;
}

export async function hasBlockRelation(
  env: BlockCheckEnvironment,
  firstUserId: string,
  secondUserId: string,
): Promise<boolean> {
  return (await findBlockedUsers(env, firstUserId, [secondUserId])).has(secondUserId);
}

export async function hasBlockRelationFromDatabase(
  env: BlockCheckEnvironment,
  firstUserId: string,
  secondUserId: string,
): Promise<boolean> {
  const result = await env.DB.prepare(
    `SELECT 1 FROM blocks
     WHERE (blocker_id = ? AND blocked_id = ?)
        OR (blocker_id = ? AND blocked_id = ?)
     LIMIT 1`,
  ).bind(firstUserId, secondUserId, secondUserId, firstUserId).all<{ 1: number }>();
  if (!result.success) throw new Error('D1 could not check user block relationships.');
  return result.results.length > 0;
}
