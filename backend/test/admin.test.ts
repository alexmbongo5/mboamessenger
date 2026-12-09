import { describe, expect, it } from 'vitest';
import type { WorkerBindings } from '../src/env';
import { app } from '../src/index';
import { createAccessToken } from '../src/lib/jwt';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';

function bindings(databaseRole: 'user' | 'admin'): WorkerBindings {
  const DB = {
    prepare: () => ({
      bind: () => ({
        first: async () => ({
          token_version: 0,
          role: databaseRole,
          deleted_at: null,
        }),
      }),
    }),
  } as unknown as D1Database;
  return { DB, JWT_SECRET: jwtSecret } as unknown as WorkerBindings;
}

describe('admin route authorization', () => {
  it('rejects a regular user before entering admin handlers', async () => {
    const token = await createAccessToken('user-123', jwtSecret);
    const response = await app.request(
      '/api/admin/users?q=am',
      { headers: { Authorization: `Bearer ${token}` } },
      bindings('user'),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'ADMIN_REQUIRED' },
    });
  });

  it('rejects an admin token when the current database role is not admin', async () => {
    const token = await createAccessToken('user-123', jwtSecret, 0, 'admin');
    const response = await app.request(
      '/api/admin/users?q=am',
      { headers: { Authorization: `Bearer ${token}` } },
      bindings('user'),
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: 'UNAUTHORIZED' },
    });
  });
});
