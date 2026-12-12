import { z } from 'zod';

export const storySchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  displayName: z.string().min(1).default('Contact'),
  isVerified: z.boolean().default(false),
  avatarUrl: z.string().nullable().default(null),
  type: z.enum(['photo', 'video', 'text']),
  text: z.string().nullable().default(null),
  caption: z.string().nullable().default(null),
  mediaUrl: z.string().url().nullable().default(null),
  thumbnailUrl: z.string().url().nullable().default(null),
  mediaSize: z.number().int().positive().nullable().default(null),
  width: z.number().int().positive().nullable().default(null),
  height: z.number().int().positive().nullable().default(null),
  thumbnailSize: z.number().int().positive().nullable().default(null),
  backgroundColor: z.string().nullable().default(null),
  pattern: z.enum(['none', 'adinkra']).nullable().default(null),
  font: z.enum(['sans', 'serif', 'rounded']).nullable().default(null),
  durationSeconds: z.number().int().nullable().default(null),
  sharedPostId: z.string().nullable().optional(),
  createdAt: z.string().refine((value) => Number.isFinite(Date.parse(value))),
  expiresAt: z.string().refine((value) => Number.isFinite(Date.parse(value))),
  viewed: z.boolean().default(false),
  viewCount: z.number().int().nonnegative().default(0),
  localMediaUri: z.string().min(1).optional(),
  localThumbnailUri: z.string().min(1).optional(),
  uploadState: z.enum(['queued', 'uploading', 'failed']).optional(),
  uploadProgress: z.number().int().min(0).max(100).optional(),
  uploadError: z.string().optional(),
  idempotencyKey: z.string().min(1).optional(),
});

export const storyGroupSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  isVerified: z.boolean().default(false),
  avatarUrl: z.string().nullable().default(null),
  hasUnseen: z.boolean().default(false),
  stories: z.array(storySchema),
});

const storiesFeedSchema = z.object({
  data: z.object({
    myStories: z.array(storySchema),
    recent: z.array(storyGroupSchema),
    viewed: z.array(storyGroupSchema),
  }),
});

export const storiesSyncSchema = z.object({
  data: z.object({
    myStories: z.array(z.unknown()),
    recent: z.array(z.unknown()),
    viewed: z.array(z.unknown()),
    cursor: z.number().int().nonnegative(),
    serverTime: z.string().refine((value) => Number.isFinite(Date.parse(value))),
    tombstones: z.array(z.string()),
    hasMore: z.boolean(),
    formatVersion: z.number().int().min(1).max(1).default(1),
  }),
});

export type Story = z.infer<typeof storySchema>;
export type StoryGroup = z.infer<typeof storyGroupSchema>;
export type StoryFeed = z.infer<typeof storiesFeedSchema>['data'];
export type StorySyncSnapshot = StoryFeed & {
  cursor: number;
  serverTime: string;
  tombstones: string[];
  hasMore: boolean;
  formatVersion: number;
  invalidStoryIds: string[];
};

export function upsertMyStory(feed: StoryFeed, story: Story): StoryFeed {
  return {
    ...feed,
    myStories: [...feed.myStories.filter((item) => item.id !== story.id), story]
      .sort((first, second) => first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id)),
  };
}

export function mergePendingMyStories(feed: StoryFeed, pendingStories: Story[]): StoryFeed {
  const pendingIds = new Set(pendingStories.map((story) => story.id));
  return {
    ...feed,
    myStories: [...feed.myStories.filter((story) => !pendingIds.has(story.id)), ...pendingStories]
      .sort((first, second) => first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id)),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function logInvalidStoryData(message: string, value: unknown): void {
  if (typeof __DEV__ !== 'undefined' && __DEV__) {
    console.warn(`[stories-sync] ${message}`, value);
  }
}

function normalizeStoryRows(
  values: unknown[],
  seenIds: Set<string>,
  invalidIds: Set<string>,
): Story[] {
  const stories: Story[] = [];
  for (const value of values) {
    const parsed = storySchema.safeParse(value);
    if (!parsed.success) {
      if (isRecord(value) && typeof value.id === 'string' && value.id.length > 0) {
        invalidIds.add(value.id);
      }
      logInvalidStoryData('Ignoring malformed story row', parsed.error.issues);
      continue;
    }
    if (seenIds.has(parsed.data.id)) {
      logInvalidStoryData(`Ignoring duplicate story row ${parsed.data.id}`, null);
      continue;
    }
    seenIds.add(parsed.data.id);
    stories.push(parsed.data);
  }
  return stories;
}

function normalizeStoryGroups(
  values: unknown[],
  seenIds: Set<string>,
  invalidIds: Set<string>,
): StoryGroup[] {
  const groups: StoryGroup[] = [];
  for (const value of values) {
    const rawStories = isRecord(value) && Array.isArray(value.stories) ? value.stories : [];
    const parsedGroup = storyGroupSchema.safeParse(value);
    if (!parsedGroup.success) {
      logInvalidStoryData('Using story-row metadata for malformed author group', parsedGroup.error.issues);
    }
    const acceptedStories = normalizeStoryRows(rawStories, seenIds, invalidIds);
    const byAuthor = new Map<string, Story[]>();
    for (const story of acceptedStories) {
      const authorStories = byAuthor.get(story.userId) ?? [];
      authorStories.push(story);
      byAuthor.set(story.userId, authorStories);
    }
    for (const [authorId, stories] of byAuthor) {
      const metadata = parsedGroup.success && parsedGroup.data.id === authorId
        ? parsedGroup.data
        : null;
      groups.push({
        id: authorId,
        displayName: metadata?.displayName ?? stories[0].displayName,
        isVerified: metadata?.isVerified ?? stories[0].isVerified,
        avatarUrl: metadata?.avatarUrl ?? stories[0].avatarUrl,
        hasUnseen: stories.some((story) => !story.viewed),
        stories,
      });
    }
  }
  return groups;
}

export function normalizeStorySnapshot(
  data: z.infer<typeof storiesSyncSchema>['data'],
): StorySyncSnapshot {
  const seenIds = new Set<string>();
  const invalidIds = new Set<string>();
  const myStories = normalizeStoryRows(data.myStories, seenIds, invalidIds);
  const recent = normalizeStoryGroups(data.recent, seenIds, invalidIds);
  const viewed = normalizeStoryGroups(data.viewed, seenIds, invalidIds);
  return {
    myStories,
    recent,
    viewed,
    cursor: data.cursor,
    serverTime: data.serverTime,
    tombstones: [...new Set(data.tombstones.filter((id) => id.length > 0))],
    hasMore: data.hasMore,
    formatVersion: data.formatVersion,
    invalidStoryIds: [...invalidIds],
  };
}
