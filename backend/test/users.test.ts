import { describe, expect, it } from 'vitest';
import { createAccessToken } from '../src/lib/jwt';
import { app } from '../src/index';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const requesterId = 'user-requester';
const recipientId = 'user-recipient';

function meta(changes = 1) {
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

async function authHeaders() {
  return {
    Authorization: `Bearer ${await createAccessToken(requesterId, jwtSecret)}`,
    'Content-Type': 'application/json',
  };
}

function environment(DB: D1Database) {
  return {
    DB,
    JWT_SECRET: jwtSecret,
    CONVERSATIONS: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response(null, { status: 204 }) }),
    } as unknown as DurableObjectNamespace,
  };
}

describe('user search', () => {
  it('returns matching public profile fields and excludes the current user', async () => {
    let bindings: unknown[] = [];
    let sql = '';
    const users = [{
      id: recipientId,
      username: 'ama_k',
      display_name: 'Ama K.',
      avatar_url: null,
      is_verified: 0,
      role: 'user',
    }];
    const DB = {
      prepare(statement: string) {
        sql = statement;
        return {
          bind(...values: unknown[]) {
            bindings = values;
            return {
              first: async () => statement.includes('SELECT token_version, role, deleted_at FROM users')
                ? { token_version: 0, role: 'user', deleted_at: null }
                : null,
              all: async () => ({ success: true, results: users, meta: meta(0) }),
            };
          },
        };
      },
    } as unknown as D1Database;

    const headers = await authHeaders();
    const response = await app.request(
      '/api/users/search?q=ama&limit=20',
      { headers },
      environment(DB),
    );
    const aliasResponse = await app.request(
      '/users/search?q=ama&limit=20',
      { headers },
      environment(DB),
    );
    expect(response.status).toBe(200);
    expect(aliasResponse.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        users: [{
          id: recipientId,
          username: 'ama_k',
          displayName: 'Ama K.',
          isVerified: false,
          role: 'user',
          avatarUrl: null,
        }],
      },
    });
    expect(sql).toContain('WHERE id != ?');
    expect(bindings[0]).toBe(requesterId);
    expect(bindings[1]).toBe(requesterId);
    expect(bindings[2]).toBe(requesterId);
    expect(bindings[3]).toBe('%ama%');
  });

  it('requires authentication and at least two search characters', async () => {
    const unusedDb = { prepare: () => { throw new Error('D1 should not be queried'); } } as unknown as D1Database;
    const unauthorized = await app.request('/api/users/search?q=ama', {}, environment(unusedDb));
    const DB = {
      prepare: () => ({
        bind: () => ({ first: async () => ({ token_version: 0, role: 'user', deleted_at: null }) }),
      }),
    } as unknown as D1Database;
    const tooShort = await app.request(
      '/api/users/search?q=a',
      { headers: await authHeaders() },
      environment(DB),
    );
    expect(unauthorized.status).toBe(401);
    expect(tooShort.status).toBe(400);
    expect(await tooShort.json()).toMatchObject({ error: { code: 'INVALID_SEARCH' } });
  });
});

describe('GET /api/users/username/:username', () => {
  it('resolves an exact username to public profile fields without exposing private data', async () => {
    let sql = '';
    let bindings: unknown[] = [];
    const DB = {
      prepare(statement: string) {
        return {
          bind(...values: unknown[]) {
            sql = statement;
            bindings = values;
            return {
              first: async () => statement.includes('SELECT token_version, role, deleted_at FROM users')
                ? { token_version: 0, role: 'user', deleted_at: null }
                : {
                    id: recipientId,
                    username: 'ama_k',
                    display_name: 'Ama K.',
                    avatar_url: 'https://api.mboamessenger.com/api/profile-avatars/user/id',
                    is_verified: 0,
                    role: 'user',
                    email: 'private@example.test',
                    phone_number: '+237600000000',
                  },
            };
          },
        };
      },
    } as unknown as D1Database;

    const response = await app.request(
      '/api/users/username/AMA_K',
      { headers: await authHeaders() },
      environment(DB),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        user: {
          id: recipientId,
          username: 'ama_k',
          displayName: 'Ama K.',
          avatarUrl: 'https://api.mboamessenger.com/api/profile-avatars/user/id',
          isVerified: false,
          role: 'user',
        },
      },
    });
    expect(sql).toContain('username = ? COLLATE NOCASE');
    expect(sql).toContain('NOT EXISTS');
    expect(bindings).toEqual(['AMA_K', requesterId, requesterId]);
  });

  it('rejects usernames outside the supported character set', async () => {
    const DB = {
      prepare: () => ({
        bind: () => ({
          first: async () => ({ token_version: 0, role: 'user', deleted_at: null }),
        }),
      }),
    } as unknown as D1Database;
    const response = await app.request(
      '/api/users/username/name%2Fother',
      { headers: await authHeaders() },
      environment(DB),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: 'USER_NOT_FOUND' } });
  });
});

