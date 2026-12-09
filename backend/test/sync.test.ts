import { describe, expect, it } from 'vitest';
import { createAccessToken } from '../src/lib/jwt';
import { app } from '../src/index';

const jwtSecret = 'mboa-offline-sync-test-secret-with-at-least-32-bytes';

function makeBindings(events: {
  id: number;
  entity_type: 'conversation' | 'message' | 'user';
  entity_id: string;
  conversation_id: string | null;
  operation: 'upsert' | 'delete';
}[], user?: {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  keep_archived: number;
  language: 'fr' | 'en';
}) {
  const db = {
    prepare: (sql: string) => ({
      bind: (..._bindings: unknown[]) => ({
        first: async () => {
          if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
          return sql.includes('FROM users') ? user ?? null : null;
        },
        all: async () => ({
          success: true,
          results: sql.includes('FROM sync_events') ? events : [],
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: events.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        }),
      }),
    }),
  };
  return {
    DB: db as unknown as D1Database,
    JWT_SECRET: jwtSecret,
    CONVERSATIONS: {} as DurableObjectNamespace,
    STATUS_MEDIA: {} as R2Bucket,
  };
}

describe('offline synchronization API', () => {
  it('requires an authenticated session', async () => {
    const response = await app.request('/api/sync?since=0', {}, makeBindings([]));
    expect(response.status).toBe(401);
  });

  it('returns message tombstones and advances the per-user cursor', async () => {
    const token = await createAccessToken('user-123', jwtSecret);
    const bindings = makeBindings([{
      id: 12,
      entity_type: 'message',
      entity_id: 'message-deleted',
      conversation_id: 'conversation-123',
      operation: 'delete',
    }]);
    const response = await app.request('/api/sync?since=10', {
      headers: { Authorization: `Bearer ${token}` },
    }, bindings);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        events: [{
          cursor: 12,
          entity: 'message',
          action: 'delete',
          data: { id: 'message-deleted', conversationId: 'conversation-123' },
        }],
        nextCursor: 12,
        hasMore: false,
      },
    });

  });

  it('includes the account language in synchronized user data', async () => {
    const token = await createAccessToken('user-123', jwtSecret);
    const bindings = makeBindings([{
      id: 13,
      entity_type: 'user',
      entity_id: 'user-123',
      conversation_id: null,
      operation: 'upsert',
    }], {
      id: 'user-123',
      username: 'amina',
      display_name: 'Amina',
      avatar_url: null,
      keep_archived: 1,
      language: 'en',
    });
    const response = await app.request('/api/sync?since=12', {
      headers: { Authorization: `Bearer ${token}` },
    }, bindings);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        events: [{
          entity: 'user',
          action: 'upsert',
          data: { id: 'user-123', language: 'en' },
        }],
      },
    });
  });
});
