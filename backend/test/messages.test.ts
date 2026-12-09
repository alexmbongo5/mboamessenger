import { describe, expect, it } from 'vitest';
import { createAccessToken } from '../src/lib/jwt';
import { app } from '../src/index';

const jwtSecret = 'mboa-message-deletion-test-secret-with-at-least-32-bytes';

type MessageFixture = {
  id: string;
  conversation_id: string;
  sender_id: string;
  created_at: string;
  deleted_for_all: number;
  conversation_type: 'direct' | 'group';
  role: 'member' | 'admin';
};

function makeBindings(fixtures: MessageFixture[]) {
  const statements: Array<{ sql: string; bindings: unknown[] }> = [];
  const events: unknown[] = [];
  const suppressed = new Set<string>();
  const deletedForAll = new Set<string>();
  const waits: Promise<unknown>[] = [];
  const makeResult = (changes: number) => ({
    success: true,
    results: [],
    meta: {
      duration: 0,
      size_after: 0,
      rows_read: 0,
      rows_written: changes,
      last_row_id: 0,
      changed_db: changes > 0,
      changes,
    },
  });
  const db = {
    prepare(sql: string) {
      return {
        bind(...bindings: unknown[]) {
          statements.push({ sql, bindings });
          return {
            sql,
            bindings,
            first: async () => {
              if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
              if (sql.includes('FROM messages AS m') && sql.includes('JOIN participants AS mine')) {
                const fixture = fixtures.find((item) =>
                  item.id === bindings[1] &&
                  (bindings[2] === null || item.conversation_id === bindings[2]) &&
                  (item.role === 'admin' || item.sender_id === 'member-123' || item.role === 'member'));
                return fixture && bindings[0] === 'member-123' ? fixture : null;
              }
              if (sql.includes('SELECT deleted_for_all FROM messages')) {
                return { deleted_for_all: deletedForAll.has(String(bindings[0])) ? 1 : 0 };
              }
              return null;
            },
            run: async () => {
              if (sql.includes('INSERT OR IGNORE INTO message_suppressions')) {
                const ids = JSON.parse(String(bindings[1])) as string[];
                const pending = ids.filter((id) => !suppressed.has(`${id}:${String(bindings[0])}`));
                pending.forEach((id) => suppressed.add(`${id}:${String(bindings[0])}`));
                return makeResult(pending.length);
              }
              return makeResult(1);
            },
            all: async () => {
              if (sql.includes('FROM messages AS m') && sql.includes('JOIN participants AS mine')) {
                const ids = bindings.slice(1, -2).map(String);
                const expectedConversationId = bindings[bindings.length - 1];
                return {
                  ...makeResult(0),
                  results: fixtures.filter((item) =>
                    bindings[0] === 'member-123' &&
                    ids.includes(item.id) &&
                    (expectedConversationId === null || item.conversation_id === expectedConversationId))
                    .map((item) => ({
                      ...item,
                      deleted_for_all: deletedForAll.has(item.id) ? 1 : item.deleted_for_all,
                    })),
                };
              }
              if (sql.includes('deleted_at = ?') && sql.includes('deleted_by = ?')) {
                const ids = JSON.parse(String(bindings[0])) as string[];
                const deletedBy = String(bindings[1]);
                return {
                  ...makeResult(0),
                  results: fixtures
                    .filter((item) => ids.includes(item.id) && deletedForAll.has(item.id))
                    .map((item) => ({ ...item, deleted_for_all: 1, deleted_by: deletedBy })),
                };
              }
              return { ...makeResult(0), results: [] };
            },
          };
        },
        all: async () => ({ ...makeResult(0), results: [] }),
      };
    },
    batch: async (prepared: Array<{ sql: string; bindings: unknown[] }>) => prepared.map((statement, index) => {
      if (index === 0 && statement.sql.includes('UPDATE messages')) {
        const ids = JSON.parse(String(statement.bindings[2])) as string[];
        const changed = ids.filter((id) => !deletedForAll.has(id));
        changed.forEach((id) => deletedForAll.add(id));
        return makeResult(changed.length);
      }
      return makeResult(1);
    }),
  };
  const namespace = {
    idFromName: (id: string) => id,
    get: () => ({
      fetch: async (request: Request) => {
        events.push(await request.json());
        return new Response(null, { status: 204 });
      },
    }),
  };
  const executionContext = {
    waitUntil: (promise: Promise<unknown>) => waits.push(promise),
  };
  return {
    bindings: {
      DB: db as unknown as D1Database,
      JWT_SECRET: jwtSecret,
      CONVERSATIONS: namespace as unknown as DurableObjectNamespace,
      STATUS_MEDIA: { delete: async () => {} } as unknown as R2Bucket,
      MESSAGE_DELETE_WINDOW_MS: String(2 * 60 * 60 * 1000),
    },
    statements,
    events,
    suppressed,
    waits,
    executionContext: executionContext as unknown as ExecutionContext,
  };
}

