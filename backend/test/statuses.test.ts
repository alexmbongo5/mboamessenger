import { describe, expect, it } from 'vitest';
import { createAccessToken } from '../src/lib/jwt';
import { app } from '../src/index';
import { purgeExpiredStatuses } from '../src/routes/statuses';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const userId = 'status-owner-123';

type TestStatus = {
  id: string;
  user_id: string;
  display_name: string;
  avatar_url: string | null;
  body: string | null;
  media_type: 'image' | 'video' | null;
  media_key: string | null;
  created_at: string;
  expires_at: string;
};

function d1Result(changes = 0) {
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

function createEnvironment(initialStatuses: TestStatus[] = []) {
  const statuses = [...initialStatuses];
  const mediaObjects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const db = {
    prepare(sql: string) {
      let bindings: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        async first() {
          if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
          if (sql.includes('WHERE s.id = ? AND s.user_id = ?')) {
            return statuses.find(
              (status) => status.id === bindings[0] && status.user_id === bindings[1],
            ) ?? null;
          }
          if (sql.includes('SELECT media_key, media_type')) {
            const status = statuses.find((item) => item.id === bindings[0]);
            return status?.media_key && status.media_type
              ? { media_key: status.media_key, media_type: status.media_type }
              : null;
          }
          if (sql.includes('SELECT media_key FROM status_updates')) {
            const status = statuses.find(
              (item) => item.id === bindings[0] && item.user_id === bindings[1],
            );
            return status ? { media_key: status.media_key } : null;
          }
          return null;
        },
        async all() {
          return {
            success: true,
            results: statuses.filter((status) => new Date(status.expires_at).getTime() > Date.now()),
            meta: d1Result(),
          };
        },
        async run() {
          if (sql.includes('INSERT INTO status_updates')) {
            const hasMedia = bindings.length === 6;
            statuses.push({
              id: String(bindings[0]),
              user_id: String(bindings[1]),
              display_name: 'Amina N.',
              avatar_url: null,
              body: (hasMedia ? bindings[2] : bindings[2]) as string | null,
              media_type: hasMedia ? bindings[3] as 'image' | 'video' : null,
              media_key: hasMedia ? bindings[4] as string : null,
              created_at: new Date().toISOString(),
              expires_at: String(bindings[hasMedia ? 5 : 3]),
            });
            return { success: true, results: [], meta: d1Result(1) };
          }
          if (sql.startsWith('DELETE FROM status_updates')) {
            const index = statuses.findIndex(
              (status) => status.id === bindings[0] && status.user_id === bindings[1],
            );
            if (index >= 0) statuses.splice(index, 1);
            return { success: true, results: [], meta: d1Result(index >= 0 ? 1 : 0) };
          }
          return { success: true, results: [], meta: d1Result() };
        },
      };
      return statement;
    },
  };
  const bucket = {
    async put(key: string, _value: unknown, options?: { httpMetadata?: { contentType?: string } }) {
      mediaObjects.set(key, {
        bytes: new TextEncoder().encode('mboa-media'),
        contentType: options?.httpMetadata?.contentType ?? 'application/octet-stream',
      });
      return {} as R2Object;
    },
    async head(key: string) {
      const media = mediaObjects.get(key);
      return media ? { size: media.bytes.byteLength } as R2Object : null;
    },
    async get(key: string, options?: { range?: R2Range }) {
      const media = mediaObjects.get(key);
      if (!media) return null;
      const offset = options?.range && 'offset' in options.range
        ? options.range.offset ?? 0
        : 0;
      const length = options?.range && 'length' in options.range
        ? options.range.length
        : undefined;
      const bytes = media.bytes.slice(offset, length === undefined ? undefined : offset + length);
      return {
        size: bytes.byteLength,
        httpMetadata: { contentType: media.contentType },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      } as R2ObjectBody;
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) mediaObjects.delete(key);
    },
  };

  return {
    db: db as unknown as D1Database,
    bucket: bucket as unknown as R2Bucket,
    statuses,
    mediaObjects,
    bindings: {
      DB: db as unknown as D1Database,
      STATUS_MEDIA: bucket as unknown as R2Bucket,
      JWT_SECRET: jwtSecret,
      CONVERSATIONS: {} as DurableObjectNamespace,
    },
  };
}

async function authorizationHeaders() {
  return { Authorization: `Bearer ${await createAccessToken(userId, jwtSecret)}` };
}

