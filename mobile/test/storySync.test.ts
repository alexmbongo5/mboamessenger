import { describe, expect, it, vi } from 'vitest';
import { mergePendingMyStories, normalizeStorySnapshot, storiesSyncSchema, upsertMyStory, type Story } from '../src/api/storySyncSchemas';
import {
  buildStoryMergePlan,
  createSingleFlight,
  isResolvedStoryMutationStatus,
  shouldFallbackToFullStorySync,
  shouldRetryStorySync,
  storyRetryDelay,
} from '../src/data/storySyncPolicy';

const serverTime = '2026-02-01T10:00:00.000Z';

function story(id: string): Story {
  return {
    id,
    userId: 'author-1',
    displayName: 'Author',
    isVerified: false,
    avatarUrl: null,
    type: 'text',
    text: 'Hello',
    caption: null,
    mediaUrl: null,
    thumbnailUrl: null,
    mediaSize: null,
    width: null,
    height: null,
    thumbnailSize: null,
    backgroundColor: '#123456',
    pattern: 'none',
    font: 'sans',
    durationSeconds: null,
    createdAt: serverTime,
    expiresAt: '2026-02-02T10:00:00.000Z',
    viewed: false,
    viewCount: 0,
  };
}

describe('story sync payload validation', () => {
  it('keeps valid rows when neighboring rows are malformed and reports malformed IDs', () => {
    const response = storiesSyncSchema.parse({
      data: {
        myStories: [],
        recent: [{
          id: 'author-1',
          displayName: 'Author',
          avatarUrl: null,
          hasUnseen: true,
          stories: [story('good'), { id: 'bad', type: 'unknown' }],
        }],
        viewed: [],
        cursor: 9,
        serverTime,
        tombstones: [],
        hasMore: false,
      },
    });

    const snapshot = normalizeStorySnapshot(response.data);
    expect(snapshot.recent.flatMap((group) => group.stories).map((item) => item.id)).toEqual(['good']);
    expect(snapshot.invalidStoryIds).toEqual(['bad']);
    expect(snapshot.formatVersion).toBe(1);
  });

  it('rejects invalid cursors, timestamps, and unsupported format versions', () => {
    const valid = {
      data: {
        myStories: [],
        recent: [],
        viewed: [],
        cursor: 0,
        serverTime,
        tombstones: [],
        hasMore: false,
      },
    };
    expect(storiesSyncSchema.safeParse({ data: { ...valid.data, cursor: -1 } }).success).toBe(false);
    expect(storiesSyncSchema.safeParse({ data: { ...valid.data, serverTime: 'invalid' } }).success).toBe(false);
    expect(storiesSyncSchema.safeParse({ data: { ...valid.data, formatVersion: 2 } }).success).toBe(false);
  });

  it('uses safe defaults for optional story fields', () => {
    const snapshot = normalizeStorySnapshot(storiesSyncSchema.parse({
      data: {
        myStories: [{
          id: 'minimal',
          userId: 'author-1',
          type: 'text',
          createdAt: serverTime,
          expiresAt: '2026-02-02T10:00:00.000Z',
        }],
        recent: [],
        viewed: [],
        cursor: 1,
        serverTime,
        tombstones: [],
        hasMore: false,
      },
    }).data);
    expect(snapshot.myStories[0]).toMatchObject({
      displayName: 'Contact',
      avatarUrl: null,
      text: null,
      viewed: false,
      viewCount: 0,
    });
  });
});

describe('published story feed updates', () => {
  it('inserts a published story once and keeps own stories in chronological order', () => {
    const older = story('older');
    const newer = { ...story('newer'), createdAt: '2026-02-01T10:01:00.000Z' };
    const feed = { myStories: [newer], recent: [], viewed: [] };

    const result = upsertMyStory(feed, older);
    const updated = upsertMyStory(result, { ...older, caption: 'Updated' });

    expect(result.myStories.map((item) => item.id)).toEqual(['older', 'newer']);
    expect(updated.myStories).toHaveLength(2);
    expect(updated.myStories[0].caption).toBe('Updated');
  });

  it('restores pending local media stories into the author feed without duplicates', () => {
    const remote = story('same-id');
    const pending: Story = {
      ...remote,
      type: 'photo',
      text: null,
      mediaUrl: null,
      localMediaUri: 'mboa-image:pending.jpg',
      uploadState: 'queued',
      uploadProgress: 0,
    };
    const feed = { myStories: [remote], recent: [], viewed: [] };
    const result = mergePendingMyStories(feed, [pending]);

    expect(result.myStories).toHaveLength(1);
    expect(result.myStories[0]).toMatchObject({
      id: 'same-id',
      localMediaUri: 'mboa-image:pending.jpg',
      uploadState: 'queued',
    });
  });
});

describe('story merge and retry policies', () => {
  it('merges idempotently, preserves invalid local rows, and applies tombstones', () => {
    const first = buildStoryMergePlan(
      [story('new'), story('new'), story('deleted')],
      ['corrupt-local'],
      ['deleted'],
      ['old', 'corrupt-local'],
    );
    expect(first.stories.map((item) => item.id)).toEqual(['new']);
    expect([...first.retainedIds].sort()).toEqual(['corrupt-local', 'new']);
    expect(first.removedIds).toEqual(['old']);

    const second = buildStoryMergePlan(
      first.stories,
      ['corrupt-local'],
      ['deleted'],
      [...first.retainedIds],
    );
    expect(second.removedIds).toEqual([]);
    expect([...second.retainedIds].sort()).toEqual(['corrupt-local', 'new']);
  });

  it('treats missing, duplicate, and expired story mutations as resolved', () => {
    expect([404, 409, 410].every(isResolvedStoryMutationStatus)).toBe(true);
    expect(isResolvedStoryMutationStatus(500)).toBe(false);
  });

  it('classifies retryable transport/server failures and limits cursor fallback to once', () => {
    expect(shouldRetryStorySync(undefined, 'NETWORK_ERROR')).toBe(true);
    expect(shouldRetryStorySync(429, 'HTTP_ERROR')).toBe(true);
    expect(shouldRetryStorySync(503, 'HTTP_ERROR')).toBe(true);
    expect(shouldRetryStorySync(400, 'HTTP_ERROR')).toBe(false);
    expect(shouldFallbackToFullStorySync('INVALID_STORY_CURSOR', false)).toBe(true);
    expect(shouldFallbackToFullStorySync('INVALID_STORY_CURSOR', true)).toBe(false);
    expect(shouldFallbackToFullStorySync('DATABASE_ERROR', false)).toBe(false);
  });

  it('uses bounded exponential retry delays with jitter', () => {
    expect(storyRetryDelay(0, 0.5)).toBe(1000);
    expect(storyRetryDelay(2, 0)).toBe(3200);
    expect(storyRetryDelay(20, 1)).toBe(60_000);
  });

  it('runs only one story synchronization at a time', async () => {
    let release: (() => void) | undefined;
    let calls = 0;
    const work = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
    });
    const singleFlight = createSingleFlight(work);

    const first = singleFlight();
    const second = singleFlight();
    expect(second).toBe(first);
    expect(work).toHaveBeenCalledTimes(1);

    release?.();
    await Promise.all([first, second]);
    await singleFlight();
    expect(work).toHaveBeenCalledTimes(2);
  });
});
