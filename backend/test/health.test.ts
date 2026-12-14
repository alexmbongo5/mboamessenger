import { describe, expect, it } from 'vitest';
import { app } from '../src/index';
import { EXPECTED_SCHEMA_VERSION } from '../src/lib/schema-version';
import { createHealthBindings } from './health-fixtures';

describe('GET /api/health', () => {
  it('reports the Worker version, D1 schema, bindings, and server time', async () => {
    const response = await app.request('/api/health', {}, createHealthBindings());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        status: 'ok',
        version: {
          id: 'test-worker-version',
        },
        d1: { status: 'ok' },
        schema_version: {
          expected: EXPECTED_SCHEMA_VERSION,
          applied: EXPECTED_SCHEMA_VERSION,
          status: 'ok',
        },
        bindings: {
          r2: true,
          durable_objects: true,
          push_delivery_registry: true,
        },
        server_time: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      },
    });
  });

  it('marks a missing migration as degraded', async () => {
    const response = await app.request(
      '/health',
      {},
      createHealthBindings({ schemaVersion: '0027_user_language.sql' }),
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      data: {
        status: 'degraded',
        schema_version: {
          expected: EXPECTED_SCHEMA_VERSION,
          applied: '0027_user_language.sql',
          status: 'missing',
        },
      },
    });
  });

  it('reports D1 failures without exposing the underlying error', async () => {
    const response = await app.request(
      '/api/health',
      {},
      createHealthBindings({ d1Failure: true }),
    );
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      data: {
        status: 'degraded',
        d1: { status: 'unavailable' },
        schema_version: { status: 'unavailable' },
      },
    });
    expect(JSON.stringify(body)).not.toContain('D1 unavailable');
  });

  it('returns the uniform error shape for unknown routes', async () => {
    const response = await app.request('/api/missing');

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: {
        code: 'NOT_FOUND',
        message: 'Cette ressource est introuvable.',
      },
    });
  });
});
