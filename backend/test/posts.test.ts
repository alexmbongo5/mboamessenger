import { describe, expect, it } from 'vitest';
import { app } from '../src/index';
import { createAccessToken } from '../src/lib/jwt';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const viewerId = 'viewer-1';

function postRecord(id: string, createdAt: string) {
  return {
    id,
    author_id: `author-${id}`,
    body: `Post ${id}`,
    caption: null,
    created_at: createdAt,
    updated_at: createdAt,
    display_name: `Author ${id}`,
    username: `author-${id}`,
    avatar_url: null,
    is_verified: 0,
    is_official: 0,
    like_count: 2,
    comment_count: 1,
    is_liked: 0,
  };
}

function makeEnvironment(feedRecords = [
  postRecord('post-2', '2026-11-24T12:00:00.000Z'),
  postRecord('post-1', '2026-11-24T11:00:00.000Z'),
]) {
  const statements: string[] = [];
  const DB = {
    prepare(sql: string) {
      statements.push(sql);
      return {
        bind(..._values: unknown[]) {
          return {
            first: async () => sql.includes('SELECT token_version, role, deleted_at FROM users')
              ? { token_version: 0, role: 'user', deleted_at: null }
              : null,
            all: async () => ({
              success: true,
              results: sql.includes('FROM posts AS p JOIN users AS u')
                ? feedRecords
                : [],
            }),
            run: async () => ({ success: true, meta: { changes: 1 } }),
          };
        },
      };
    },
  } as unknown as D1Database;
  const bindings = { DB, JWT_SECRET: jwtSecret };
  return { bindings, statements };
}

async function authHeaders() {
  return { Authorization: `Bearer ${await createAccessToken(viewerId, jwtSecret)}` };
}

function makeMediaUploadEnvironment(mediaType: 'image' | 'video') {
  const storedMedia = new Map<string, Uint8Array>();
  const DB = {
    prepare(sql: string) {
      return {
        bind(..._values: unknown[]) {
          return {
            first: async () => {
              if (sql.includes('SELECT token_version, role, deleted_at FROM users')) {
                return { token_version: 0, role: 'user', deleted_at: null };
              }
              if (sql.includes('SELECT media_key, media_type, mime_type, size, expires_at')) {
                return {
                  media_key: 'posts/media-1',
                  media_type: mediaType,
                  mime_type: 'image/jpeg',
                  size: 4,
                  expires_at: Date.now() + 60_000,
                };
              }
              if (sql.includes('SELECT media_key, thumbnail_key, mime_type FROM post_media')) {
                return {
                  media_key: 'posts/media-1',
                  thumbnail_key: 'posts/media-1.thumb.jpg',
                  mime_type: mediaType === 'video' ? 'video/mp4' : 'image/jpeg',
                };
              }
              if (sql.includes('SELECT thumbnail_key, expires_at')) {
                return { thumbnail_key: 'posts/media-1.thumb.jpg', expires_at: Date.now() + 60_000 };
              }
              return null;
            },
            run: async () => ({ success: true, meta: { changes: 1 } }),
          };
        },
      };
    },
  } as unknown as D1Database;
  const STATUS_MEDIA = {
    async put(key: string, value: ArrayBuffer | ArrayBufferView) {
      const bytes = value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      storedMedia.set(key, bytes);
    },
    async head(key: string) {
      const bytes = storedMedia.get(key);
      return bytes ? { size: bytes.byteLength } as R2Object : null;
    },
    async get(key: string, options?: { range?: R2Range }) {
      const stored = storedMedia.get(key);
      if (!stored) return null;
      const offset = options?.range && 'offset' in options.range ? options.range.offset ?? 0 : 0;
      const length = options?.range && 'length' in options.range ? options.range.length : undefined;
      const bytes = stored.slice(offset, length === undefined ? undefined : offset + length);
      return {
        size: bytes.byteLength,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      } as R2ObjectBody;
    },
    async delete(key: string) {
      storedMedia.delete(key);
    },
  } as unknown as R2Bucket;
  return { bindings: { DB, JWT_SECRET: jwtSecret, STATUS_MEDIA }, storedMedia };
}

function makePostDeletionEnvironment(ownerId: string) {
  const deletionRequests = new Map<string, { post_id: string; requested_by: string }>();
  const cleanupKeys: string[] = [];
  let postExists = true;
  let postDeleteCount = 0;
  const DB = {
    prepare(sql: string) {
      let bindings: unknown[] = [];
      const statement = {
        sql,
        get bindings() { return bindings; },
        bind(...values: unknown[]) { bindings = values; return statement; },
        async first() {
          if (sql.includes('SELECT token_version, role, deleted_at FROM users')) {
            return { token_version: 0, role: 'user', deleted_at: null };
          }
          if (sql.includes('SELECT post_id, requested_by FROM post_deletion_requests')) {
            return deletionRequests.get(String(bindings[0])) ?? null;
          }
          if (sql.includes('SELECT p.author_id FROM posts AS p')) {
            return postExists && ownerId === String(bindings[1]) ? { author_id: ownerId } : null;
          }
          return null;
        },
        async all() {
          return sql.includes('SELECT media_key, thumbnail_key FROM post_media')
            ? { success: true, results: [{ media_key: 'posts/opaque-key', thumbnail_key: 'posts/opaque-thumb' }] }
            : { success: true, results: [] };
        },
        async run() {
          if (sql.includes('INSERT INTO post_deletion_requests')) {
            deletionRequests.set(String(bindings[0]), { post_id: String(bindings[1]), requested_by: String(bindings[2]) });
          }
          if (sql.includes('INSERT INTO media_cleanup')) cleanupKeys.push(String(bindings[0]));
          if (sql.includes('DELETE FROM posts WHERE id = ?')) {
            postExists = false;
            postDeleteCount += 1;
          }
          return { success: true, meta: { changes: 1 } };
        },
      };
      return statement;
    },
    async batch(statements: Array<{ run: () => Promise<{ success: boolean; meta: { changes: number } }> }>) {
      return Promise.all(statements.map((statement) => statement.run()));
    },
  } as unknown as D1Database;
  return {
    bindings: { DB, JWT_SECRET: jwtSecret, STATUS_MEDIA: { delete: async () => {} } },
    cleanupKeys,
    getPostDeleteCount: () => postDeleteCount,
  };
}

