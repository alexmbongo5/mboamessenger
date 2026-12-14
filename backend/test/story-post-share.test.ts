import { describe, expect, it } from 'vitest';
import type { WorkerBindings } from '../src/env';
import { app } from '../src/index';
import { createAccessToken } from '../src/lib/jwt';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const userId = 'user-123';
const postId = '11111111-1111-4111-8111-111111111111';

function result(changes = 0) {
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

function createEnvironment(options: {
  failNotification?: boolean;
  originalAuthorId?: string;
  onStoryInsert?: (sql: string) => void;
} = {}): WorkerBindings {
  const stories = new Map<string, { id: string; user_id: string }>();
  const shares = new Map<string, string>();
  const db = {
    prepare(sql: string) {
      let bindings: unknown[] = [];
      const statement = {
        sql,
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        async first() {
          if (sql.includes('SELECT token_version, role, deleted_at FROM users')) {
            return { token_version: 0, role: 'user', deleted_at: null };
          }
          if (sql.includes('FROM posts AS p JOIN users AS u')) {
            return { id: postId, author_id: userId, original_post_id: null };
          }
          if (sql.includes('FROM post_story_shares')) return null;
          if (sql.includes('SELECT display_name, is_verified, avatar_url FROM users')) {
            return { display_name: 'Amina', is_verified: 0, avatar_url: null };
          }
          if (sql.includes('SELECT author_id FROM posts')) {
            return { author_id: options.originalAuthorId ?? userId };
          }
          return null;
        },
        async run() {
          if (sql.includes('INSERT INTO story_rate_limits')) return result(1);
          if (sql.includes('INSERT INTO post_notifications')) {
            return options.failNotification ? { ...result(), success: false } : result(1);
          }
          return result(1);
        },
        async all() {
          return { ...result(), results: [] };
        },
      };
      return statement;
    },
    async batch(statements: Array<{ sql?: string; bindings?: unknown[] }>) {
      return statements.map((statement) => {
        const values = statement.bindings ?? [];
        if (statement.sql?.includes('INSERT INTO stories')) {
          options.onStoryInsert?.(statement.sql);
          stories.set(String(values[0]), { id: String(values[0]), user_id: String(values[1]) });
        } else if (statement.sql?.includes('INSERT OR IGNORE INTO post_story_shares')) {
          shares.set(String(values[1]), String(values[2]));
        }
        return result(1);
      });
    },
  };
  return {
    DB: db as unknown as D1Database,
    JWT_SECRET: jwtSecret,
    CONVERSATIONS: {} as DurableObjectNamespace,
    STATUS_MEDIA: {} as R2Bucket,
  } satisfies WorkerBindings;
}

describe('post-to-story publishing', () => {
  it('creates a shared-post story and records the original post idempotently', async () => {
    let storyInsertSql = '';
    const env = createEnvironment({
      onStoryInsert: (sql) => { storyInsertSql = sql; },
    });
    const storyId = crypto.randomUUID();
    const response = await app.request('/api/stories', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await createAccessToken(userId, jwtSecret)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'post',
        storyId,
        postId,
        caption: 'À partager',
      }),
    }, env);

    expect(response.status).toBe(201);
    expect(storyInsertSql).toMatch(/VALUES\s*\(\?,\s*\?,\s*'text',\s*' ',\s*\?,/);
    await expect(response.json()).resolves.toMatchObject({
      data: {
        story: {
          id: storyId,
          type: 'text',
          caption: 'À partager',
          sharedPostId: postId,
        },
      },
    });
  });

  it('returns success when the ancillary story-share notification fails', async () => {
    const env = createEnvironment({
      failNotification: true,
      originalAuthorId: 'author-456',
    });
    const storyId = crypto.randomUUID();
    const response = await app.request('/api/stories', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await createAccessToken(userId, jwtSecret)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'post',
        storyId,
        postId,
        caption: 'À partager',
      }),
    }, env);

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      data: { story: { id: storyId, sharedPostId: postId } },
    });
  });
});
