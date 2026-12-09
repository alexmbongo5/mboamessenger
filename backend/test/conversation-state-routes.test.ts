import { describe, expect, it } from 'vitest';
import { createAccessToken } from '../src/lib/jwt';
import { app } from '../src/index';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';

function makeStateEnvironment(options: {
  state?: {
    archived: number;
    pinned: number;
    pinned_at: string | null;
    muted_until: number | null;
    deleted_at: string | null;
    cleared_before_seq: number;
  };
  updateChanges?: number;
  pinnedCount?: number;
}) {
  const statements: string[] = [];
  const bindings: unknown[][] = [];
  const state = options.state ?? {
    archived: 0,
    pinned: 0,
    pinned_at: null,
    muted_until: null,
    deleted_at: null,
    cleared_before_seq: 2,
  };
  const makeResult = (changes = 1) => ({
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
  const DB = {
    prepare: (sql: string) => {
      statements.push(sql);
      return {
        bind: (...values: unknown[]) => {
          bindings.push(values);
          return {
            first: async () => {
              if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
              if (sql.includes('SELECT 1 FROM participants WHERE conversation_id = ?')) {
                return { allowed: 1 };
              }
              if (sql.includes('SELECT COUNT(*) AS count')) {
                return { count: options.pinnedCount ?? 0 };
              }
              if (sql.includes('SELECT archived, pinned')) return state;
              return null;
            },
            run: async () => makeResult(
              sql.startsWith('UPDATE participants')
                ? options.updateChanges ?? 1
                : 1,
            ),
          };
        },
      };
    },
  };
  const CONVERSATIONS = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: async () => new Response(null, { status: 204 }) }),
  };
  return {
    environment: { DB, JWT_SECRET: jwtSecret, CONVERSATIONS } as unknown as Parameters<typeof app.request>[2],
    statements,
    bindings,
  };
}

async function patchState(body: object, environment: Parameters<typeof app.request>[2]) {
  const token = await createAccessToken('member-123', jwtSecret);
  return app.request(
    '/api/conversations/conversation-123/state',
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    environment,
  );
}

describe('conversation state route', () => {
  it('returns the complete updated state for a pin mutation', async () => {
    const state = {
      archived: 0,
      pinned: 1,
      pinned_at: '2026-10-24T20:00:00.000Z',
      muted_until: null,
      deleted_at: null,
      cleared_before_seq: 2,
    };
    const { environment, statements } = makeStateEnvironment({ state });
    const response = await patchState({ pinned: true }, environment);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        conversationId: 'conversation-123',
        state: {
          archived: false,
          pinned: true,
          pinnedAt: state.pinned_at,
          mutedUntil: null,
          deletedAt: null,
          clearedBeforeSeq: 2,
        },
      },
    });
    expect(statements.some((sql) => sql.includes('pinned_participant.pinned = 1'))).toBe(true);
  });

  it('rejects a fourth pin with a clear conflict response', async () => {
    const { environment } = makeStateEnvironment({
      updateChanges: 0,
      pinnedCount: 3,
    });
    const response = await patchState({ pinned: true }, environment);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        code: 'PIN_LIMIT_REACHED',
        message: 'Tu peux épingler 3 discussions maximum.',
      },
    });
  });

  it('treats a replay of an already-applied state as success', async () => {
    const state = {
      archived: 0,
      pinned: 1,
      pinned_at: '2026-10-24T20:00:00.000Z',
      muted_until: null,
      deleted_at: null,
      cleared_before_seq: 2,
    };
    const { environment } = makeStateEnvironment({ state, updateChanges: 0 });
    const response = await patchState({ pinned: true }, environment);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { state: { pinned: true, pinnedAt: state.pinned_at } },
    });
  });

  it('rejects a request that tries to pin an archived conversation', async () => {
    const { environment } = makeStateEnvironment({});
    const response = await patchState({ archived: true, pinned: true }, environment);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
  });
});