function fixture(overrides: Partial<MessageFixture> = {}): MessageFixture {
  return {
    id: 'message-1',
    conversation_id: 'conversation-1',
    sender_id: 'member-123',
    created_at: new Date(Date.now() - 60_000).toISOString(),
    deleted_for_all: 0,
    conversation_type: 'direct',
    role: 'member',
    ...overrides,
  };
}

async function deleteRequest(
  path: string,
  bindings: ReturnType<typeof makeBindings>,
  userId = 'member-123',
) {
  const token = await createAccessToken(userId, jwtSecret);
  return app.request(
    path,
    { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
    bindings.bindings,
    bindings.executionContext,
  );
}

describe('message deletion API', () => {
  it('hides a message only for the requesting user and is idempotent', async () => {
    const state = makeBindings([fixture()]);
    const first = await deleteRequest(
      '/api/messages/message-1?scope=me&conversationId=conversation-1',
      state,
    );
    const second = await deleteRequest(
      '/api/messages/message-1?scope=me&conversationId=conversation-1',
      state,
    );

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(state.suppressed.has('message-1:member-123')).toBe(true);
    expect(state.events).toHaveLength(1);
    expect(state.events[0]).toMatchObject({
      type: 'message_deleted',
      data: { scope: 'me', targetUserId: 'member-123' },
    });
  });

  it('rejects a single-message deletion when the supplied conversation does not match', async () => {
    const state = makeBindings([fixture()]);
    const response = await deleteRequest(
      '/api/messages/message-1?scope=me&conversationId=another-conversation',
      state,
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: 'MESSAGE_NOT_FOUND' },
    });
    expect(state.suppressed.size).toBe(0);
  });

  it('rejects delete-for-everyone after the configured window', async () => {
    const state = makeBindings([fixture({
      created_at:       new Date(Date.now() - 2.5 * 60 * 60 * 1000).toISOString(),
    })]);
    const response = await deleteRequest('/api/messages/message-1?scope=all', state);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'DELETE_WINDOW_EXPIRED' },
    });
    expect(state.events).toHaveLength(0);
  });

  it('deletes for everyone idempotently without rebroadcasting', async () => {
    const state = makeBindings([fixture()]);
    const first = await deleteRequest('/api/messages/message-1?scope=all', state);
    const second = await deleteRequest('/api/messages/message-1?scope=all', state);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(state.events).toHaveLength(1);
  });

  it('rejects delete-for-everyone by a non-sender who is not a group admin', async () => {
    const state = makeBindings([fixture({ sender_id: 'member-456' })]);
    const response = await deleteRequest('/api/messages/message-1?scope=all', state);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'MESSAGE_DELETE_FORBIDDEN' },
    });
    expect(state.events).toHaveLength(0);
  });

  it('allows a group admin to delete another member’s message for everyone', async () => {
    const state = makeBindings([fixture({
      sender_id: 'member-456',
      created_at: new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
      conversation_type: 'group',
      role: 'admin',
    })]);
    const response = await deleteRequest('/api/messages/message-1?scope=all', state);

    expect(response.status).toBe(200);
    expect(state.events).toContainEqual({
      type: 'message_deleted',
      data: {
        conversationId: 'conversation-1',
        messageId: 'message-1',
        messageIds: ['message-1'],
        userId: 'member-123',
        scope: 'all',
      },
    });
    expect(state.statements.some(({ sql }) =>
      sql.includes("body = 'Ce message a été supprimé'") &&
      sql.includes('deleted_for_all = 1'),
    )).toBe(true);
    expect(state.statements.some(({ sql }) => sql.includes('INSERT INTO media_cleanup'))).toBe(true);
    expect(state.statements.some(({ sql }) => sql.includes('DELETE FROM media'))).toBe(true);
    await Promise.all(state.waits);
  });

  it('requires a valid scope and atomically refuses mixed bulk permissions', async () => {
    const state = makeBindings([
      fixture(),
      fixture({ id: 'message-2', sender_id: 'member-456' }),
    ]);
    const missingScope = await deleteRequest('/api/messages/message-1', state);
    const bulk = await app.request(
      '/api/messages/bulk-delete',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${await createAccessToken('member-123', jwtSecret)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ids: ['message-1', 'message-2'], scope: 'all' }),
      },
      state.bindings,
      state.executionContext,
    );

    expect(missingScope.status).toBe(400);
    expect(bulk.status).toBe(200);
    expect(await bulk.json()).toMatchObject({
      data: {
        messageIds: [],
        refused: [
          { id: 'message-2', reason: 'MESSAGE_DELETE_FORBIDDEN' },
          { id: 'message-1', reason: 'BULK_ABORTED' },
        ],
      },
    });
    expect(state.events).toHaveLength(0);
    expect(state.statements.some(({ sql }) => sql.includes('INSERT OR IGNORE INTO message_suppressions'))).toBe(false);
  });
});
