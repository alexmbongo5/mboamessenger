import { describe, expect, it } from 'vitest';
import { createAccessToken } from '../src/lib/jwt';
import { app } from '../src/index';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const creatorId = 'creator-123';
const contacts = [
  { id: 'member-456', phone_number: '+237670000001' },
  { id: 'member-789', phone_number: '+237670000002' },
];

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

function createGroupDatabase(options: {
  members?: { id: string; phone_number: string }[];
  requesterRole?: 'member' | 'admin';
  participant?: boolean;
} = {}) {
  const members = options.members ?? contacts;
  const statements: { sql: string; bindings: unknown[] }[] = [];

  const db = {
    prepare(sql: string) {
      let bindings: unknown[] = [];
      const statement = {
        sql,
        get bindings() {
          return bindings;
        },
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        async first() {
          if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
          if (sql.includes('SELECT c.type, c.title, c.avatar_key')) {
            return {
              type: 'group',
              title: 'Voyage à Accra',
              avatar_key: null,
              avatar_version: 0,
              group_info_permission: 'admins',
              role: options.requesterRole ?? 'admin',
            };
          }
          if (sql.includes('SELECT c.type, mine.role')) {
            return { type: 'group', role: options.requesterRole ?? 'admin' };
          }
          if (sql.includes('SELECT role FROM participants')) return { role: 'member' };
          if (sql.includes('SELECT id, display_name, phone_number FROM users WHERE id =')) {
            const member = members.find((item) => item.id === bindings[0]);
            return member ? {
              id: member.id,
              display_name: 'Membre',
              phone_number: member.phone_number,
            } : null;
          }
          if (sql.includes('SELECT COUNT(*) AS count FROM participants')) return { count: 2 };
          if (sql.includes('SELECT c.type') && sql.includes('JOIN participants')) {
            return options.participant === false ? null : { type: 'group' };
          }
          if (sql.includes('FROM conversations AS c')) {
            return {
              id: bindings[3],
              type: 'group',
              title: 'Voyage à Accra',
              updated_at: '2026-10-06T12:00:00.000Z',
              peer_user_id: null,
              last_message: null,
              last_message_at: null,
              my_role: 'admin',
              member_count: 3,
            };
          }
          return null;
        },
        async all() {
          if (sql.includes('SELECT id, phone_number FROM users')) {
            const requestedPhones = new Set(bindings);
            const results = members.filter((member) => requestedPhones.has(member.phone_number));
            return { success: true, results, meta: meta() };
          }
          return { success: true, results: [], meta: meta() };
        },
        async run() {
          return { success: true, results: [], meta: meta(1) };
        },
      };
      return statement;
    },
    async batch(batchStatements: { sql: string; bindings: unknown[] }[]) {
      statements.push(
        ...batchStatements.map((statement) => ({
          sql: statement.sql,
          bindings: statement.bindings,
        })),
      );
      return batchStatements.map(() => ({ success: true, results: [], meta: meta(1) }));
    },
  };

  return {
    db: db as unknown as D1Database,
    statements,
  };
}

