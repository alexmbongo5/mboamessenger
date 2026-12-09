import { describe, expect, it } from 'vitest';
import { createAccessToken } from '../src/lib/jwt';
import { app } from '../src/index';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';

describe('GET /api/conversations/direct/by-user/:userId', () => {
  it('checks for an existing direct conversation without creating one', async () => {
    const requesterId = `requester-${crypto.randomUUID()}`;
    const recipientId = `recipient-${crypto.randomUUID()}`;
    const statements: string[] = [];
    const DB = {
      prepare(sql: string) {
        statements.push(sql);
        return {
          bind() {
            return {
              first: async () => {
                if (sql.includes('SELECT token_version, role, deleted_at FROM users')) {
                  return { token_version: 0, role: 'user', deleted_at: null };
                }
                if (sql.includes('SELECT id FROM users WHERE id = ?')) return { id: recipientId };
                return null;
              },
              all: async () => ({ success: true, results: [], meta: { changes: 0 } }),
            };
          },
        };
      },
    } as unknown as D1Database;
    const token = await createAccessToken(requesterId, jwtSecret);
    const response = await app.request(
      `/api/conversations/direct/by-user/${recipientId}`,
      { headers: { Authorization: `Bearer ${token}` } },
      {
        DB,
        JWT_SECRET: jwtSecret,
        CONVERSATIONS: {} as DurableObjectNamespace,
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { conversation: null } });
    expect(statements.some((sql) => sql.includes('INSERT INTO conversations'))).toBe(false);
    expect(statements.some((sql) => sql.includes('c.pair_key = ?'))).toBe(true);
  });
});