describe('Post routes', () => {
  it('requires authentication for the feed', async () => {
    const env = makeEnvironment();
    const response = await app.request('/api/posts', {}, env.bindings as never);
    expect(response.status).toBe(401);
  });

  it('returns a chronological cursor page and filters both directions of blocks in SQL', async () => {
    const env = makeEnvironment();
    const response = await app.request('/api/posts?limit=1', {
      headers: await authHeaders(),
    }, env.bindings as never);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        posts: [{ id: 'post-2', likeCount: 2, commentCount: 1 }],
        nextCursor: '2026-11-24T12:00:00.000Z|post-2',
      },
    });
    const feedQuery = env.statements.find((sql) => sql.includes('FROM posts AS p JOIN users AS u'));
    expect(feedQuery).toContain('b.blocker_id = ? AND b.blocked_id = p.author_id');
    expect(feedQuery).toContain('b.blocked_id = ? AND b.blocker_id = p.author_id');
    expect(feedQuery).toContain("u.username = 'mboa.messenger'");
    expect(feedQuery).toContain('ORDER BY p.created_at DESC, p.id DESC');
  });

  it('treats a post hidden by the bidirectional block filter as not found', async () => {
    const env = makeEnvironment([]);
    const response = await app.request('/api/posts/blocked-post', {
      headers: await authHeaders(),
    }, env.bindings as never);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: 'POST_NOT_FOUND' } });
  });

  it('accepts video upload tickets through 100 MiB and rejects larger files', async () => {
    const env = makeMediaUploadEnvironment('video');
    const headers = { ...(await authHeaders()), 'Content-Type': 'application/json' };
    const accepted = await app.request('/api/posts/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'video', mimeType: 'video/mp4', size: 100 * 1024 * 1024,
        width: 3840, height: 2160, durationSeconds: 180,
      }),
    }, env.bindings as never);
    expect(accepted.status).toBe(201);

    const rejected = await app.request('/api/posts/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'video', mimeType: 'video/mp4', size: 100 * 1024 * 1024 + 1,
        width: 3840, height: 2160, durationSeconds: 180,
      }),
    }, env.bindings as never);
    expect(rejected.status).toBe(400);
  });

  it('accepts a media upload when the transport omits Content-Length', async () => {
    const env = makeMediaUploadEnvironment('image');
    const request = new Request('https://api.mboamessenger.com/api/posts/uploads/media-1', {
      method: 'PUT',
      headers: { ...(await authHeaders()), 'Content-Type': 'image/jpeg' },
      body: new Uint8Array([0xff, 0xd8, 0xff, 0x01]),
    });

    expect(request.headers.has('Content-Length')).toBe(false);
    const response = await app.fetch(request, env.bindings as never);

    expect(response.status).toBe(204);
    expect(env.storedMedia.get('posts/media-1')).toHaveLength(4);
  });

  it('accepts a video thumbnail upload when the transport omits Content-Length', async () => {
    const env = makeMediaUploadEnvironment('video');
    const request = new Request('https://api.mboamessenger.com/api/posts/uploads/media-1/thumbnail', {
      method: 'PUT',
      headers: { ...(await authHeaders()), 'Content-Type': 'image/jpeg' },
      body: new Uint8Array([0xff, 0xd8, 0xff, 0x01]),
    });

    expect(request.headers.has('Content-Length')).toBe(false);
    const response = await app.fetch(request, env.bindings as never);

    expect(response.status).toBe(204);
    expect(env.storedMedia.get('posts/media-1.thumb.jpg')).toHaveLength(4);
  });

  it('serves byte ranges for post video playback', async () => {
    const env = makeMediaUploadEnvironment('video');
    env.storedMedia.set('posts/media-1', new Uint8Array([0, 1, 2, 3, 4, 5]));

    const response = await app.request('/api/posts/media/media-1', {
      headers: { Range: 'bytes=2-4' },
    }, env.bindings as never);

    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Type')).toBe('video/mp4');
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
    expect(response.headers.get('Content-Range')).toBe('bytes 2-4/6');
    expect(response.headers.get('Content-Length')).toBe('3');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([2, 3, 4]));
  });

  it('queues post media deletion once and accepts an idempotent replay', async () => {
    const env = makePostDeletionEnvironment(viewerId);
    const idempotencyKey = crypto.randomUUID();
    const executionContext = { waitUntil: (promise: Promise<unknown>) => { void promise; } };
    const request = async () => app.request('/api/posts/post-1', {
      method: 'DELETE',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ idempotencyKey }),
    }, env.bindings as never, executionContext as never);

    const first = await request();
    const replay = await request();

    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(env.getPostDeleteCount()).toBe(1);
    expect(env.cleanupKeys).toEqual(['posts/opaque-key']);
  });
});
