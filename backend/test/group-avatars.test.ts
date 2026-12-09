import { describe, expect, it } from 'vitest';
import type { WorkerBindings } from '../src/env';
import { app } from '../src/index';
import { createAccessToken } from '../src/lib/jwt';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const avatarId = '3f6b0804-834b-4cf5-9c17-0b0115ac837a';

function makeBindings(role: 'admin' | 'member' = 'admin', permission: 'admins' | 'members' = 'admins') {
  const uploads = new Map<string, {
    conversationId: string;
    userId: string;
    avatarKey: string;
    contentType: string;
    expiresAt: number;
    uploadedAt: number | null;
  }>();
  const storedObjects = new Map<string, { body: unknown; contentType: string }>();
  let currentAvatarKey: string | null = null;
  let currentAvatarUrl: string | null = null;
  let avatarVersion = 0;
  let groupInfoPermission = permission;
  const events: unknown[] = [];

  function result(changes = 1) {
    return { success: true, results: [], meta: { changes } };
  }

  function prepare(sql: string) {
    const statement = {
      sql,
      bindings: [] as unknown[],
      bind(...bindings: unknown[]) {
        this.bindings = bindings;
        return this;
      },
      async first() {
        if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
        if (sql.includes('SELECT c.type, c.title, c.avatar_key')) {
          return {
            type: 'group',
            title: 'Voyage à Accra',
            avatar_key: currentAvatarKey,
            avatar_version: avatarVersion,
            group_info_permission: groupInfoPermission,
            role,
          };
        }
        if (sql.includes('SELECT token_hash FROM group_avatar_uploads')) {
          const row = [...uploads.entries()].find(([, upload]) =>
            upload.conversationId === statement.bindings[0]
              && upload.userId === statement.bindings[1]
              && upload.avatarKey === statement.bindings[2]
              && upload.uploadedAt !== null
              && upload.uploadedAt > 0
              && upload.expiresAt > Number(statement.bindings[3]));
          return row ? { token_hash: row[0] } : null;
        }
        if (sql.includes('avatar_key, content_type, expires_at')) {
          const upload = uploads.get(String(statement.bindings[0]));
          return upload && upload.conversationId === statement.bindings[1]
            ? {
              avatar_key: upload.avatarKey,
              content_type: upload.contentType,
              expires_at: upload.expiresAt,
            }
            : null;
        }
        if (sql.includes('SELECT display_name FROM users')) return { display_name: 'Alex' };
        if (sql.includes('SELECT c.type, mine.role')) return { type: 'group', role };
        return null;
      },
      async all() {
        return { success: true, results: [], meta: { changes: 0 } };
      },
      async run() {
        const values = statement.bindings;
        if (sql.includes('INSERT INTO group_avatar_uploads')) {
          uploads.set(String(values[0]), {
            conversationId: String(values[1]),
            userId: String(values[2]),
            avatarKey: String(values[3]),
            contentType: String(values[4]),
            expiresAt: Number(values[5]),
            uploadedAt: null,
          });
        } else if (sql.includes('UPDATE group_avatar_uploads SET uploaded_at = 0')) {
          const upload = uploads.get(String(values[0]));
          if (!upload || upload.expiresAt <= Number(values[1]) || upload.uploadedAt !== null) return result(0);
          upload.uploadedAt = 0;
        } else if (sql.includes('UPDATE group_avatar_uploads SET uploaded_at = ?')) {
          const upload = uploads.get(String(values[1]));
          if (!upload || upload.uploadedAt !== 0) return result(0);
          upload.uploadedAt = Number(values[0]);
        } else if (sql.includes('INSERT INTO group_avatar_rate_limits')) {
          return result(1);
        } else if (sql.includes('UPDATE conversations') && sql.includes('SET group_info_permission')) {
          groupInfoPermission = String(values[0]) as 'admins' | 'members';
        } else if (sql.includes('UPDATE conversations') && sql.includes('SET avatar_key')) {
          currentAvatarKey = String(values[0]);
          currentAvatarUrl = String(values[1]);
          avatarVersion = Number(values[2]);
        } else if (sql.includes('INSERT INTO group_avatar_events')) {
          return result(1);
        }
        return result(1);
      },
    };
    return statement;
  }

  const DB = {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      const update = statements[0];
      if (update?.sql.includes('UPDATE conversations') && update.sql.includes('SET avatar_key')) {
        const values = update.bindings;
        if (Number(values[3]) !== avatarVersion) return [result(0)];
        const uploadHash = values[5];
        if (uploadHash && !uploads.has(String(uploadHash))) return [result(0)];
        currentAvatarKey = values[0] === null ? null : String(values[0]);
        currentAvatarUrl = values[1] === null ? null : String(values[1]);
        avatarVersion += 1;
        const results = [result(1)];
        if (statements[1]) {
          uploads.delete(String(statements[1].bindings[0]));
          results.push(result(1));
        }
        return results;
      }
      return statements.map(() => result());
    },
  } as unknown as D1Database;

  const STATUS_MEDIA = {
    async put(key: string, body: unknown, options: { httpMetadata: { contentType: string } }) {
      storedObjects.set(key, { body, contentType: options.httpMetadata.contentType });
    },
    async delete(key: string) {
      storedObjects.delete(key);
    },
  } as unknown as R2Bucket;
  const CONVERSATIONS = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (request: Request) => {
        events.push(await request.json());
        return Response.json({ onlineUserIds: [] });
      },
    }),
  } as unknown as DurableObjectNamespace;

  return {
    bindings: { DB, JWT_SECRET: jwtSecret, STATUS_MEDIA, CONVERSATIONS } satisfies WorkerBindings,
    storedObjects,
    events,
    getAvatar: () => ({ key: currentAvatarKey, url: currentAvatarUrl, version: avatarVersion }),
  };
}

