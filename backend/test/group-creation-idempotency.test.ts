import { describe, expect, it } from 'vitest';
import { createAccessToken } from '../src/lib/jwt';
import { app } from '../src/index';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const creatorId = 'creator-123';
const clientId = '5e9f4ab1-9ae0-458b-a1ec-d0b44f125410';
const userIds = ['member-456', 'member-789'];

function meta(changes = 0) {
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

function createIdempotencyDatabase() {
  let group: {
    id: string;
    title: string;
    description: string;
    payloadHash: string;
  } | null = null;
  let insertCount = 0;

  const db = {
    prepare(sql: string) {
      let bindings: unknown[] = [];
      const statement = {
        get bindings() {
          return bindings;
        },
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        async first() {
          if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
          if (sql.includes('creation_payload_hash')) {
            return group
              ? { id: group.id, creation_payload_hash: group.payloadHash }
              : null;
          }
          if (sql.includes('SELECT archived, pinned, pinned_at')) {
            return {
              archived: 0,
              pinned: 0,
              pinned_at: null,
              muted_until: null,
              deleted_at: null,
              cleared_before_seq: 0,
            };
          }
          if (sql.includes('FROM conversations AS c')) {
            return group
              ? {
                id: group.id,
                type: 'group',
                title: group.title,
                description: group.description,
                updated_at: '2026-10-06T12:00:00.000Z',
                last_message_seq: 0,
                peer_user_id: null,
                last_message: null,
                last_message_at: null,
                last_message_sender_id: null,
                my_role: 'admin',
                member_count: 3,
                unread_count: 0,
                is_pinned: 0,
                pinned_at: null,
                is_muted: 0,
                is_archived: 0,
                is_deleted: 0,
                archived_at: null,
                deleted_at: null,
                cleared_before_seq: 0,
                muted_until: null,
                peer_avatar_url: null,
                avatar_version: 0,
                group_info_permission: 'admins',
              }
              : null;
          }
          return null;
        },
        async all() {
          if (sql.includes('FROM users WHERE id IN')) {
            return {
              success: true,
              results: userIds.map((id) => ({ id })),
              meta: meta(),
            };
          }
          return { success: true, results: [], meta: meta() };
        },
        async run() {
          return { success: true, results: [], meta: meta(1) };
        },
      };
      return statement;
    },
    async batch(statements: Array<{ sql: string; bindings: unknown[] }>) {
      const [conversation] = statements;
      const [id, title, description, , , payloadHash] = conversation.bindings as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      group = { id, title, description, payloadHash };
      insertCount += 1;
      return statements.map(() => ({ success: true, results: [], meta: meta(1) }));
    },
  };

  return {
    db: db as unknown as D1Database,
    get insertCount() {
      return insertCount;
    },
  };
}

async function authHeaders() {
  return {
    Authorization: `Bearer ${await createAccessToken(creatorId, jwtSecret)}`,
    'Content-Type': 'application/json',
  };
}

function environment(DB: D1Database) {
  return {
    DB,
    JWT_SECRET: jwtSecret,
    CONVERSATIONS: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response(null, { status: 200 }) }),
    } as unknown as DurableObjectNamespace,
  };
}

describe('group creation idempotency', () => {
  it('returns the original group on retry and rejects a changed payload', async () => {
    const database = createIdempotencyDatabase();
    const env = environment(database.db);
    const headers = await authHeaders();
    const payload = {
      type: 'group',
      title: 'Voyage à Accra',
      description: '',
      userIds,
      client_id: clientId,
    };

    const first = await app.request('/api/conversations', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    }, env);
    const firstBody = await first.text();
    const original = JSON.parse(firstBody) as { data: { conversation: { id: string } } };

    const retry = await app.request('/api/conversations', {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...payload, userIds: [...userIds].reverse() }),
    }, env);
    const retryBody = await retry.text();
    const retried = JSON.parse(retryBody) as { data: { conversation: { id: string } } };

    expect(first.status, firstBody).toBe(201);
    expect(retry.status, retryBody).toBe(200);
    expect(retried.data.conversation.id).toBe(original.data.conversation.id);
    expect(database.insertCount).toBe(1);

    const changedPayload = await app.request('/api/conversations', {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...payload, title: 'Autre groupe' }),
    }, env);
    expect(changedPayload.status).toBe(409);
    expect(await changedPayload.json()).toMatchObject({
      error: { code: 'IDEMPOTENCY_KEY_REUSED' },
    });
    expect(database.insertCount).toBe(1);
  });
});
