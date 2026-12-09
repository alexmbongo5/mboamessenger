import { describe, expect, it } from 'vitest';
import type { WorkerBindings } from '../src/env';
import { app } from '../src/index';
import { createAccessToken } from '../src/lib/jwt';
import { purgeExpiredStories } from '../src/routes/stories';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const viewerId = 'viewer-123';
const ownerId = 'owner-123';

type StoryRow = {
  id: string;
  user_id: string;
  type: 'photo' | 'video' | 'text';
  status: 'ready';
  body: string | null;
  caption: string | null;
  media_key: string | null;
  content_type: string | null;
  background_color: string | null;
  pattern: 'none' | 'adinkra' | null;
  font: 'sans' | 'serif' | 'rounded' | null;
  duration_seconds: number | null;
  created_at: string;
  expires_at: string;
  display_name: string;
  avatar_url: string | null;
};

function resultMeta(changes = 0) {
  return {
    duration: 0,
    size_after: 0,
    rows_read: 0,
    rows_written: changes,
    last_row_id: 0,
    changed_db: changes > 0,
    changes,
  };
}

function createEnvironment(
  initialStories: StoryRow[] = [],
  options: {
    failStoryReadback?: boolean;
    failStoryMediaVerification?: boolean;
    failStoryInsertResultAfterCommit?: boolean;
  } = {},
) {
  const stories = [...initialStories];
  const uploads = new Map<string, {
    story_id: string;
    user_id: string;
    media_key: string;
    content_type: string;
    caption: string;
    duration_seconds: number | null;
    media_size: number;
    media_width: number;
    media_height: number;
    thumbnail_key: string | null;
    thumbnail_size: number | null;
    expires_at: number;
    status: 'pending' | 'uploaded';
    uploaded_at: number | null;
  }>();
  const views = new Map<string, Set<string>>();
  const media = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const contacts = new Map<string, Set<string>>([
    [viewerId, new Set([ownerId, 'owner-456'])],
    [ownerId, new Set([viewerId])],
    ['owner-456', new Set([viewerId])],
  ]);
  const privacy = new Map<string, { mode: 'contacts' | 'except' | 'selected'; memberIds: string[] }>();
  const rate = new Map<string, { started: number; count: number }>();
  const statements: string[] = [];
  const bindingCounts = new Map<string, number>();
  const storySyncEvents: Array<{
    id: number;
    story_id: string;
    author_id: string;
    operation: 'upsert' | 'delete';
  }> = [];
  const cleanupKeys: string[] = [];

  function d1Result<T>(rows: T[] = [], changes = 0) {
    return { success: true, results: rows, meta: resultMeta(changes) };
  }

  function visibleTo(story: StoryRow, userId: string) {
    if (story.user_id === userId) return true;
    const ownerPrivacy = privacy.get(story.user_id);
    const isContact = contacts.get(userId)?.has(story.user_id) ?? false;
    if (!ownerPrivacy || ownerPrivacy.mode === 'contacts') return isContact;
    if (ownerPrivacy.mode === 'except') return isContact && !ownerPrivacy.memberIds.includes(userId);
    return ownerPrivacy.memberIds.includes(userId);
  }

  function authorVisibleTo(authorId: string, userId: string) {
    if (authorId === userId) return true;
    const policy = privacy.get(authorId);
    const isContact = contacts.get(userId)?.has(authorId) ?? false;
    if (!policy || policy.mode === 'contacts') return isContact;
    if (policy.mode === 'except') return isContact && !policy.memberIds.includes(userId);
    return policy.memberIds.includes(userId);
  }

  const db = {
    prepare(sql: string) {
      statements.push(sql);
      let bindings: unknown[] = [];
      const statement = {
        sql,
        get bindings() { return bindings; },
        bind(...values: unknown[]) {
          bindings = values;
          bindingCounts.set(sql, values.length);
          return statement;
        },
        async first() {
          if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
          if (sql.includes('SELECT 1 AS committed FROM stories')) {
            const story = stories.find((row) => row.id === bindings[0]
              && row.user_id === bindings[1]
              && row.media_key === bindings[2]
              && row.status === 'ready');
            return story ? { committed: 1 } : null;
          }
          if (sql.includes('SELECT display_name, is_verified, avatar_url FROM users')) {
            return {
              display_name: String(bindings[0]) === viewerId ? 'Viewer' : 'Amina',
              is_verified: 0,
              avatar_url: null,
            };
          }
          if (sql.includes('story_sync_events') && sql.includes('MAX(id)')) {
            return { cursor: storySyncEvents.at(-1)?.id ?? 0 };
          }
          if (sql.includes('FROM story_uploads') && sql.includes('WHERE story_id')) {
            return uploads.get(String(bindings[0])) ?? null;
          }
          if (sql.includes('FROM stories AS s') && sql.includes('LEFT JOIN story_privacy AS privacy')) {
            const story = stories.find((row) => row.id === bindings[0] && new Date(row.expires_at).getTime() > Date.now());
            return story && visibleTo(story, String(bindings[1])) ? { id: story.id } : null;
          }
          if (sql.includes('SELECT media_key, content_type FROM stories')) {
            const story = stories.find((row) => row.id === bindings[0] && row.media_key);
            return story ? { media_key: story.media_key, content_type: story.content_type } : null;
          }
          if (sql.includes('SELECT media_key, content_type, thumbnail_key FROM stories')) {
            const story = stories.find((row) => row.id === bindings[0] && row.media_key);
            return story
              ? { media_key: story.media_key, content_type: story.content_type, thumbnail_key: null }
              : null;
          }
          if (sql.includes('SELECT media_key FROM stories WHERE id')) {
            const story = stories.find((row) => row.id === bindings[0] && row.user_id === bindings[1]);
            return story ? { media_key: story.media_key } : null;
          }
          if (sql.includes('FROM stories AS s JOIN users AS u')) {
            if (options.failStoryReadback) throw new Error('Simulated story readback failure');
            const story = stories.find((row) => row.id === bindings[0] && row.user_id === bindings[1]);
            return story ? { ...story, viewed: 0, view_count: views.get(story.id)?.size ?? 0 } : null;
          }
          return null;
        },
        async all() {
          if (sql.includes('FROM story_sync_events AS event')) {
            const since = Number(bindings[0]);
            const userId = String(bindings[1]);
            return d1Result(storySyncEvents
              .filter((event) => event.id > since
                && event.operation === 'delete'
                && authorVisibleTo(event.author_id, userId))
              .slice(0, 501));
          }
          if (sql.includes('FROM stories AS s') && sql.includes('view_counts')) {
            const rows = stories
              .filter((story) => story.status === 'ready'
                && new Date(story.expires_at).getTime() > Date.now()
                && visibleTo(story, String(bindings[1])))
              .map((story) => ({
                ...story,
                viewed: views.get(story.id)?.has(String(bindings[0])) ? 1 : 0,
                view_count: views.get(story.id)?.size ?? 0,
              }));
            return d1Result(rows);
          }
          if (sql.includes('FROM story_privacy AS p')) {
            const ownerPrivacy = privacy.get(String(bindings[0]));
            return d1Result(ownerPrivacy
              ? ownerPrivacy.memberIds.map((member_id) => ({
                  mode: ownerPrivacy.mode,
                  member_id,
                  display_name: member_id,
                  avatar_url: null,
                }))
              : []);
          }
          if (sql.includes('SELECT DISTINCT peer.user_id AS id')) {
            const userContacts = contacts.get(String(bindings[0])) ?? new Set<string>();
            return d1Result([...userContacts].map((id) => ({ id })));
          }
          if (sql.includes('LEFT JOIN story_views AS sv')) {
            const story = stories.find((row) => row.id === bindings[0] && row.user_id === bindings[1]);
            if (!story) return d1Result([]);
            const viewerRows = [...(views.get(story.id) ?? new Set<string>())].map((id) => ({
              id: story.id,
              viewed_at: new Date().toISOString(),
              viewer_id: id,
              display_name: id,
              avatar_url: null,
            }));
            if (viewerRows.length === 0) {
              return d1Result([{
              id: story.id,
              viewed_at: null,
              viewer_id: null,
              display_name: null,
              avatar_url: null,
              }]);
            }
            return d1Result(viewerRows);
          }
          if (sql.includes('FROM stories') && sql.includes('expires_at <=') && sql.includes('SELECT id,')) {
            return d1Result(stories
              .filter((story) => new Date(story.expires_at).getTime() <= Date.now())
              .map((story) => ({ id: story.id, user_id: story.user_id, media_key: story.media_key })));
          }
          return d1Result([]);
        },
        async run() {
          if (sql.includes('INSERT INTO story_rate_limits')) {
            const [userId, now, resetAtOne, resetAtTwo, resetAtThree, max] = bindings as [string, number, number, number, number, number];
            const current = rate.get(userId);
            if (!current) {
              rate.set(userId, { started: now, count: 1 });
              return d1Result([], 1);
            }
            if (current.started <= resetAtThree) {
              rate.set(userId, { started: now, count: 1 });
              return d1Result([], 1);
            }
            if (current.count >= max) return d1Result([], 0);
            current.count += 1;
            return d1Result([], 1);
          }
          if (sql.includes('INSERT INTO stories')) {
            const id = String(bindings[0]);
            const owner = String(bindings[1]);
            const mediaStory = sql.includes('type, caption, media_key');
            const createdAt = String(bindings[mediaStory ? 12 : 7]);
            stories.push({
              id,
              user_id: owner,
              type: mediaStory ? String(bindings[2]) as 'photo' | 'video' : 'text',
              body: mediaStory ? null : String(bindings[2]),
              caption: mediaStory
                ? (bindings[3] ? String(bindings[3]) : null)
                : (bindings[3] ? String(bindings[3]) : null),
              media_key: mediaStory ? String(bindings[4]) : null,
              content_type: mediaStory ? String(bindings[5]) : null,
              background_color: mediaStory ? null : String(bindings[4]),
              pattern: mediaStory ? null : String(bindings[5]) as 'none' | 'adinkra',
              font: mediaStory ? null : String(bindings[6]) as 'sans' | 'serif' | 'rounded',
              duration_seconds: mediaStory ? bindings[6] as number | null : null,
              status: 'ready',
              created_at: createdAt,
              expires_at: String(bindings[mediaStory ? 13 : 8]),
              display_name: owner === viewerId ? 'Viewer' : 'Amina',
              avatar_url: null,
            });
            if (options.failStoryInsertResultAfterCommit) return { success: false, meta: resultMeta() };
            return d1Result([], 1);
          }
          if (sql.includes('INSERT INTO story_uploads')) {
            const [story_id, user_id, media_key, content_type, caption, duration_seconds,
              media_size, media_width, media_height, thumbnail_key, expires_at] = bindings;
            uploads.set(String(story_id), {
              story_id: String(story_id),
              user_id: String(user_id),
              media_key: String(media_key),
              content_type: String(content_type),
              caption: String(caption),
              duration_seconds: duration_seconds as number | null,
              status: 'pending',
              uploaded_at: null,
              media_size: Number(media_size),
              media_width: Number(media_width),
              media_height: Number(media_height),
              thumbnail_key: thumbnail_key ? String(thumbnail_key) : null,
              thumbnail_size: null,
              expires_at: Number(expires_at),
            });
            return d1Result([], 1);
          }
          if (sql.includes('UPDATE story_uploads SET thumbnail_size')) {
            const upload = uploads.get(String(bindings[1]));
            if (!upload) return d1Result([], 0);
            upload.thumbnail_size = Number(bindings[0]);
            return d1Result([], 1);
          }
          if (sql.includes("UPDATE story_uploads SET status = 'uploaded'")) {
            const upload = uploads.get(String(bindings[1]));
            if (!upload) return d1Result([], 0);
            upload.status = 'uploaded';
            upload.uploaded_at = Number(bindings[0]);
            return d1Result([], 1);
          }
          if (sql.includes('DELETE FROM story_uploads WHERE story_id')) {
            const removed = uploads.delete(String(bindings[0]));
            return d1Result([], removed ? 1 : 0);
          }
          if (sql.includes('INSERT OR IGNORE INTO story_views')) {
            const [storyId, userId] = bindings.map(String);
            let storyViews = views.get(storyId);
            if (!storyViews) {
              storyViews = new Set();
              views.set(storyId, storyViews);
            }
            if (storyViews.has(userId)) return d1Result([], 0);
            storyViews.add(userId);
            return d1Result([], 1);
          }
          if (sql.includes('DELETE FROM stories WHERE id = ?')) {
            const index = stories.findIndex((story) => story.id === bindings[0] && story.user_id === bindings[1]);
            if (index < 0) return d1Result([], 0);
            stories.splice(index, 1);
            return d1Result([], 1);
          }
          if (sql.includes('DELETE FROM stories') && sql.includes('id IN (SELECT')) {
            const expired = stories.filter((story) => new Date(story.expires_at).getTime() <= Date.now());
            expired.forEach((story) => stories.splice(stories.indexOf(story), 1));
            return d1Result([], expired.length);
          }
          if (sql.includes('DELETE FROM story_uploads WHERE expires_at')) {
            let count = 0;
            for (const [id, upload] of uploads) {
              if (upload.expires_at <= Number(bindings[0])) {
                uploads.delete(id);
                count += 1;
              }
            }
            return d1Result([], count);
          }
          return d1Result([], 1);
        },
      };
      return statement;
    },
    async batch(statements: { sql?: string; bindings?: unknown[] }[]) {
      const results: ReturnType<typeof d1Result>[] = [];
      for (const statement of statements) {
        const values = statement.bindings ?? [];
        if (statement.sql?.includes('INSERT INTO stories')) {
          stories.push({
            id: String(values[0]),
            user_id: String(values[1]),
            type: String(values[2]) as 'photo' | 'video',
            body: null,
            caption: values[3] ? String(values[3]) : null,
            media_key: String(values[4]),
            content_type: String(values[5]),
            background_color: null,
            pattern: null,
            font: null,
            duration_seconds: values[6] as number | null,
            status: 'ready',
            created_at: String(values[12]),
            expires_at: String(values[14]),
            display_name: String(values[1]) === viewerId ? 'Viewer' : 'Amina',
            avatar_url: null,
          });
          results.push(options.failStoryInsertResultAfterCommit
            ? { success: false, results: [], meta: resultMeta() }
            : d1Result([], 1));
        } else if (statement.sql?.includes('DELETE FROM story_uploads WHERE story_id')) {
          uploads.delete(String(values[0]));
          results.push(d1Result([], 1));
        } else if (statement.sql?.includes('DELETE FROM story_privacy_members')) {
          const current = privacy.get(String(values[0]));
          privacy.set(String(values[0]), { mode: current?.mode ?? 'contacts', memberIds: [] });
          results.push(d1Result([], 1));
        } else if (statement.sql?.includes('INSERT INTO story_privacy (')) {
          const existing = privacy.get(String(values[0]));
          privacy.set(String(values[0]), { mode: String(values[1]) as 'contacts' | 'except' | 'selected', memberIds: existing?.memberIds ?? [] });
          results.push(d1Result([], 1));
        } else if (statement.sql?.includes('INSERT INTO story_privacy_members')) {
          const current = privacy.get(String(values[0]));
          const memberIds = JSON.parse(String(values[1])) as string[];
          privacy.set(String(values[0]), { mode: current?.mode ?? 'contacts', memberIds });
          results.push(d1Result([], 1));
        } else if (statement.sql?.includes('INSERT INTO media_cleanup')) {
          cleanupKeys.push(String(values[0]));
          results.push(d1Result([], 1));
        } else if (statement.sql?.includes('DELETE FROM stories WHERE id IN')) {
          const ids = new Set(values.map(String));
          for (const story of [...stories]) {
            if (ids.has(story.id)) stories.splice(stories.indexOf(story), 1);
          }
          results.push(d1Result([], 1));
        } else {
          results.push(d1Result([], 1));
        }
      }
      return results;
    },
  };

  const bucket = {
    async put(key: string, value: ArrayBuffer | ArrayBufferView | ReadableStream, options?: { httpMetadata?: { contentType?: string } }) {
      let bytes: Uint8Array;
      if (value instanceof ReadableStream) {
        const response = new Response(value);
        bytes = new Uint8Array(await response.arrayBuffer());
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value);
      } else {
        bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      }
      media.set(key, { bytes, contentType: options?.httpMetadata?.contentType ?? 'application/octet-stream' });
      return {} as R2Object;
    },
    async head(key: string) {
      if (options.failStoryMediaVerification) return null;
      const item = media.get(key);
      return item ? {
        size: item.bytes.byteLength,
        httpMetadata: { contentType: item.contentType },
      } as R2Object : null;
    },
    async get(key: string, options?: { range?: R2Range }) {
      const item = media.get(key);
      if (!item) return null;
      const offset = options?.range && 'offset' in options.range ? options.range.offset ?? 0 : 0;
      const length = options?.range && 'length' in options.range ? options.range.length : undefined;
      const bytes = item.bytes.slice(offset, length === undefined ? undefined : offset + length);
      return {
        size: bytes.byteLength,
        httpMetadata: { contentType: item.contentType },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      } as R2ObjectBody;
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) media.delete(key);
    },
  };

  return {
    stories,
    uploads,
    views,
    media,
    privacy,
    rate,
    statements,
    bindingCounts,
    storySyncEvents,
    cleanupKeys,
    bindings: {
      DB: db as unknown as D1Database,
      STATUS_MEDIA: bucket as unknown as R2Bucket,
      JWT_SECRET: jwtSecret,
      CONVERSATIONS: {} as DurableObjectNamespace,
    } satisfies WorkerBindings,
  };
}

