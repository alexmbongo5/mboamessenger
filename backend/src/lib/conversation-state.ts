export const MAX_PINNED_CONVERSATIONS = 3;

export function isMuteActive(mutedUntil: number | null, now = Math.floor(Date.now() / 1000)): boolean {
  return mutedUntil === 0 || mutedUntil !== null && mutedUntil > now;
}

export function canPinConversation(
  pinnedCount: number,
  alreadyPinned: boolean,
  archived: boolean,
  deleted: boolean,
): boolean {
  return !archived && !deleted && (alreadyPinned || pinnedCount < MAX_PINNED_CONVERSATIONS);
}

export function advanceClearedBeforeSeq(
  current: number,
  requested: number | undefined,
  latest: number,
): number {
  return Math.max(current, requested ?? 0, latest);
}
