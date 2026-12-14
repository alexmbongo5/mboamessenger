import { describe, expect, it } from 'vitest';
import type { WorkerBindings } from '../src/env';
import { app } from '../src/index';
import { createAccessToken } from '../src/lib/jwt';
import { hashPassword, verifyPassword } from '../src/lib/password';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const profile = {
  id: 'user-123',
  username: 'amina',
  display_name: 'Amina',
  phone_number: 'internal:user-123',
  about: null as string | null,
  avatar_url: null as string | null,
  language: 'fr' as 'fr' | 'en',
};

function makeBindings(initialPassword = '', triggeredUserUpdateChanges = 1, username = profile.username): {
  bindings: WorkerBindings;
  failProfileReadbackAfterUpdate: () => void;
  getAvatarUrl: () => string | null;
  getStoredPassword: () => string;
  setPendingAvatarUpload: (upload: {
    user_id: string;
    avatar_key: string;
    content_type: string;
    expires_at: number;
  }) => void;
} {
  const currentProfile = { ...profile, username };
  let profileWasUpdated = false;
  let failProfileReadbackAfterUpdate = false;
  let upload: {
    user_id: string;
    avatar_key: string;
    content_type: string;
    expires_at: number;
  } | null = null;
  let storedPassword = initialPassword;
  const db = {
    prepare(sql: string) {
      return {
        bind(...bindings: unknown[]) {
          return {
            sql,
            bindings,
            first: async () => {
              if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
              if (sql.includes('FROM users') && profileWasUpdated && failProfileReadbackAfterUpdate) {
                throw new Error('Simulated profile readback failure');
              }
              if (sql.includes('SELECT request_count')) return { request_count: 1 };
              if (sql.includes('FROM profile_avatar_uploads')) return upload;
              if (sql.includes('SELECT password_hash')) return { password_hash: storedPassword };
              if (sql.includes('SELECT avatar_url')) return { avatar_url: currentProfile.avatar_url };
              if (sql.includes('FROM users')) return { ...currentProfile };
              return null;
            },
            run: async () => {
              if (sql.includes('INSERT INTO language_update_rate_limits')) {
                return { success: true, meta: { changes: 1 } };
              }
              if (sql.includes('UPDATE users SET language')) {
                currentProfile.language = String(bindings[0]) as 'fr' | 'en';
              }
              if (sql.includes('UPDATE users SET display_name')) {
                currentProfile.display_name = String(bindings[0]);
                currentProfile.about = bindings[1] ? String(bindings[1]) : null;
              }
              if (sql.includes('UPDATE users SET display_name') || sql.includes('UPDATE users SET language')) {
                profileWasUpdated = true;
              }
              if (sql.includes('UPDATE users SET avatar_url')) currentProfile.avatar_url = String(bindings[0]);
              if (sql.includes('DELETE FROM profile_avatar_uploads')) upload = null;
              if (sql.includes('INSERT INTO profile_avatar_uploads')) {
                upload = {
                  user_id: String(bindings[1]),
                  avatar_key: String(bindings[2]),
                  content_type: String(bindings[3]),
                  expires_at: Number(bindings[4]),
                };
              }
              if (sql.includes('UPDATE users SET password_hash')) storedPassword = String(bindings[0]);
              const changes = sql.includes('UPDATE users SET avatar_url')
                || sql.includes('UPDATE users SET display_name')
                || sql.includes('UPDATE users SET language')
                ? triggeredUserUpdateChanges
                : 1;
              return { success: true, meta: { changes } };
            },
            all: async () => ({ success: true, results: [] }),
          };
        },
      };
    },
    batch: async (statements: { sql?: string; bindings?: unknown[] }[]) => {
      for (const statement of statements) {
        if (statement.sql?.includes('UPDATE users SET avatar_url')) {
          currentProfile.avatar_url = String(statement.bindings?.[0]);
        }
        if (statement.sql?.includes('DELETE FROM profile_avatar_uploads')) upload = null;
      }
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    },
  };
  const bucket = {
    put: async () => undefined,
    get: async () => null,
    delete: async () => undefined,
  };
  return {
    bindings: {
      DB: db as unknown as D1Database,
      JWT_SECRET: jwtSecret,
      STATUS_MEDIA: bucket as unknown as R2Bucket,
      CONVERSATIONS: {} as DurableObjectNamespace,
    },
    failProfileReadbackAfterUpdate: () => { failProfileReadbackAfterUpdate = true; },
    getAvatarUrl: () => currentProfile.avatar_url,
    getStoredPassword: () => storedPassword,
    setPendingAvatarUpload: (nextUpload) => { upload = nextUpload; },
  };
}

