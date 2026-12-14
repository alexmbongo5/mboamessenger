import { EXPECTED_SCHEMA_VERSION } from '../src/lib/schema-version';
import type { WorkerBindings } from '../src/env';

type HealthFixtureOptions = {
  schemaVersion?: string | null;
  d1Failure?: boolean;
};

export function createHealthBindings(
  options: HealthFixtureOptions = {},
): WorkerBindings {
  const schemaVersion =
    options.schemaVersion === undefined
      ? EXPECTED_SCHEMA_VERSION
      : options.schemaVersion;
  const db = {
    prepare(statement: string) {
      return {
        first: async () => {
          if (options.d1Failure) {
            throw new Error('D1 unavailable in test fixture.');
          }
          if (statement.startsWith('SELECT 1')) {
            return { ok: 1 };
          }
          return schemaVersion === null ? null : { name: schemaVersion };
        },
      };
    },
  } as unknown as D1Database;

  return {
    DB: db,
    JWT_SECRET: 'mboa-health-test-secret',
    APP_ENV: 'production',
    CORS_ORIGINS: 'https://mboa-messenger.pages.dev,https://mboamessenger.com',
    CONVERSATIONS: {} as DurableObjectNamespace,
    PUSH_DELIVERIES: {} as DurableObjectNamespace,
    STATUS_MEDIA: {} as R2Bucket,
    CF_VERSION_METADATA: {
      id: 'test-worker-version',
      tag: 'test',
      timestamp: '2026-11-15T00:00:00.000Z',
    },
  };
}