describe('POST /api/conversations', () => {
  function createDatabase() {
    const batches: { sql: string; bindings: unknown[] }[][] = [];
    const writes: { sql: string; bindings: unknown[] }[] = [];
    let conversationExists = false;
    const DB = {
      prepare(sql: string) {
        return {
          bind(...bindings: unknown[]) {
            return {
              sql,
              bindings,
              first: async () => {
                if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
                if (sql.includes('SELECT id FROM users WHERE id = ?')) return { id: recipientId };
                if (sql.includes("WHERE type = 'direct' AND pair_key = ?")) {
                  return conversationExists
                    ? { id: `direct_${[requesterId, recipientId].sort().join('_')}` }
                    : null;
                }
                if (sql.includes('SELECT deleted_at IS NOT NULL AS is_deleted')) return { is_deleted: 0 };
                if (sql.includes('SELECT archived, pinned, pinned_at, muted_until')) {
                  return { archived: 0, pinned: 0, pinned_at: null, muted_until: null, deleted_at: null, cleared_before_seq: 0 };
                }
                if (sql.includes('FROM conversations AS c')) {
                  return {
                    id: `direct_${[requesterId, recipientId].sort().join('_')}`,
                    type: 'direct',
                    title: 'Ama K.',
                    updated_at: '2026-10-07T12:00:00.000Z',
                    peer_user_id: recipientId,
                    last_message: null,
                    last_message_at: null,
                    last_message_sender_id: null,
                    my_role: 'member',
                    member_count: 2,
                    unread_count: 0,
                    is_pinned: 0,
                    is_muted: 0,
                    is_archived: 0,
                    is_deleted: 0,
                    archived_at: null,
                    deleted_at: null,
                    cleared_before_seq: 0,
                    muted_until: null,
                    peer_avatar_url: null,
                    description: null,
                    avatar_version: 0,
                    group_info_permission: 'admins',
                  };
                }
                return null;
              },
              all: async () => ({
                success: true,
                results: [{ id: recipientId }, { id: 'user-third' }],
                meta: meta(0),
              }),
              run: async () => {
                writes.push({ sql, bindings });
                if (sql.includes('INSERT INTO conversations')) conversationExists = true;
                return { success: true, results: [], meta: meta() };
              },
            };
          },
        };
      },
      batch: async (statements: { sql: string; bindings: unknown[] }[]) => {
        batches.push(statements.map((statement) => ({
          sql: statement.sql,
          bindings: statement.bindings,
        })));
        return statements.map(() => ({ success: true, results: [], meta: meta() }));
      },
    };
    return { DB: DB as unknown as D1Database, batches, writes };
  }

  it('starts a direct conversation using a stable unique pair key', async () => {
    const { DB, batches, writes } = createDatabase();
    const headers = await authHeaders();
    const send = () => app.request(
      '/api/conversations',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ type: 'direct', userId: recipientId }),
      },
      environment(DB),
    );
    const first = await send();
    const second = await send();
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(batches).toHaveLength(2);
    const insert = writes.filter((statement) => statement.sql.includes('INSERT INTO conversations'));
    const [firstUserId, secondUserId] = [requesterId, recipientId].sort();
    expect(insert).toHaveLength(1);
    expect(insert[0].sql).toContain('ON CONFLICT DO NOTHING');
    expect(insert[0].bindings[0]).toBe(`direct_${firstUserId}_${secondUserId}`);
    expect(insert[0].bindings[2]).toBe(
      `direct:${firstUserId.length}:${firstUserId}:${secondUserId.length}:${secondUserId}`,
    );
    expect(batches[0].some((statement) =>
      statement.sql.includes('SET deleted_at = NULL')
      && statement.bindings[2] === batches[0][0].bindings[0]
      && statement.bindings[3] === requesterId,
    )).toBe(true);
  });

  it('creates a group with a description and an administrator creator', async () => {
    const { DB, batches } = createDatabase();
    const response = await app.request(
      '/api/conversations',
      {
        method: 'POST',
        headers: await authHeaders(),
        body: JSON.stringify({
          type: 'group',
          title: 'Les amis',
          description: 'À bientôt !',
          userIds: [recipientId, 'user-third'],
        }),
      },
      environment(DB),
    );
    expect(response.status).toBe(201);
    expect(batches[0][0].sql).toContain('description, created_by');
    expect(batches[0][1].sql).toContain("'admin'");
    expect(batches[0].slice(2)).toHaveLength(2);
  });

  it('rejects duplicate members before creating a group', async () => {
    const { DB, batches } = createDatabase();
    const response = await app.request(
      '/api/conversations',
      {
        method: 'POST',
        headers: await authHeaders(),
        body: JSON.stringify({
          type: 'group',
          title: 'Les amis',
          userIds: [recipientId, recipientId],
        }),
      },
      environment(DB),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'DUPLICATE_MEMBER' } });
    expect(batches).toHaveLength(0);
  });
});
