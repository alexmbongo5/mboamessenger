import { describe, expect, it } from 'vitest';
import { app } from '../src/index';
import { createAccessToken } from '../src/lib/jwt';
import { signStatusMedia } from '../src/lib/status-signature';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const viewerId = 'viewer-1';
const storyId = 'story-1';
const mediaBytes = new Uint8Array([0xff, 0xd8, 0xff, 0x01]);

function makeEnvironment(storyExpiresAt: string, storyOwnerId = viewerId) {
  const storyRecord = {
    id: storyId,
    user_id: storyOwnerId,
    display_name: 'Viewer',
    is_verified: 0,
    avatar_url: null,
    type: 'photo',
    body: null,
    caption: null,
    media_key: 'stories/viewer/story.jpg',
    content_type: 'image/jpeg',
    background_color: null,
    pattern: null,
    font: null,
    duration_seconds: null,
    created_at: new Date().toISOString(),
    expires_at: storyExpiresAt,
    viewed: 0,
    view_count: 0,
  };
  const DB = {
    prepare(sql: string) {
      const statement = {
        bind(..._values: unknown[]) {
          return statement;
        },
        first: async () => {
          if (sql.includes('SELECT token_version, role, deleted_at FROM users')) {
            return { token_version: 0, role: 'user', deleted_at: null };
          }
          if (sql.includes('SELECT COALESCE(MAX(id), 0) AS cursor')) return { cursor: 1 };
          if (sql.includes('SELECT s.id, s.user_id, s.type, s.body, s.caption, s.background_color')) {
            return {
              id: storyId,
              user_id: storyOwnerId,
              type: 'photo',
              body: null,
              caption: null,
              background_color: null,
            };
          }
          if (sql.includes('SELECT media_key, content_type') && sql.includes('FROM stories')) {
            return {
              media_key: storyRecord.media_key,
              content_type: storyRecord.content_type,
              thumbnail_key: null,
            };
          }
          return null;
        },
        all: async () => ({
          success: true,
          results: sql.includes('FROM stories AS s') ? [storyRecord] : [],
        }),
        run: async () => ({ success: true, meta: { changes: 1 } }),
      };
      return statement;
    },
  } as unknown as D1Database;
  const STATUS_MEDIA = {
    get: async () => ({
      body: new Response(mediaBytes).body,
      size: mediaBytes.byteLength,
      httpMetadata: { contentType: 'image/jpeg' },
    }),
  } as unknown as R2Bucket;
  return { DB, STATUS_MEDIA, JWT_SECRET: jwtSecret };
}

async function authHeaders() {
  return { Authorization: `Bearer ${await createAccessToken(viewerId, jwtSecret)}` };
}

describe('Story media delivery', () => {
  it('keeps the signed media URL valid for the active story lifetime', async () => {
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const response = await app.request('/api/stories/feed?since=0', {
      headers: await authHeaders(),
    }, makeEnvironment(expiresAt) as never);

    expect(response.status).toBe(200);
    const payload = await response.json() as {
      data: { myStories: Array<{ mediaUrl: string }> };
    };
    const url = new URL(payload.data.myStories[0].mediaUrl);
    const expires = Number(url.searchParams.get('expires'));
    expect(expires).toBeGreaterThan(Math.floor(Date.now() / 1000) + 10 * 60);
    expect(expires).toBeLessThanOrEqual(Math.floor(Date.parse(expiresAt) / 1000));
  });

  it('serves a valid signed URL with or without a JWT and preserves media headers', async () => {
    const expires = Math.floor(Date.now() / 1000) + 60;
    const signature = await signStatusMedia(storyId, expires, jwtSecret);
    const path = `/api/stories/${storyId}/media?expires=${expires}&signature=${signature}`;
    const env = makeEnvironment(new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString());

    for (const headers of [{}, await authHeaders()]) {
      const response = await app.request(path, { headers }, env as never);
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('image/jpeg');
      expect(response.headers.get('Content-Length')).toBe(String(mediaBytes.byteLength));
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(mediaBytes);
    }
  });

  it('marks a story as viewed even when live feed notification delivery fails', async () => {
    const env = makeEnvironment(
      new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      'story-owner',
    ) as ReturnType<typeof makeEnvironment> & {
      CONVERSATIONS: DurableObjectNamespace;
    };
    env.CONVERSATIONS = {
      idFromName: () => 'story-owner',
      get: () => ({
        fetch: async () => {
          throw new Error('Inbox unavailable');
        },
      }),
    } as unknown as DurableObjectNamespace;
    const backgroundTasks: Promise<unknown>[] = [];
    const executionContext = {
      waitUntil: (promise: Promise<unknown>) => backgroundTasks.push(promise),
    };
    const response = await app.request(
      `/api/stories/${storyId}/view`,
      { method: 'POST', headers: await authHeaders() },
      env,
      executionContext as never,
    );

    expect(response.status).toBe(200);
    await Promise.all(backgroundTasks);
  });
});