async function authenticatedHeaders() {
  return {
    Authorization: `Bearer ${await createAccessToken('user-123', jwtSecret)}`,
    'Content-Type': 'application/json',
  };
}

describe('profile routes', () => {
  it('returns and updates only the authenticated user profile', async () => {
    const { bindings } = makeBindings();
    const headers = await authenticatedHeaders();
    const getResponse = await app.request('/api/me', { headers }, bindings);
    expect(getResponse.status).toBe(200);
    expect(await getResponse.json()).toMatchObject({
      data: { user: { id: 'user-123', username: 'amina', displayName: 'Amina' } },
    });

    const updateResponse = await app.request('/api/me', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ displayName: 'Amina N.', about: 'Salut !' }),
    }, bindings);
    expect(updateResponse.status).toBe(200);
    expect(await updateResponse.json()).toMatchObject({
      data: { user: { displayName: 'Amina N.', about: 'Salut !' } },
    });
  });

  it('rejects invalid profile data and unauthenticated changes', async () => {
    const { bindings } = makeBindings();
    const invalid = await app.request('/api/me', {
      method: 'PATCH',
      headers: await authenticatedHeaders(),
      body: JSON.stringify({ displayName: '', about: 'x'.repeat(141) }),
    }, bindings);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      request_id: expect.any(String),
    });

    const unauthorized = await app.request('/api/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Amina', about: '' }),
    }, bindings);
    expect(unauthorized.status).toBe(401);
  });

  it('updates and returns a supported profile language', async () => {
    const { bindings } = makeBindings();
    const response = await app.request('/api/me', {
      method: 'PATCH',
      headers: await authenticatedHeaders(),
      body: JSON.stringify({ language: 'en' }),
    }, bindings);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { user: { language: 'en' } },
    });

    const invalid = await app.request('/api/me', {
      method: 'PATCH',
      headers: await authenticatedHeaders(),
      body: JSON.stringify({ language: 'ar' }),
    }, bindings);
    expect(invalid.status).toBe(400);
  });

  it('returns a successful update without reading the profile again after writing', async () => {
    const { bindings, failProfileReadbackAfterUpdate } = makeBindings('', 4);
    failProfileReadbackAfterUpdate();
    const response = await app.request('/api/me', {
      method: 'PATCH',
      headers: await authenticatedHeaders(),
      body: JSON.stringify({ displayName: 'Amina N.' }),
    }, bindings);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { user: { displayName: 'Amina N.' } },
    });
  });

  it('issues a one-use upload URL and stores an avatar after a matching PUT', async () => {
    const { bindings, getAvatarUrl } = makeBindings('', 4);
    const headers = await authenticatedHeaders();
    const tokenResponse = await app.request('/api/me/avatar-upload', {
      method: 'POST',
      headers,
      body: JSON.stringify({ contentType: 'image/png' }),
    }, bindings);
    expect(tokenResponse.status).toBe(201);
    const { data } = await tokenResponse.json() as { data: { uploadUrl: string } };
    const uploadUrl = new URL(data.uploadUrl);
    expect(uploadUrl.pathname).toMatch(/^\/api\/me\/avatar-upload\/[0-9a-f-]{72}$/i);

    const putResponse = await app.request(uploadUrl.pathname, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: new Uint8Array([137, 80, 78, 71]),
    }, bindings);
    expect(putResponse.status).toBe(200);
    expect(getAvatarUrl()).toMatch(/^http:\/\/localhost\/api\/profile-avatars\/user-123\/[0-9a-f-]{36}$/i);

    const reused = await app.request(uploadUrl.pathname, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: new Uint8Array([1]),
    }, bindings);
    expect(reused.status).toBe(401);
  });

  it('prevents the official account from requesting a profile avatar upload', async () => {
    const { bindings, setPendingAvatarUpload } = makeBindings('', 1, 'mboa.messenger');
    const headers = await authenticatedHeaders();
    const response = await app.request('/api/me/avatar-upload', {
      method: 'POST',
      headers,
      body: JSON.stringify({ contentType: 'image/png' }),
    }, bindings);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'OFFICIAL_ACCOUNT_PROTECTED' },
    });

    const uploadId = '123e4567-e89b-42d3-a456-426614174000';
    setPendingAvatarUpload({
      user_id: 'user-123',
      avatar_key: `profile-avatars/user-123/${uploadId}`,
      content_type: 'image/png',
      expires_at: Date.now() + 60_000,
    });
    const existingUpload = await app.request(`/api/me/avatar-upload/${'a'.repeat(72)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: new Uint8Array([137, 80, 78, 71]),
    }, bindings);

    expect(existingUpload.status).toBe(403);
    expect(await existingUpload.json()).toMatchObject({
      error: { code: 'OFFICIAL_ACCOUNT_PROTECTED' },
    });
  });

  it('rejects upload content whose MIME type does not match its capability', async () => {
    const { bindings } = makeBindings();
    const headers = await authenticatedHeaders();
    const tokenResponse = await app.request('/api/me/avatar-upload', {
      method: 'POST',
      headers,
      body: JSON.stringify({ contentType: 'image/png' }),
    }, bindings);
    const { data } = await tokenResponse.json() as { data: { uploadUrl: string } };
    const response = await app.request(new URL(data.uploadUrl).pathname, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
      body: new Uint8Array([1]),
    }, bindings);
    expect(response.status).toBe(415);
  });
});

describe('password change route', () => {
  it('verifies the current password and replaces its stored hash', async () => {
    const oldHash = await hashPassword('old-password');
    const { bindings, getStoredPassword } = makeBindings(oldHash);
    const response = await app.request('/api/auth/change-password', {
      method: 'POST',
      headers: await authenticatedHeaders(),
      body: JSON.stringify({ currentPassword: 'old-password', newPassword: 'new-password' }),
    }, bindings);
    expect(response.status).toBe(200);
    await expect(verifyPassword('new-password', getStoredPassword())).resolves.toBe(true);
  });

  it('rejects a password change when the current password is wrong', async () => {
    const { bindings } = makeBindings(await hashPassword('old-password'));
    const response = await app.request('/api/auth/change-password', {
      method: 'POST',
      headers: await authenticatedHeaders(),
      body: JSON.stringify({ currentPassword: 'not-the-password', newPassword: 'new-password' }),
    }, bindings);
    expect(response.status).toBe(401);
  });
});

describe('account deletion route', () => {
  it('requires the correct password before deleting the account', async () => {
    const { bindings } = makeBindings(await hashPassword('account-password'));
    const response = await app.request('/api/me', {
      method: 'DELETE',
      headers: await authenticatedHeaders(),
      body: JSON.stringify({ password: 'wrong-password' }),
    }, bindings);
    expect(response.status).toBe(401);
  });

  it('deletes the account after explicit password confirmation', async () => {
    const { bindings } = makeBindings(await hashPassword('account-password'));
    const response = await app.request('/api/me', {
      method: 'DELETE',
      headers: await authenticatedHeaders(),
      body: JSON.stringify({ password: 'account-password' }),
    }, bindings, {
      waitUntil: (promise: Promise<unknown>) => { void promise; },
    } as ExecutionContext);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { deleted: true } });
  });
});