async function authHeaders(userId = viewerId) {
  return { Authorization: `Bearer ${await createAccessToken(userId, jwtSecret)}` };
}

function seedStory(overrides: Partial<StoryRow> = {}): StoryRow {
  return {
    id: 'story-1',
    user_id: ownerId,
    type: 'text',
    body: 'Kuwa pamoja',
    caption: null,
    media_key: null,
    content_type: null,
    background_color: '#155B45',
    pattern: 'adinkra',
    font: 'sans',
    duration_seconds: null,
    status: 'ready',
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    display_name: 'Amina',
    avatar_url: null,
    ...overrides,
  };
}

describe('story publishing and uploads', () => {
  it('publishes a styled text story with a 24-hour expiry', async () => {
    const env = createEnvironment();
    const storyId = crypto.randomUUID();
    const response = await app.request('/api/stories', {
      method: 'POST',
      headers: { ...(await authHeaders(viewerId)), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'text',
        storyId,
        text: ' Kuweza pamoja ',
        backgroundColor: '#D6A84F',
        pattern: 'adinkra',
        font: 'serif',
        caption: 'Pamoja',
      }),
    }, env.bindings);
    expect(response.status).toBe(201);
    const payload = await response.json() as { data: { story: { id: string; type: string; text: string; caption: string; backgroundColor: string; pattern: string; font: string; expiresAt: string } } };
    expect(payload.data.story.id).toBe(storyId);
    expect(payload.data.story).toMatchObject({
      type: 'text',
      text: 'Kuweza pamoja',
      caption: 'Pamoja',
      backgroundColor: '#D6A84F',
      pattern: 'adinkra',
      font: 'serif',
    });
    const lifetime = new Date(payload.data.story.expiresAt).getTime() - Date.now();
    expect(lifetime).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(lifetime).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });

  it('rejects invalid video durations before creating an upload', async () => {
    const env = createEnvironment();
    const response = await app.request('/api/stories', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'video', contentType: 'video/mp4', durationSeconds: 31 }),
    }, env.bindings);
    expect(response.status).toBe(400);
    expect(env.uploads.size).toBe(0);
  });

  it('accepts story video upload tickets through 100 MiB only', async () => {
    const env = createEnvironment();
    const accepted = await app.request('/api/stories', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'video', contentType: 'video/mp4', size: 100 * 1024 * 1024,
        width: 3840, height: 2160, durationSeconds: 30,
      }),
    }, env.bindings);
    expect(accepted.status).toBe(201);
    expect((await accepted.json() as { data: { upload: { maxBytes: number } } }).data.upload.maxBytes)
      .toBe(100 * 1024 * 1024);

    const rejected = await app.request('/api/stories', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'video', contentType: 'video/mp4', size: 100 * 1024 * 1024 + 1,
        width: 3840, height: 2160, durationSeconds: 30,
      }),
    }, env.bindings);
    expect(rejected.status).toBe(400);
  });

  it('keeps an uploaded story private until finalization and rejects upload replay', async () => {
    const env = createEnvironment();
    const storyId = crypto.randomUUID();
    const create = await app.request('/api/stories', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'video',
        storyId,
        contentType: 'video/mp4',
        size: 12,
        width: 640,
        height: 480,
        caption: 'Kumoni',
        durationSeconds: 30,
      }),
    }, env.bindings);
    expect(create.status).toBe(201);
    const upload = (await create.json() as { data: { upload: { storyId: string; uploadUrl: string; contentType: string; thumbnailUploadUrl: string } } }).data.upload;
    expect(upload.storyId).toBe(storyId);
    const uploadUrl = new URL(upload.uploadUrl);
    expect(uploadUrl.searchParams.get('signature')).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const thumbnailUrl = new URL(upload.thumbnailUploadUrl);
    const thumbnailPut = await app.request(`${thumbnailUrl.pathname}${thumbnailUrl.search}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
      body: new Uint8Array([0xff, 0xd8, 0xff, 0x01]),
    }, env.bindings);
    expect(thumbnailPut.status).toBe(204);

    const put = await app.request(`${uploadUrl.pathname}${uploadUrl.search}`, {
      method: 'PUT',
      headers: { 'Content-Type': upload.contentType },
      body: new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]),
    }, env.bindings);
    expect(put.status).toBe(204);
    expect(env.stories).toHaveLength(0);
    expect(env.uploads.get(storyId)?.status).toBe('uploaded');
    const privateFeed = await app.request('/api/stories/feed', {
      headers: await authHeaders(ownerId),
    }, env.bindings);
    expect((await privateFeed.json() as { data: { recent: unknown[] } }).data.recent).toHaveLength(0);

    const finalize = await app.request(`/api/stories/${storyId}/finalize`, {
      method: 'POST',
      headers: await authHeaders(),
    }, env.bindings);
    expect(finalize.status).toBe(201);
    const result = await finalize.json() as { data: { story: { type: string; durationSeconds: number; mediaUrl: string } } };
    expect(result.data.story.type).toBe('video');
    expect(result.data.story.durationSeconds).toBe(30);
    expect(env.stories).toHaveLength(1);
    expect(env.media.size).toBe(2);
    const publicFeed = await app.request('/api/stories/feed', {
      headers: await authHeaders(ownerId),
    }, env.bindings);
    expect((await publicFeed.json() as { data: { recent: { stories: unknown[] }[] } }).data.recent[0].stories).toHaveLength(1);

    const replay = await app.request(`${uploadUrl.pathname}${uploadUrl.search}`, {
      method: 'PUT',
      headers: { 'Content-Type': upload.contentType },
      body: new Uint8Array([0]),
    }, env.bindings);
    expect(replay.status).toBe(401);
  });

  it('does not publish a story when R2 cannot verify its uploaded media', async () => {
    const env = createEnvironment([], { failStoryMediaVerification: true });
    const create = await app.request('/api/stories', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'photo', contentType: 'image/jpeg', size: 3, width: 20, height: 10 }),
    }, env.bindings);
    const upload = (await create.json() as { data: { upload: { storyId: string; uploadUrl: string; contentType: string } } }).data.upload;
    const url = new URL(upload.uploadUrl);
    const put = await app.request(`${url.pathname}${url.search}`, {
      method: 'PUT',
      headers: { 'Content-Type': upload.contentType },
      body: new Uint8Array([0xff, 0xd8, 0xff]),
    }, env.bindings);

    expect(put.status).toBe(500);
    expect(env.stories).toHaveLength(0);
    expect(env.media.size).toBe(0);
  });

  it('confirms an ambiguous D1 insert before returning success or deleting its media', async () => {
    const env = createEnvironment([], { failStoryInsertResultAfterCommit: true });
    const create = await app.request('/api/stories', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'photo', contentType: 'image/jpeg', size: 3, width: 20, height: 10 }),
    }, env.bindings);
    const upload = (await create.json() as { data: { upload: { storyId: string; uploadUrl: string; contentType: string } } }).data.upload;
    const url = new URL(upload.uploadUrl);
    const put = await app.request(`${url.pathname}${url.search}`, {
      method: 'PUT',
      headers: { 'Content-Type': upload.contentType },
      body: new Uint8Array([0xff, 0xd8, 0xff]),
    }, env.bindings);

    expect(put.status).toBe(204);
    const finalize = await app.request(`/api/stories/${upload.storyId}/finalize`, {
      method: 'POST',
      headers: await authHeaders(),
    }, env.bindings);
    expect(finalize.status).toBe(201);
    expect(env.stories).toHaveLength(1);
    expect(env.media.size).toBe(1);
    const result = await finalize.json() as { data: { story: { mediaUrl: string } } };
    const mediaUrl = new URL(result.data.story.mediaUrl);
    const mediaResponse = await app.request(`${mediaUrl.pathname}${mediaUrl.search}`, {
      headers: await authHeaders(),
    }, env.bindings);
    expect(mediaResponse.status).toBe(200);
    expect(new Uint8Array(await mediaResponse.arrayBuffer())).toEqual(new Uint8Array([0xff, 0xd8, 0xff]));
  });

  it('rejects upload MIME mismatches and enforces the daily story limit', async () => {
    const env = createEnvironment();
    const create = await app.request('/api/stories', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'photo', contentType: 'image/png', size: 1, width: 10, height: 10 }),
    }, env.bindings);
    const upload = (await create.json() as { data: { upload: { uploadUrl: string } } }).data.upload;
    const url = new URL(upload.uploadUrl);
    const mismatch = await app.request(`${url.pathname}${url.search}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
      body: new Uint8Array([1]),
    }, env.bindings);
    expect(mismatch.status).toBe(415);

    env.rate.set(viewerId, { started: Date.now(), count: 30 });
    const limited = await app.request('/api/stories', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'text', text: 'Trop de stories' }),
    }, env.bindings);
    expect(limited.status).toBe(429);
  });
});

