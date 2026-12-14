import { describe, expect, it } from 'vitest';
import { app } from '../src/index';
import { createAccessToken } from '../src/lib/jwt';
import type { WorkerBindings } from '../src/env';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const reporterId = 'reporter-1';
const targetId = 'target-1';

function createReportEnvironment(options: { rateLimited?: boolean; idempotent?: boolean } = {}) {
  const statements: string[] = [];
  const reportInsertBindings: unknown[][] = [];
  const DB = {
    prepare(sql: string) {
      statements.push(sql);
      let bindings: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        async first() {
          if (sql.includes('SELECT token_version, role, deleted_at FROM users')) {
            return { token_version: 0, role: 'user', deleted_at: null };
          }
          if (sql.includes('SELECT id, username, display_name, avatar_url FROM users')) {
            return {
              id: bindings[0] === reporterId ? reporterId : targetId,
              username: bindings[0] === reporterId ? 'reporter' : 'target',
              display_name: bindings[0] === reporterId ? 'Reporter' : 'Target',
              avatar_url: null,
            };
          }
          if (sql.includes('SELECT username FROM users')) return { username: 'reporter' };
          if (sql.includes('SELECT c.id FROM conversations')) return { id: 'conversation-1' };
          if (sql.includes('UPDATE reports SET last_reported_at')) {
            return options.idempotent ? { id: 'previous-report' } : null;
          }
          if (sql.includes('UPDATE reports SET duplicate_count')) return null;
          return null;
        },
        async all() {
          return { success: true, results: [] };
        },
        async run() {
          if (sql.includes('INSERT INTO reports (')) reportInsertBindings.push(bindings);
          return {
            success: true,
            meta: { changes: sql.includes('INSERT INTO report_rate_limits') && options.rateLimited ? 0 : 1 },
          };
        },
      };
      return statement;
    },
  } as unknown as D1Database;
  const bindings = {
    DB,
    JWT_SECRET: jwtSecret,
    APP_ENV: 'development',
  } as unknown as WorkerBindings;
  const background: Promise<unknown>[] = [];
  const executionContext = {
    waitUntil(promise: Promise<unknown>) {
      background.push(promise);
    },
  } as unknown as ExecutionContext;
  return { bindings, statements, reportInsertBindings, executionContext, background };
}

async function sendReport(
  env: ReturnType<typeof createReportEnvironment>,
  target = targetId,
  path = '/api/reports',
) {
  const token = await createAccessToken(reporterId, jwtSecret);
  return app.fetch(new Request(`https://mboa.test${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      idempotencyKey: crypto.randomUUID(),
      targetType: 'user',
      targetId: target,
      reason: 'spam',
      comment: 'Repeated unwanted messages',
      conversationId: 'conversation-1',
      blockAfter: false,
      attachMessages: false,
      appVersion: '0.1.1',
      platform: 'android',
    }),
  }), env.bindings, env.executionContext);
}

describe('generic reports API', () => {
  it('stores a user report once and returns a report identifier', async () => {
    const env = createReportEnvironment();
    const response = await sendReport(env);
    const body = await response.json() as { data: { reportId: string; merged: boolean } };

    expect(response.status).toBe(201);
    expect(body.data.reportId).toBeTruthy();
    expect(body.data.merged).toBe(false);
    expect(env.reportInsertBindings).toHaveLength(1);
    expect(env.statements.some((sql) => sql.includes('INSERT INTO report_rate_limits'))).toBe(true);
    await Promise.all(env.background);
  });

  it('rejects self-reports without inserting a report', async () => {
    const env = createReportEnvironment();
    const response = await sendReport(env, reporterId);

    expect(response.status).toBe(400);
    expect(env.reportInsertBindings).toHaveLength(0);
    expect(env.statements.some((sql) => sql.includes('INSERT INTO reports ('))).toBe(false);
  });

  it('returns the existing report for an idempotent retry', async () => {
    const env = createReportEnvironment({ idempotent: true });
    const response = await sendReport(env);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { reportId: 'previous-report', merged: true },
    });
    expect(env.reportInsertBindings).toHaveLength(0);
    expect(env.statements.some((sql) => sql.includes('INSERT INTO report_rate_limits'))).toBe(false);
  });

  it('enforces the hourly limit before creating a report', async () => {
    const env = createReportEnvironment({ rateLimited: true });
    const response = await sendReport(env, targetId, '/reports');

    expect(response.status).toBe(429);
    expect(env.reportInsertBindings).toHaveLength(0);
  });
});