async function makeAuthHeaders() {
  const token = await createAccessToken(creatorId, jwtSecret);
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

function environment(DB: D1Database) {
  return {
    DB,
    JWT_SECRET: jwtSecret,
    CONVERSATIONS: {
      idFromName: () => 'conversation-hub-id',
      get: () => ({
        fetch: async () => new Response(null, { status: 204 }),
      }),
    } as unknown as DurableObjectNamespace,
  };
}

describe('group conversations', () => {
  it('creates a group with its creator as admin and contacts as members', async () => {
    const { db, statements } = createGroupDatabase();
    const response = await app.request(
      '/api/conversations/groups',
      {
        method: 'POST',
        headers: await makeAuthHeaders(),
        body: JSON.stringify({
          title: '  Voyage à Accra  ',
          phoneNumbers: ['+237670000001', '+237 670 000 002'],
        }),
      },
      environment(db),
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      data: {
        conversation: {
          type: 'group',
          title: 'Voyage à Accra',
          myRole: 'admin',
          memberCount: 3,
        },
      },
    });
    expect(statements).toHaveLength(4);
    expect(statements[0].sql).toContain("VALUES (?, 'group', ?, ?)");
    expect(statements.slice(1).map((statement) => statement.bindings[1])).toEqual([
      creatorId,
      'member-456',
      'member-789',
    ]);
    expect(statements.slice(1).map((statement) => statement.sql)).toEqual([
      expect.stringContaining("VALUES (?, ?, 'admin')"),
      expect.stringContaining("VALUES (?, ?, 'member')"),
      expect.stringContaining("VALUES (?, ?, 'member')"),
    ]);
  });

  it('rejects groups with fewer than two invited participants without touching D1', async () => {
    const { db, statements } = createGroupDatabase();
    const response = await app.request(
      '/api/conversations/groups',
      {
        method: 'POST',
        headers: await makeAuthHeaders(),
        body: JSON.stringify({
          title: 'Petit groupe',
          phoneNumbers: ['+237670000001'],
        }),
      },
      environment(db),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(statements).toHaveLength(0);
  });

  it('rejects duplicate contacts after phone-number normalization', async () => {
    const { db, statements } = createGroupDatabase();
    const response = await app.request(
      '/api/conversations/groups',
      {
        method: 'POST',
        headers: await makeAuthHeaders(),
        body: JSON.stringify({
          title: 'Voyage à Accra',
          phoneNumbers: ['+237670000001', '+237 670 000 001'],
        }),
      },
      environment(db),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'DUPLICATE_PHONE_NUMBER' },
    });
    expect(statements).toHaveLength(0);
  });

  it('does not allow a regular member to add participants', async () => {
    const { db, statements } = createGroupDatabase({ requesterRole: 'member' });
    const response = await app.request(
      '/api/conversations/group-123/participants',
      {
        method: 'POST',
        headers: await makeAuthHeaders(),
        body: JSON.stringify({ phoneNumber: '+237670000003' }),
      },
      environment(db),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'ADMIN_REQUIRED' },
    });
    expect(statements).toHaveLength(0);
  });

  it('does not allow a regular member to change a participant role', async () => {
    const { db, statements } = createGroupDatabase({ requesterRole: 'member' });
    const response = await app.request(
      '/api/conversations/group-123/participants/member-456/role',
      {
        method: 'PATCH',
        headers: await makeAuthHeaders(),
        body: JSON.stringify({ role: 'admin' }),
      },
      environment(db),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'ADMIN_REQUIRED' },
    });
    expect(statements).toHaveLength(0);
  });

  it('does not expose group participants to people outside the group', async () => {
    const { db } = createGroupDatabase({ participant: false });
    const response = await app.request(
      '/api/conversations/group-123/participants',
      {
        headers: await makeAuthHeaders(),
      },
      environment(db),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: 'CONVERSATION_NOT_FOUND' },
    });
  });

  it('adds a searched mboa user after the current group history cursor', async () => {
    const { db, statements } = createGroupDatabase();
    const response = await app.request(
      '/api/conversations/group-123/participants',
      {
        method: 'POST',
        headers: await makeAuthHeaders(),
        body: JSON.stringify({ userId: 'member-456' }),
      },
      environment(db),
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      data: { participant: { id: 'member-456', role: 'member' } },
    });
    expect(statements[0].bindings).toContain('member-456');
    expect(statements[0].sql).toContain('cleared_before_seq');
    expect(statements[0].sql).toContain('SELECT MAX(seq) FROM messages');
    expect(statements[0].bindings).toContain('group-123');
  });

  it('keeps a successful member removal successful if live socket revocation fails', async () => {
    const { db, statements } = createGroupDatabase();
    const env = environment(db);
    env.CONVERSATIONS = {
      idFromName: () => 'conversation-hub-id',
      get: () => ({
        fetch: async (request: Request) => {
          if (request.url.endsWith('/conversations/revoke-user')) {
            throw new Error('Conversation hub unavailable');
          }
          return new Response(null, { status: 204 });
        },
      }),
    } as unknown as DurableObjectNamespace;
    const pending: Promise<unknown>[] = [];
    const response = await app.request(
      '/api/conversations/group-123/participants/member-456',
      {
        method: 'DELETE',
        headers: await makeAuthHeaders(),
      },
      env,
      {
        waitUntil: (promise: Promise<unknown>) => pending.push(promise),
      } as unknown as ExecutionContext,
    );
    await Promise.all(pending);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { participantId: 'member-456', removed: true },
    });
    expect(statements[0].sql).toContain('DELETE FROM participants');
  });

  it('allows administrators to update the group title and description', async () => {
    const { db } = createGroupDatabase();
    const response = await app.request(
      '/api/conversations/group-123/profile',
      {
        method: 'PATCH',
        headers: await makeAuthHeaders(),
        body: JSON.stringify({ title: '  Nouveau nom  ', description: '  À bientôt  ' }),
      },
      environment(db),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { title: 'Nouveau nom', description: 'À bientôt' },
    });
  });

  it('does not allow members to update the group profile', async () => {
    const { db, statements } = createGroupDatabase({ requesterRole: 'member' });
    const response = await app.request(
      '/api/conversations/group-123/profile',
      {
        method: 'PATCH',
        headers: await makeAuthHeaders(),
        body: JSON.stringify({ title: 'Nouveau nom', description: '' }),
      },
      environment(db),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'ADMIN_REQUIRED' } });
    expect(statements).toHaveLength(0);
  });
});
