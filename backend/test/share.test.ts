import { describe, expect, it } from 'vitest';
import { app } from '../src/index';

function environment(DB: D1Database, overrides: Record<string, unknown> = {}) {
  return {
    DB,
    STATUS_MEDIA: { get: async () => null } as unknown as R2Bucket,
    CONVERSATIONS: {} as DurableObjectNamespace,
    ...overrides,
  };
}

describe('shared account landing page', () => {
  it('renders only the public username, display name, and photo with social metadata', async () => {
    let queries = 0;
    let queryText = '';
    const username = `share_${Math.random().toString(36).slice(2, 8)}`;
    const DB = {
      prepare(statement: string) {
        queryText = statement;
        return {
          bind(value: unknown) {
            expect(value).toBe(username);
            return {
              first: async () => {
                queries += 1;
                return {
                  username,
                  display_name: '<Ama & K>',
                  avatar_url: 'https://api.mboamessenger.com/api/profile-avatars/user/photo',
                  email: 'private@example.test',
                  id: 'internal-id',
                };
              },
            };
          },
        };
      },
    } as unknown as D1Database;

    const response = await app.request(
      `https://mboamessenger.com/u/${username}`,
      { headers: { 'cf-connecting-ip': '192.0.2.10' } },
      environment(DB),
    );
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/html');
    expect(response.headers.get('Cache-Control')).toContain('max-age=60');
    expect(html).toContain('og:title');
    expect(html).toContain('twitter:card');
    expect(html).toContain('https://api.mboamessenger.com/api/profile-avatars/user/photo');
    expect(html).toContain('&lt;Ama &amp; K&gt;');
    expect(html).toContain('https://play.google.com/store/apps/details?id=com.mboa.messenger');
    expect(html).not.toContain('private@example.test');
    expect(html).not.toContain('internal-id');
    expect(queries).toBe(1);
    expect(queryText).toContain('username = ? COLLATE NOCASE');
  });

  it('returns a friendly not-found page for an unknown account', async () => {
    const DB = {
      prepare: () => ({ bind: () => ({ first: async () => null }) }),
    } as unknown as D1Database;
    const response = await app.request(
      'https://mboamessenger.com/u/unknown_name',
      { headers: { 'cf-connecting-ip': '192.0.2.11' } },
      environment(DB),
    );
    expect(response.status).toBe(404);
    expect(await response.text()).toContain('Compte introuvable');
  });
});

describe('Android App Links metadata', () => {
  it('publishes the package and configured signing certificate fingerprints', async () => {
    const fingerprints = ['AA'.repeat(32), 'BB'.repeat(32)];
    const DB = { prepare: () => { throw new Error('D1 should not be queried'); } } as unknown as D1Database;
    const response = await app.request(
      'https://mboamessenger.com/.well-known/assetlinks.json',
      {},
      environment(DB, { ANDROID_SHA256_CERT_FINGERPRINT: fingerprints.join(',') }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'com.mboa.messenger',
        sha256_cert_fingerprints: [
          `${'AA:'.repeat(31)}AA`,
          `${'BB:'.repeat(31)}BB`,
        ],
      },
    }]);
  });

  it('returns a valid empty association until a signing fingerprint is configured', async () => {
    const DB = { prepare: () => { throw new Error('D1 should not be queried'); } } as unknown as D1Database;
    const response = await app.request(
      'https://mboamessenger.com/.well-known/assetlinks.json',
      {},
      environment(DB),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
});
