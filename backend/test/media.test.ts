import { describe, expect, it } from 'vitest';
import type { WorkerBindings } from '../src/env';
import { app } from '../src/index';
import { createAccessToken } from '../src/lib/jwt';
import { signMediaUrl } from '../src/lib/media-signature';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const userId = 'media-user-123';
const conversationId = 'conversation-123';

function result(changes = 1) {
  return {
    success: true,
    results: [],
    meta: {
      duration: 0,
      size_after: 0,
      rows_read: 0,
      rows_written: changes,
      last_row_id: 1,
      changed_db: changes > 0,
      changes,
    },
  };
}

function createEnvironment() {
  const records = new Map<string, {
    id: string;
    owner_id: string;
    conversation_id: string;
    type: string;
    media_key: string;
    thumb_key: string | null;
    mime_type: string;
    size: number;
    upload_expires_at: number;
    message_id: string | null;
  }>();
  const objects = new Map<string, Uint8Array>();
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
          if (sql.includes('FROM media') && sql.includes('EXISTS (')) return { allowed: 1 };
          if (sql.includes('FROM participants WHERE conversation_id = ? AND user_id = ?')) {
            return { allowed: 1 };
          }
          if (sql.includes('COALESCE(SUM(size), 0)')) return { used: 0 };
          if (sql.includes('FROM media WHERE id = ? AND message_id IS NULL')) {
            return records.get(String(bindings[0])) ?? null;
          }
          if (sql.includes("FROM media WHERE id = ? AND type = 'video' AND message_id IS NULL")) {
            return records.get(String(bindings[0])) ?? null;
          }
          if (sql.includes("type = 'video' AND message_id IS NOT NULL")) {
            const record = records.get(String(bindings[0]));
            return record?.message_id ? record : null;
          }
          if (sql.includes('FROM media WHERE id = ? AND message_id IS NOT NULL')) {
            const record = records.get(String(bindings[0]));
            return record?.message_id ? record : null;
          }
          return null;
        },
        async run() {
          if (sql.includes('INSERT INTO media (')) {
            const [
              id, owner_id, conversation_id, type, media_key, mime_type, size,
              _width, _height, _duration, _waveform, _fileName, _caption, thumb_key, upload_expires_at,
            ] = bindings as [string, string, string, string, string, string, number, unknown, unknown, unknown, unknown, unknown, unknown, string | null, number];
            records.set(id, {
              id, owner_id, conversation_id, type, media_key, thumb_key, mime_type, size, upload_expires_at, message_id: null,
            });
          }
          return result(1);
        },
        async all() {
          return { ...result(0), results: [] };
        },
      };
      return statement;
    },
  };
  const bucket = {
    async put(key: string, value: ReadableStream<Uint8Array>) {
      const bytes = new Uint8Array(await new Response(value).arrayBuffer());
      objects.set(key, bytes);
      return { key, size: bytes.byteLength };
    },
    async head(key: string) {
      const bytes = objects.get(key);
      return bytes ? { size: bytes.byteLength } : null;
    },
    async get(key: string, options?: { range?: R2Range }) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      const offset = options?.range && 'offset' in options.range ? options.range.offset ?? 0 : 0;
      const length = options?.range && 'length' in options.range ? options.range.length : undefined;
      const selected = bytes.slice(offset, length === undefined ? undefined : offset + length);
      return { body: new Blob([selected]).stream(), size: selected.byteLength };
    },
    async delete(key: string | string[]) {
      for (const item of Array.isArray(key) ? key : [key]) objects.delete(item);
    },
  };
  return {
    env: {
      DB: db as unknown as D1Database,
      JWT_SECRET: jwtSecret,
      STATUS_MEDIA: bucket as unknown as R2Bucket,
      CONVERSATIONS: {} as DurableObjectNamespace,
    } satisfies WorkerBindings,
    records,
    objects,
  };
}

async function authHeaders() {
  return { Authorization: `Bearer ${await createAccessToken(userId, jwtSecret)}` };
}

function imageUpload(size = 4) {
  return {
    conversationId,
    type: 'image',
    mimeType: 'image/jpeg',
    fileName: 'photo.jpg',
    size,
    width: 1200,
    height: 900,
  };
}

function videoUpload(size = 4) {
  return {
    conversationId,
    type: 'video',
    mimeType: 'video/mp4',
    fileName: 'clip.mp4',
    size,
    width: 1280,
    height: 720,
    durationSeconds: 180,
  };
}

function documentUpload(size = 4) {
  return {
    conversationId,
    type: 'document',
    mimeType: 'application/pdf',
    fileName: 'rapport.pdf',
    size,
  };
}

