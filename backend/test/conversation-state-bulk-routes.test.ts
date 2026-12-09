import { describe, expect, it } from 'vitest';
import { createAccessToken } from '../src/lib/jwt';
import { app } from '../src/index';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';

type State = {
  conversation_id: string;
  archived: number;
  pinned: number;
  pinned_at: string | null;
  muted_until: number | null;
  deleted_at: string | null;
  cleared_before_seq: number;
};

function makeResult(changes = 1) {
  return {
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
  };
}

function makeEnvironment(states: State[], activePins = 0) {
  const statements: string[] = [];
  const batches: string[][] = [];
  const stateById = new Map(states.map((state) => [state.conversation_id, state]));
  const DB = {
    prepare: (sql: string) => {
      statements.push(sql);
      return {
        bind: (..._bindings: unknown[]) => {
          return {
            sql,
            run: async () => makeResult(),
            first: async () => {
              if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
              return sql.includes('SELECT COUNT(*) AS count FROM participants')
                ? { count: activePins }
                : null;
            },
            all: async () => ({
              success: true,
              results: sql.includes('SELECT conversation_id, archived, pinned')
                ? [...stateById.values()]
                : [],
            }),
          };
        },
      };
    },
    batch: async (prepared: Array<{ sql?: string }>) => {
      batches.push(prepared.map((statement) => statement.sql ?? 'prepared'));
      return prepared.map(() => makeResult());
    },
  };
  const CONVERSATIONS = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: async () => new Response(null, { status: 204 }) }),
  };
  return {
    environment: {
      DB,
      JWT_SECRET: jwtSecret,
      CONVERSATIONS,
    } as unknown as Parameters<typeof app.request>[2],
    statements,
    batches,
  };
}

async function postBulk(body: object, environment: Parameters<typeof app.request>[2]) {
  const token = await createAccessToken('member-123', jwtSecret);
  return app.request(
    '/api/conversations/state/bulk',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    environment,
  );
}

describe('bulk conversation state route', () => {
  it('updates and returns the complete state for each selected conversation', async () => {
    const { environment, batches, statements } = makeEnvironment([
      {
        conversation_id: 'conversation-a',
        archived: 1,
        pinned: 0,
        pinned_at: null,
        muted_until: 0,
        deleted_at: null,
        cleared_before_seq: 4,
      },
      {
        conversation_id: 'conversation-b',
        archived: 1,
        pinned: 0,
        pinned_at: null,
        muted_until: 0,
        deleted_at: null,
        cleared_before_seq: 7,
      },
    ]);

    const response = await postBulk({
      conversationIds: ['conversation-a', 'conversation-b'],
      state: { archived: true, pinned: false, muted_until: 0 },
    }, environment);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        states: [
          {
            conversationId: 'conversation-a',
            state: { archived: true, pinned: false, mutedUntil: 0, clearedBeforeSeq: 4 },
          },
          {
            conversationId: 'conversation-b',
            state: { archived: true, pinned: false, mutedUntil: 0, clearedBeforeSeq: 7 },
          },
        ],
      },
    });
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
    expect(batches[0][0]).toContain('UPDATE participants');
    expect(batches[0][1]).toContain('INSERT INTO mutes');
    expect(statements.some((sql) => sql.includes('json_each(?)'))).toBe(true);
  });

  it('rejects a bulk pin that would exceed the account limit', async () => {
    const { environment, batches } = makeEnvironment([
      {
        conversation_id: 'conversation-four',
        archived: 0,
        pinned: 0,
        pinned_at: null,
        muted_until: null,
        deleted_at: null,
        cleared_before_seq: 0,
      },
    ], 3);

    const response = await postBulk({
      conversationIds: ['conversation-four'],
      state: { pinned: true },
    }, environment);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        code: 'PIN_LIMIT_REACHED',
        message: 'Tu peux épingler 3 discussions maximum.',
      },
    });
    expect(batches).toHaveLength(1);
  });

  it('rejects a bulk request without any state change', async () => {
    const { environment, batches } = makeEnvironment([]);
    const response = await postBulk({
      conversationIds: ['conversation-a'],
      state: {},
    }, environment);

    expect(response.status).toBe(400);
    expect(batches).toHaveLength(0);
  });

  it('accepts a maximum-size selection without creating one SQL statement per conversation', async () => {
    const ids = Array.from({ length: 500 }, (_, index) => `conversation-${index}`);
    const states = ids.map((conversation_id) => ({
      conversation_id,
      archived: 1,
      pinned: 0,
      pinned_at: null,
      muted_until: 0,
      deleted_at: null,
      cleared_before_seq: 0,
    }));
    const { environment, batches } = makeEnvironment(states);

    const response = await postBulk({
      conversationIds: ids,
      state: { archived: true, muted_until: 0 },
    }, environment);

    expect(response.status).toBe(200);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
  });
});
