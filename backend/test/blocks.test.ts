import { describe, expect, it } from 'vitest';
import { createAccessToken } from '../src/lib/jwt';
import { app } from '../src/index';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const blockerId = 'user-blocker';
const blockedId = 'user-blocked';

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

function environment() {
  const statements: string[] = [];
  const DB = {
    prepare(sql: string) {
      statements.push(sql);
      return {
        bind(..._values: unknown[]) {
          return {
            first: async () => {
              if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
              return sql.includes('SELECT id FROM users') ? { id: blockedId } : null;
            },
            all: async () => ({
              success: true,
              results: sql.includes('SELECT DISTINCT mine.conversation_id')
                ? []
                : [{
                    user_id: blockedId,
                    display_name: 'Ama',
                    avatar_url: null,
                    created_at: '2026-10-07T12:00:00.000Z',
                  }],
              meta: meta(0),
            }),
            run: async () => ({ success: true, meta: meta() }),
          };
        },
      };
    },
  } as unknown as D1Database;
  const events: string[] = [];
  const CONVERSATIONS = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (request: Request) => {
        events.push(await request.text());
        return new Response(null, { status: 204 });
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { bindings: { DB, JWT_SECRET: jwtSecret, CONVERSATIONS }, statements, events };
}

async function headers() {
  return {
    Authorization: `Bearer ${await createAccessToken(blockerId, jwtSecret)}`,
    'Content-Type': 'application/json',
  };
}

describe('user blocks API', () => {
  it('blocks a user, publishes an update to the owner inbox, and lists the block', async () => {
    const env = environment();
    const response = await app.request('/api/blocks', {
      method: 'POST',
      headers: await headers(),
      body: JSON.stringify({ userId: blockedId }),
    }, env.bindings);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      data: { userId: blockedId, blocked: true },
    });
    const publishedEvents = env.events.filter(Boolean).map((event) => JSON.parse(event));
    expect(publishedEvents).toHaveLength(1);
    expect(publishedEvents[0]).toMatchObject({
      type: 'blocks_updated',
      data: { userId: blockerId, blockedUserId: blockedId, action: 'blocked' },
    });

    const listed = await app.request('/api/blocks?limit=10', {
      headers: await headers(),
    }, env.bindings);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      data: {
        blocks: [{ userId: blockedId, displayName: 'Ama' }],
        nextCursor: null,
      },
    });
  });

  it('unblocks idempotently and rejects self-block requests', async () => {
    const env = environment();
    const response = await app.request(`/api/blocks/${blockedId}`, {
      method: 'DELETE',
      headers: await headers(),
    }, env.bindings);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { userId: blockedId, unblocked: true },
    });

    const selfBlock = await app.request('/api/blocks', {
      method: 'POST',
      headers: await headers(),
      body: JSON.stringify({ userId: blockerId }),
    }, env.bindings);
    expect(selfBlock.status).toBe(400);
    expect(await selfBlock.json()).toMatchObject({
      error: { code: 'INVALID_BLOCK_TARGET' },
    });
  });
});