async function authHeaders(userId = 'admin-123') {
  const token = await createAccessToken(userId, jwtSecret);
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

function requestWithExecutionContext(
  path: string,
  init: RequestInit,
  bindings: WorkerBindings,
) {
  return app.fetch(
    new Request(new URL(path, 'https://api.mboa.test'), init),
    bindings,
    { waitUntil: () => {} } as unknown as ExecutionContext,
  );
}

describe('group avatar management API', () => {
  it('issues a signed upload, stores the image, confirms it, and broadcasts the new version', async () => {
    const state = makeBindings();
    const headers = await authHeaders();
    const signResponse = await app.request(
      '/api/conversations/group-123/avatar-upload',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ contentType: 'image/jpeg' }),
      },
      state.bindings,
    );

    expect(signResponse.status).toBe(201);
    const signed = await signResponse.json() as {
      data: { avatarKey: string; uploadUrl: string; contentType: string };
    };
    expect(signed.data.contentType).toBe('image/jpeg');
    expect(new URL(signed.data.uploadUrl).pathname).toMatch(
      /^\/api\/conversations\/group-123\/avatar-upload\/[0-9a-f-]{72}$/i,
    );

    const uploadResponse = await app.request(signed.data.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
      body: new Uint8Array([1, 2, 3]),
    }, state.bindings);
    expect(uploadResponse.status).toBe(204);
    expect(state.storedObjects.get(`group-avatars/${signed.data.avatarKey}`)?.contentType).toBe('image/jpeg');

    const updateResponse = await requestWithExecutionContext('/api/conversations/group-123', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ avatarKey: signed.data.avatarKey }),
    }, state.bindings);
    expect(updateResponse.status).toBe(200);
    expect(state.getAvatar()).toMatchObject({
      key: signed.data.avatarKey,
      version: 1,
    });
    expect(state.getAvatar().url).toContain('?v=1');
    expect(state.events).toContainEqual(expect.objectContaining({
      type: 'group_updated',
      data: expect.objectContaining({
        avatarVersion: 1,
        actorName: 'Alex',
        systemMessage: 'Alex a changé l’icône du groupe',
      }),
    }));
  });

  it('denies members when group information is admin-only', async () => {
    const state = makeBindings('member');
    const response = await app.request(
      '/api/conversations/group-123/avatar-upload',
      {
        method: 'POST',
        headers: await authHeaders('member-456'),
        body: JSON.stringify({ contentType: 'image/png' }),
      },
      state.bindings,
    );

    expect(response.status).toBe(403);
  });

  it('allows a member to request an upload when the group permits member edits', async () => {
    const state = makeBindings('member', 'members');
    const response = await app.request(
      '/api/conversations/group-123/avatar-upload',
      {
        method: 'POST',
        headers: await authHeaders('member-456'),
        body: JSON.stringify({ contentType: 'image/png' }),
      },
      state.bindings,
    );

    expect(response.status).toBe(201);
  });

  it('rejects unsupported image types before issuing an upload URL', async () => {
    const state = makeBindings();
    const response = await app.request(
      '/api/conversations/group-123/avatar-upload',
      {
        method: 'POST',
        headers: await authHeaders(),
        body: JSON.stringify({ contentType: 'image/gif' }),
      },
      state.bindings,
    );

    expect(response.status).toBe(400);
  });

  it('keeps the existing direct-upload endpoint compatible during client rollout', async () => {
    const state = makeBindings();
    const formData = new FormData();
    formData.append(
      'file',
      new File([new Uint8Array([4, 5, 6])], 'group-avatar.png', { type: 'image/png' }),
    );
    const response = await requestWithExecutionContext(
      '/api/conversations/group-123/avatar',
      {
        method: 'POST',
        headers: { Authorization: (await authHeaders()).Authorization },
        body: formData,
      },
      state.bindings,
    );

    expect(response.status).toBe(200);
    expect(state.getAvatar()).toMatchObject({ version: 1 });
    expect(state.storedObjects.size).toBe(1);
  });

  it('removes the avatar and increments its version', async () => {
    const state = makeBindings();
    const headers = await authHeaders();
    const signedResponse = await app.request('/api/conversations/group-123/avatar-upload', {
      method: 'POST',
      headers,
      body: JSON.stringify({ contentType: 'image/webp' }),
    }, state.bindings);
    const { data: signed } = await signedResponse.json() as {
      data: { avatarKey: string; uploadUrl: string };
    };
    await app.request(signed.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/webp' },
      body: new Uint8Array([9, 8, 7]),
    }, state.bindings);
    await requestWithExecutionContext('/api/conversations/group-123', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ avatarKey: signed.avatarKey }),
    }, state.bindings);

    const response = await requestWithExecutionContext('/api/conversations/group-123', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ avatarKey: null }),
    }, state.bindings);
    expect(response.status).toBe(200);
    expect(state.getAvatar()).toMatchObject({ key: null, url: null, version: 2 });
    expect(state.events.at(-1)).toMatchObject({
      type: 'group_updated',
      data: {
        avatarVersion: 2,
        action: 'removed',
        systemMessage: 'Alex a supprimé l’icône du groupe',
      },
    });
  });
});