describe('message media upload API', () => {
  it('serves byte ranges for video playback in conversations', async () => {
    const { env, records, objects } = createEnvironment();
    const expiresAt = Date.now() + 60_000;
    const mediaId = 'video-media-123';
    const mediaKey = 'messages/video.mp4';
    records.set(mediaId, {
      id: mediaId,
      owner_id: userId,
      conversation_id: conversationId,
      type: 'video',
      media_key: mediaKey,
      thumb_key: null,
      mime_type: 'video/mp4',
      size: 6,
      upload_expires_at: expiresAt,
      message_id: 'message-123',
    });
    objects.set(mediaKey, new Uint8Array([0, 1, 2, 3, 4, 5]));
    const signature = await signMediaUrl('read', mediaId, userId, expiresAt, jwtSecret);
    const response = await app.request(
      `/api/media/${mediaId}/content?user=${userId}&expires=${expiresAt}&signature=${signature}`,
      { headers: { Range: 'bytes=2-4' } },
      env,
    );

    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Type')).toBe('video/mp4');
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
    expect(response.headers.get('Content-Range')).toBe('bytes 2-4/6');
    expect(response.headers.get('Content-Length')).toBe('3');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([2, 3, 4]));
  });

  it('does not allow byte ranges outside a conversation video', async () => {
    const { env, records, objects } = createEnvironment();
    const expiresAt = Date.now() + 60_000;
    const mediaId = 'video-media-123';
    const mediaKey = 'messages/video.mp4';
    records.set(mediaId, {
      id: mediaId,
      owner_id: userId,
      conversation_id: conversationId,
      type: 'video',
      media_key: mediaKey,
      thumb_key: null,
      mime_type: 'video/mp4',
      size: 6,
      upload_expires_at: expiresAt,
      message_id: 'message-123',
    });
    objects.set(mediaKey, new Uint8Array([0, 1, 2, 3, 4, 5]));
    const signature = await signMediaUrl('read', mediaId, userId, expiresAt, jwtSecret);
    const response = await app.request(
      `/api/media/${mediaId}/content?user=${userId}&expires=${expiresAt}&signature=${signature}`,
      { headers: { Range: 'bytes=6-8' } },
      env,
    );

    expect(response.status).toBe(416);
    expect(response.headers.get('Content-Range')).toBe('bytes */6');
  });

  it('creates an authenticated, size-limited signed upload and stores the bytes in R2', async () => {
    const { env, records, objects } = createEnvironment();
    const response = await app.request(
      '/api/uploads/sign',
      {
        method: 'POST',
        headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
        body: JSON.stringify(imageUpload()),
      },
      env,
    );
    expect(response.status).toBe(201);
    const payload = await response.json() as {
      data: { mediaId: string; uploadUrl: string; contentType: string; maxBytes: number };
    };
    expect(payload.data).toMatchObject({ contentType: 'image/jpeg', maxBytes: 16 * 1024 * 1024 });
    expect(records.has(payload.data.mediaId)).toBe(true);

    const bytes = new Uint8Array([1, 2, 3, 4]);
    const uploaded = await app.request(
      payload.data.uploadUrl,
      {
        method: 'PUT',
        headers: {
          ...(await authHeaders()),
          'Content-Type': 'image/jpeg',
          'Content-Length': String(bytes.byteLength),
        },
        body: bytes,
      },
      env,
    );
    expect(uploaded.status).toBe(204);
    expect(objects.get(records.get(payload.data.mediaId)!.media_key)).toEqual(bytes);
  });

  it('rejects executable extensions and MIME/extension mismatches', async () => {
    const { env } = createEnvironment();
    const executable = await app.request('/api/uploads/sign', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...imageUpload(), fileName: 'invoice.exe' }),
    }, env);
    expect(executable.status).toBe(415);
    expect(await executable.json()).toMatchObject({
      error: { code: 'DANGEROUS_FILE_TYPE' },
    });

    const mismatch = await app.request('/api/uploads/sign', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...imageUpload(), fileName: 'photo.png' }),
    }, env);
    expect(mismatch.status).toBe(415);
    expect(await mismatch.json()).toMatchObject({
      error: { code: 'UNSUPPORTED_MEDIA_TYPE' },
    });
  });

  it('rejects oversized uploads before issuing a signed URL', async () => {
    const { env, records } = createEnvironment();
    const response = await app.request('/api/uploads/sign', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify(imageUpload(16 * 1024 * 1024 + 1)),
    }, env);
    expect(response.status).toBe(413);
    expect(records.size).toBe(0);
    expect(await response.json()).toMatchObject({
      error: { code: 'MEDIA_TOO_LARGE' },
    });
  });

  it('signs a thumbnail upload for videos and stores the JPEG beside the video', async () => {
    const { env, records, objects } = createEnvironment();
    const response = await app.request('/api/uploads/sign', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify(videoUpload()),
    }, env);
    expect(response.status).toBe(201);
    const payload = await response.json() as {
      data: { mediaId: string; uploadUrl: string; thumbnailUploadUrl: string; thumbnailContentType: string };
    };
    expect(payload.data.thumbnailContentType).toBe('image/jpeg');
    expect(records.get(payload.data.mediaId)?.thumb_key).toBeTruthy();

    const bytes = new Uint8Array([1, 2, 3, 4]);
    const uploaded = await app.request(payload.data.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(bytes.byteLength) },
      body: bytes,
    }, env);
    expect(uploaded.status).toBe(204);

    const thumbnail = new Uint8Array([5, 6, 7]);
    const thumbnailUpload = await app.request(payload.data.thumbnailUploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(thumbnail.byteLength) },
      body: thumbnail,
    }, env);
    expect(thumbnailUpload.status).toBe(204);
    expect(objects.get(records.get(payload.data.mediaId)!.thumb_key!)).toEqual(thumbnail);

    records.get(payload.data.mediaId)!.message_id = 'message-123';
    const mediaLinks = await app.request(`/api/media/${payload.data.mediaId}`, {
      headers: await authHeaders(),
    }, env);
    expect(mediaLinks.status).toBe(200);
    const links = await mediaLinks.json() as { data: { thumbnailUrl: string } };
    const preview = await app.request(links.data.thumbnailUrl, {}, env);
    expect(preview.status, await preview.clone().text()).toBe(200);
    expect(preview.headers.get('Content-Type')).toBe('image/jpeg');
    expect(new Uint8Array(await preview.arrayBuffer())).toEqual(thumbnail);
  });

  it('rejects videos longer than three minutes', async () => {
    const { env, records } = createEnvironment();
    const response = await app.request('/api/uploads/sign', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...videoUpload(), durationSeconds: 181 }),
    }, env);
    expect(response.status).toBe(400);
    expect(records.size).toBe(0);
  });

  it('accepts supported documents and enforces the 50 MiB limit', async () => {
    const { env, records, objects } = createEnvironment();
    const response = await app.request('/api/uploads/sign', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify(documentUpload()),
    }, env);
    expect(response.status).toBe(201);
    const payload = await response.json() as {
      data: { mediaId: string; uploadUrl: string; contentType: string; maxBytes: number };
    };
    expect(payload.data).toMatchObject({
      contentType: 'application/pdf',
      maxBytes: 50 * 1024 * 1024,
    });
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const uploaded = await app.request(payload.data.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(bytes.byteLength) },
      body: bytes,
    }, env);
    expect(uploaded.status).toBe(204);
    expect(objects.get(records.get(payload.data.mediaId)!.media_key)).toEqual(bytes);

    const oversized = await app.request('/api/uploads/sign', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify(documentUpload(50 * 1024 * 1024 + 1)),
    }, env);
    expect(oversized.status).toBe(413);
  });

  it('blocks executable document extensions even when they claim a document MIME type', async () => {
    const { env, records } = createEnvironment();
    const response = await app.request('/api/uploads/sign', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...documentUpload(), fileName: 'facture.exe' }),
    }, env);
    expect(response.status).toBe(415);
    expect(await response.json()).toMatchObject({ error: { code: 'DANGEROUS_FILE_TYPE' } });
    expect(records.size).toBe(0);
  });

  it('rejects an upload whose signature or advertised byte length is invalid', async () => {
    const { env } = createEnvironment();
    const signResponse = await app.request('/api/uploads/sign', {
      method: 'POST',
      headers: { ...(await authHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify(imageUpload()),
    }, env);
    const signed = await signResponse.json() as { data: { uploadUrl: string } };
    const signedUrl = new URL(signed.data.uploadUrl);
    signedUrl.searchParams.set('signature', 'invalid');
    const invalidSignature = await app.request(signedUrl.toString(), {
      method: 'PUT',
      headers: {
        ...(await authHeaders()),
        'Content-Type': 'image/jpeg',
        'Content-Length': '4',
      },
      body: new Uint8Array([1, 2, 3, 4]),
    }, env);
    expect(invalidSignature.status).toBe(401);

    const wrongLength = await app.request(signed.data.uploadUrl, {
      method: 'PUT',
      headers: {
        ...(await authHeaders()),
        'Content-Type': 'image/jpeg',
        'Content-Length': '3',
      },
      body: new Uint8Array([1, 2, 3]),
    }, env);
    expect(wrongLength.status).toBe(400);
  });
});
