import { describe, expect, it } from 'vitest';
import type { WorkerBindings } from '../src/env';
import { app } from '../src/index';
import { createAccessToken } from '../src/lib/jwt';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';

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

describe('reopening a direct conversation from Posts', () => {
  it('unarchives a reused conversation without resetting its cleared-message cursor', async () => {
    const statements: Array<{ sql: string; bindings: unknown[] }> = [];
    let archived = 1;
    const conversation = {
      id: 'direct-viewer-author',
      type: 'direct',
      title: 'Author',
      updated_at: '2026-01-01T00:00:00.000Z',
      last_message_seq: 10,
      peer_user_id: 'author',
      last_message: null,
      last_message_at: null,
      last_message_sender_id: null,
      my_role: 'member',
      member_count: 2,
      unread_count: 0,
      is_pinned: 0,
      pinned_at: null,
      is_muted: 0,
      is_archived: 0,
      is_deleted: 0,
      archived_at: null,
      deleted_at: null,
      cleared_before_seq: 8,
      muted_until: null,
      peer_avatar_url: null,
      description: null,
      avatar_version: 0,
      group_info_permission: 'admins',
    };

    const DB = {
      prepare(sql: string) {
        return {
          bind(...bindings: unknown[]) {
            statements.push({ sql, bindings });
            return {
              sql,
              bindings,
              first: async () => {
                if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
                if (sql.includes('SELECT id FROM users WHERE id = ?')) return { id: 'author' };
                if (sql.includes("WHERE type = 'direct' AND pair_key = ?")) {
                  return { id: conversation.id };
                }
                if (sql.includes('SELECT archived, deleted_at, hidden_at')) {
                  return { archived, deleted_at: null, hidden_at: null };
                }
                if (sql.includes('FROM conversations AS c')) return conversation;
                if (sql.includes('SELECT archived, pinned, pinned_at, muted_until, deleted_at')) {
                  return {
                    archived,
                    pinned: 0,
                    pinned_at: null,
                    muted_until: null,
                    deleted_at: null,
                    cleared_before_seq: 8,
                  };
                }
                return null;
              },
              all: async () => ({ success: true, results: [], meta: meta(0) }),
              run: async () => ({ success: true, meta: meta() }),
            };
          },
        };
      },
      batch: async (batchStatements: Array<{ sql: string; bindings: unknown[] }>) => {
        for (const statement of batchStatements) {
          if (statement.sql.includes('SET deleted_at = NULL') && statement.bindings[0] === 1) {
            archived = 0;
          }
        }
        return batchStatements.map(() => ({ success: true, meta: meta() }));
      },
    } as unknown as D1Database;
    const CONVERSATIONS = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response(null, { status: 200 }) }),
    } as unknown as DurableObjectNamespace;
    const env: WorkerBindings = { DB, JWT_SECRET: jwtSecret, STATUS_MEDIA: {} as R2Bucket, CONVERSATIONS };
    const token = await createAccessToken('viewer', jwtSecret);

    const response = await app.request('/api/conversations', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ type: 'direct', userId: 'author', reopen: true }),
    }, env);
    const body = await response.json() as {
      data: { conversation: { isArchived: boolean; clearedBeforeSeq: number } };
    };
    const reopenUpdate = statements.find((statement) => statement.sql.includes('SET deleted_at = NULL'));

    expect(response.status, JSON.stringify(body)).toBe(201);
    expect(body.data.conversation.isArchived).toBe(false);
    expect(body.data.conversation.clearedBeforeSeq).toBe(8);
    expect(reopenUpdate?.bindings).toEqual([1, 1, conversation.id, 'viewer', 1]);
    expect(reopenUpdate?.sql).not.toContain('cleared_before_seq =');
  });
});