describe('story feeds, privacy, and views', () => {
  it('returns stories grouped into recent and already-viewed contacts in one feed query', async () => {
    const env = createEnvironment([
      seedStory({ id: 'unseen' }),
      seedStory({ id: 'seen', user_id: 'owner-456', created_at: new Date(Date.now() + 1000).toISOString() }),
    ]);
    env.views.set('seen', new Set([viewerId]));
    const response = await app.request('/api/stories/feed', { headers: await authHeaders() }, env.bindings);
    expect(response.status).toBe(200);
    const result = await response.json() as { data: { myStories: unknown[]; recent: { stories: unknown[] }[]; viewed: { stories: unknown[] }[] } };
    expect(result.data.myStories).toHaveLength(0);
    expect(result.data.recent).toHaveLength(1);
    expect(result.data.recent[0].stories).toHaveLength(1);
    expect(result.data.viewed).toHaveLength(1);
    const feedQueries = env.statements.filter((sql) => sql.includes('view_counts'));
    expect(feedQueries).toHaveLength(1);
    expect(env.bindingCounts.get(feedQueries[0])).toBe((feedQueries[0].match(/\?/g) ?? []).length);
  });

  it('filters feed stories by contacts, except-list, and selected-list privacy', async () => {
    const env = createEnvironment([seedStory()]);
    env.privacy.set(ownerId, { mode: 'except', memberIds: [viewerId] });
    const hidden = await app.request('/api/stories/feed', { headers: await authHeaders() }, env.bindings);
    expect((await hidden.json() as { data: { recent: unknown[] } }).data.recent).toHaveLength(0);

    env.privacy.set(ownerId, { mode: 'selected', memberIds: [viewerId] });
    const included = await app.request('/api/stories/feed', { headers: await authHeaders() }, env.bindings);
    expect((await included.json() as { data: { recent: unknown[] } }).data.recent).toHaveLength(1);
  });

  it('returns a server cursor and only tombstones the viewer is still allowed to know about', async () => {
    const env = createEnvironment();
    env.privacy.set(ownerId, { mode: 'selected', memberIds: ['owner-456'] });
    env.storySyncEvents.push(
      { id: 2, story_id: 'own-deleted', author_id: viewerId, operation: 'delete' },
      { id: 3, story_id: 'contact-deleted', author_id: ownerId, operation: 'delete' },
    );
    const response = await app.request('/api/stories/feed?since=1', {
      headers: await authHeaders(),
    }, env.bindings);
    expect(response.status).toBe(200);
    const result = await response.json() as {
      data: { cursor: number; serverTime: string; tombstones: string[]; hasMore: boolean; formatVersion: number };
    };
    expect(result.data.cursor).toBe(3);
    expect(Number.isNaN(Date.parse(result.data.serverTime))).toBe(false);
    expect(result.data.tombstones).toEqual(['own-deleted']);
    expect(result.data.hasMore).toBe(false);
    expect(result.data.formatVersion).toBe(1);
  });

  it('rejects malformed story synchronization cursors', async () => {
    const env = createEnvironment();
    const response = await app.request('/api/stories/feed?since=not-a-cursor', {
      headers: await authHeaders(),
    }, env.bindings);
    expect(response.status).toBe(400);
    expect(response.headers.get('X-Request-ID')).toBeTruthy();
  });

  it('marks a story viewed idempotently and lets only its owner read viewers', async () => {
    const env = createEnvironment([seedStory()]);
    const headers = await authHeaders();
    const first = await app.request('/api/stories/story-1/view', { method: 'POST', headers }, env.bindings);
    const second = await app.request('/api/stories/story-1/view', { method: 'POST', headers }, env.bindings);
    const visibilityQuery = env.statements.find((sql) =>
      sql.includes('FROM stories AS s') && sql.includes('WHERE s.id = ?'),
    );
    expect(visibilityQuery).toBeDefined();
    expect(env.bindingCounts.get(visibilityQuery!)).toBe((visibilityQuery!.match(/\?/g) ?? []).length);
    expect((await first.json() as { data: { newlyViewed: boolean } }).data.newlyViewed).toBe(true);
    expect((await second.json() as { data: { newlyViewed: boolean } }).data.newlyViewed).toBe(false);

    const forbidden = await app.request('/api/stories/story-1/views', { headers }, env.bindings);
    expect(forbidden.status).toBe(404);
    const ownerViews = await app.request('/api/stories/story-1/views', {
      headers: await authHeaders(ownerId),
    }, env.bindings);
    expect(ownerViews.status).toBe(200);
    expect((await ownerViews.json() as { data: { count: number } }).data.count).toBe(1);
  });

  it('resolves view and deletion requests for stories that are already gone', async () => {
    const env = createEnvironment();
    const headers = await authHeaders();
    const view = await app.request('/api/stories/missing-story/view', {
      method: 'POST',
      headers,
    }, env.bindings);
    expect(view.status).toBe(200);
    expect(await view.json()).toMatchObject({
      data: { storyId: 'missing-story', viewed: true, newlyViewed: false },
    });

    const deletion = await app.request('/api/stories/missing-story', {
      method: 'DELETE',
      headers,
    }, env.bindings);
    expect(deletion.status).toBe(200);
    expect(await deletion.json()).toMatchObject({
      data: { storyId: 'missing-story', deleted: true },
    });
  });

  it('accepts privacy lists containing contacts only', async () => {
    const env = createEnvironment();
    const response = await app.request('/api/stories/privacy', {
      method: 'PATCH',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'selected', memberIds: [ownerId] }),
    }, env.bindings);
    expect(response.status).toBe(200);
    expect(env.privacy.get(viewerId)).toEqual({ mode: 'selected', memberIds: [ownerId] });

    const invalid = await app.request('/api/stories/privacy', {
      method: 'PATCH',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'selected', memberIds: ['stranger-123'] }),
    }, env.bindings);
    expect(invalid.status).toBe(400);
  });
});

describe('story expiry cleanup', () => {
  it('queues expired story media and removes its story record', async () => {
    const env = createEnvironment([
      seedStory({
        id: 'expired',
        media_key: 'stories/owner-123/expired.jpg',
        content_type: 'image/jpeg',
        type: 'photo',
        body: null,
        expires_at: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    env.media.set('stories/owner-123/expired.jpg', { bytes: new Uint8Array([1]), contentType: 'image/jpeg' });
    await purgeExpiredStories(env.bindings);
    expect(env.stories).toHaveLength(0);
    expect(env.cleanupKeys).toEqual(['stories/owner-123/expired.jpg']);
    expect(env.media.size).toBe(1);
  });
});