describe('status updates', () => {
  it('publishes text statuses that expire after 24 hours', async () => {
    const environment = createEnvironment();
    const response = await app.request(
      '/api/statuses',
      {
        method: 'POST',
        headers: { ...(await authorizationHeaders()), 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '  Une belle journée  ' }),
      },
      environment.bindings,
    );

    expect(response.status).toBe(201);
    const payload = await response.json() as {
      data: { status: StatusUpdatePayload };
    };
    expect(payload.data.status.text).toBe('Une belle journée');
    expect(payload.data.status.mediaType).toBeNull();
    const lifetime = new Date(payload.data.status.expiresAt).getTime() - Date.now();
    expect(lifetime).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(lifetime).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });

  it('rejects empty text without writing to D1', async () => {
    const environment = createEnvironment();
    const response = await app.request(
      '/api/statuses',
      {
        method: 'POST',
        headers: { ...(await authorizationHeaders()), 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '   ' }),
      },
      environment.bindings,
    );

    expect(response.status).toBe(400);
    expect(environment.statuses).toHaveLength(0);
  });

  it('stores media in R2 and serves it through an expiring signed URL', async () => {
    const environment = createEnvironment();
    const form = new FormData();
    form.append('media', new File(['photo-bytes'], 'photo.png', { type: 'image/png' }));
    form.append('text', 'Un moment lumineux');
    const response = await app.request(
      '/api/statuses/media',
      { method: 'POST', headers: await authorizationHeaders(), body: form },
      environment.bindings,
    );

    expect(response.status).toBe(201);
    const payload = await response.json() as {
      data: { status: StatusUpdatePayload };
    };
    const status = payload.data.status;
    expect(status.mediaType).toBe('image');
    expect(status.text).toBe('Un moment lumineux');
    expect(environment.mediaObjects.size).toBe(1);

    const mediaUrl = new URL(status.mediaUrl as string);
    const mediaResponse = await app.request(
      `${mediaUrl.pathname}${mediaUrl.search}`,
      {},
      environment.bindings,
    );
    expect(mediaResponse.status).toBe(200);
    expect(mediaResponse.headers.get('Content-Type')).toBe('image/png');
    expect(new TextDecoder().decode(await mediaResponse.arrayBuffer())).toBe('mboa-media');

    const rangedResponse = await app.request(
      `${mediaUrl.pathname}${mediaUrl.search}`,
      { headers: { Range: 'bytes=1-3' } },
      environment.bindings,
    );
    expect(rangedResponse.status).toBe(206);
    expect(rangedResponse.headers.get('Content-Range')).toBe('bytes 1-3/10');
    expect(new TextDecoder().decode(await rangedResponse.arrayBuffer())).toBe('boa');
  });

  it('rejects media types outside the image and video allow-list', async () => {
    const environment = createEnvironment();
    const form = new FormData();
    form.append('media', new File(['not an image'], 'image.svg', { type: 'image/svg+xml' }));
    const response = await app.request(
      '/api/statuses/media',
      { method: 'POST', headers: await authorizationHeaders(), body: form },
      environment.bindings,
    );

    expect(response.status).toBe(415);
    expect(environment.mediaObjects.size).toBe(0);
    expect(environment.statuses).toHaveLength(0);
  });

  it('does not serve media after its signed URL is modified', async () => {
    const environment = createEnvironment();
    const form = new FormData();
    form.append('media', new File(['photo-bytes'], 'photo.png', { type: 'image/png' }));
    const response = await app.request(
      '/api/statuses/media',
      { method: 'POST', headers: await authorizationHeaders(), body: form },
      environment.bindings,
    );
    const payload = await response.json() as {
      data: { status: StatusUpdatePayload };
    };
    const mediaUrl = new URL(payload.data.status.mediaUrl as string);
    mediaUrl.searchParams.set('signature', 'invalid');

    const mediaResponse = await app.request(
      `${mediaUrl.pathname}${mediaUrl.search}`,
      {},
      environment.bindings,
    );
    expect(mediaResponse.status).toBe(401);
  });

  it('removes expired R2 objects before deleting their D1 records', async () => {
    const events: string[] = [];
    let pendingMediaKeys: (string | null)[] = ['statuses/expired/photo.jpg', null];
    const db = {
      prepare(sql: string) {
        return {
          async all() {
            return {
              success: true,
              results: pendingMediaKeys.slice(0, 1000).map((media_key) => ({ media_key })),
              meta: d1Result(),
            };
          },
          async run() {
            expect(sql).toContain('DELETE FROM status_updates');
            events.push('d1');
            const count = pendingMediaKeys.length;
            pendingMediaKeys = [];
            return { success: true, results: [], meta: d1Result(count) };
          },
        };
      },
    };
    const bucket = {
      async delete(keys: string | string[]) {
        events.push(`r2:${(Array.isArray(keys) ? keys : [keys]).join(',')}`);
      },
    };

    await purgeExpiredStatuses({
      DB: db as unknown as D1Database,
      STATUS_MEDIA: bucket as unknown as R2Bucket,
      JWT_SECRET: jwtSecret,
      CONVERSATIONS: {} as DurableObjectNamespace,
    });

    expect(events).toEqual(['r2:statuses/expired/photo.jpg', 'd1']);
  });
});

type StatusUpdatePayload = {
  text: string | null;
  mediaType: 'image' | 'video' | null;
  mediaUrl: string | null;
  expiresAt: string;
};
