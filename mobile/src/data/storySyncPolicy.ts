export function createSingleFlight<Args extends unknown[], Result>(
  task: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  let active: Promise<Result> | undefined;
  return (...args) => {
    if (active) return active;
    let current: Promise<Result>;
    try {
      current = task(...args);
    } catch (error) {
      current = Promise.reject(error);
    }
    active = current;
    void current.finally(() => {
      if (active === current) active = undefined;
    }).catch(() => undefined);
    return current;
  };
}

export function storyRetryDelay(attempt: number, random = Math.random()): number {
  const base = Math.min(60_000, 1000 * 2 ** Math.min(Math.max(0, attempt), 6));
  return Math.min(60_000, Math.round(base * (0.8 + random * 0.4)));
}

export function isResolvedStoryMutationStatus(status: number | undefined): boolean {
  return status === 404 || status === 409 || status === 410;
}

export function shouldRetryStorySync(status: number | undefined, code: string): boolean {
  return (
    status === undefined
    ? ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'REQUEST_ABORTED'].includes(code)
    : status === 0 || status === 408 || status === 429 || status >= 500
  );
}

export function shouldFallbackToFullStorySync(code: string, alreadyRetried: boolean): boolean {
  return code === 'INVALID_STORY_CURSOR' && !alreadyRetried;
}

export function buildStoryMergePlan<T extends { id: string }>(
  incoming: readonly T[],
  invalidStoryIds: readonly string[],
  tombstones: readonly string[],
  existingIds: readonly string[],
): {
  stories: T[];
  retainedIds: Set<string>;
  removedIds: string[];
} {
  const deletedIds = new Set(tombstones);
  const seenIds = new Set<string>();
  const stories = incoming.filter((story) => {
    if (deletedIds.has(story.id) || seenIds.has(story.id)) return false;
    seenIds.add(story.id);
    return true;
  });
  const retainedIds = new Set([
    ...stories.map((story) => story.id),
    ...invalidStoryIds.filter((id) => !deletedIds.has(id)),
  ]);
  return {
    stories,
    retainedIds,
    removedIds: existingIds.filter((id) => !retainedIds.has(id)),
  };
}
