import { describe, expect, it } from 'vitest';
import { app } from '../src/index';
import { createAccessToken, verifyAccessToken, verifyAccessTokenClaims } from '../src/lib/jwt';
import { verifyUserSessionClaims } from '../src/lib/session';
import { hashPassword, verifyPassword } from '../src/lib/password';
import { CURRENT_TERMS_VERSION } from '../src/lib/legal';
import { loginSchema, registerSchema } from '../src/routes/auth';
import { createHealthBindings } from './health-fixtures';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';

describe('auth request validation', () => {
  it('normalizes usernames and accepts the registration password minimum', () => {
    expect(
      registerSchema.parse({
        username: '  Amina.N_2  ',
        email: ' Recovery@Example.COM ',
        password: '12345678',
        termsVersion: CURRENT_TERMS_VERSION,
        termsAcceptedAt: '2026-11-22T00:00:00.000Z',
      }),
    ).toEqual({
      username: 'amina.n_2',
      email: 'recovery@example.com',
      password: '12345678',
      language: 'fr',
      termsVersion: CURRENT_TERMS_VERSION,
      termsAcceptedAt: '2026-11-22T00:00:00.000Z',
    });
  });

  it('accepts only supported registration languages', () => {
    expect(registerSchema.parse({
      username: 'amina',
      email: 'recovery@example.com',
      password: '12345678',
      language: 'en',
      termsVersion: CURRENT_TERMS_VERSION,
      termsAcceptedAt: '2026-11-22T00:00:00.000Z',
    }).language).toBe('en');
    expect(registerSchema.safeParse({
      username: 'amina',
      email: 'recovery@example.com',
      password: '12345678',
      termsVersion: CURRENT_TERMS_VERSION,
      termsAcceptedAt: '2026-11-22T00:00:00.000Z',
      language: 'ar',
    }).success).toBe(false);
    expect(registerSchema.safeParse({
      username: 'amina',
      password: '12345678',
    }).success).toBe(false);
    expect(registerSchema.safeParse({
      username: 'amina',
      email: 'not-an-email',
      password: '12345678',
    }).success).toBe(false);
  });

  it('requires the current legal version and an acceptance timestamp for registration', () => {
    const validRegistration = {
      username: 'amina',
      email: 'recovery@example.com',
      password: '12345678',
      termsVersion: CURRENT_TERMS_VERSION,
      termsAcceptedAt: '2026-11-22T00:00:00.000Z',
    };
    expect(registerSchema.safeParse(validRegistration).success).toBe(true);
    expect(registerSchema.safeParse({
      ...validRegistration,
      termsVersion: '0.9',
    }).success).toBe(false);
    expect(registerSchema.safeParse({
      ...validRegistration,
      termsAcceptedAt: undefined,
    }).success).toBe(false);
    expect(registerSchema.safeParse({
      ...validRegistration,
      termsAcceptedAt: 'not-a-date',
    }).success).toBe(false);
  });

  it('rejects usernames outside the 3 to 20 character format and short passwords', () => {
    for (const username of ['ab', 'username-that-is-longer-than-twenty', 'a b', 'test-name']) {
      expect(registerSchema.safeParse({
        username,
        email: 'recovery@example.com',
        password: '12345678',
      }).success).toBe(false);
    }
    expect(registerSchema.safeParse({
      username: 'amina',
      email: 'recovery@example.com',
      password: '1234567',
    }).success).toBe(false);
  });

  it('requires a password for login', () => {
    expect(loginSchema.safeParse({ username: 'amina' }).success).toBe(false);
    expect(loginSchema.safeParse({ phoneNumber: '+237670000000', password: 'secret' }).success).toBe(false);
  });

  it('returns the common JSON error shape for malformed request bodies', async () => {
    const response = await app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        code: 'INVALID_JSON',
        message: 'Le corps de la requête doit être un JSON valide.',
      },
      request_id: expect.any(String),
    });
  });

  it('requires a bearer token to read the current profile', async () => {
    const response = await app.request('/api/auth/me');

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Connecte-toi pour continuer.',
      },
      request_id: expect.any(String),
    });
  });

  it('does not grant cross-origin access to unconfigured websites', async () => {
    const response = await app.request('/api/health', {
      headers: { Origin: 'https://untrusted.example' },
    }, createHealthBindings());

    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('grants CORS only to configured production origins', async () => {
    const response = await app.request(
      '/api/health',
      { headers: { Origin: 'https://mboamessenger.com' } },
      createHealthBindings(),
    );

    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://mboamessenger.com');
  });

  it('rejects browser WebSockets from untrusted origins', async () => {
    const response = await app.request(
      '/api/conversations/socket',
      {
        headers: {
          Upgrade: 'websocket',
          Origin: 'https://untrusted.example',
          'Sec-WebSocket-Protocol': 'mboa, mboa.v2, mboa.ticket.invalid',
        },
      },
      createHealthBindings(),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'ORIGIN_NOT_ALLOWED' },
    });
  });
});

describe('password hashing', () => {
  it('stores a salted PBKDF2 hash and verifies only the correct password', async () => {
    const firstHash = await hashPassword('a sufficiently long password');
    const secondHash = await hashPassword('a sufficiently long password');

    expect(firstHash).not.toBe(secondHash);
    expect(firstHash).toMatch(/^pbkdf2-sha256\$100000\$/);
    await expect(verifyPassword('a sufficiently long password', firstHash)).resolves.toBe(true);
    await expect(verifyPassword('a different password', firstHash)).resolves.toBe(false);
  });

  it('rejects malformed stored hashes explicitly', async () => {
    await expect(verifyPassword('password', 'invalid')).rejects.toThrow(
      'Invalid stored password hash.',
    );
  });
});

describe('access tokens', () => {
  it('signs and verifies a token for its intended audience', async () => {
    const token = await createAccessToken('user-123', jwtSecret);

    await expect(verifyAccessToken(token, jwtSecret)).resolves.toBe('user-123');
    await expect(verifyAccessToken(token, 'a-different-secret-that-is-at-least-32-bytes')).resolves.toBe(
      null,
    );
    await expect(verifyAccessToken('invalid.token.value', jwtSecret)).resolves.toBe(null);
  });

  it('preserves the session version in access tokens', async () => {
    const token = await createAccessToken('user-123', jwtSecret, 7);
    await expect(verifyAccessTokenClaims(token, jwtSecret)).resolves.toEqual({
      userId: 'user-123',
      tokenVersion: 7,
      role: 'user',
    });
  });

  it('signs the administrator role and rejects it if the database role differs', async () => {
    const token = await createAccessToken('admin-123', jwtSecret, 0, 'admin');
    await expect(verifyAccessTokenClaims(token, jwtSecret)).resolves.toEqual({
      userId: 'admin-123',
      tokenVersion: 0,
      role: 'admin',
    });

    const db = {
      prepare: () => ({
        bind: () => ({
          first: async () => ({ token_version: 0, role: 'user', deleted_at: null }),
        }),
      }),
    } as unknown as D1Database;
    await expect(verifyUserSessionClaims(token, jwtSecret, db)).resolves.toBeNull();
  });

  it('rejects signing keys shorter than 32 bytes', async () => {
    await expect(createAccessToken('user-123', 'too-short')).rejects.toMatchObject({
      code: 'AUTH_NOT_CONFIGURED',
    });
  });

  it('rejects a token after its user session version changes', async () => {
    const token = await createAccessToken('user-123', jwtSecret, 0);
    const db = {
      prepare: () => ({
        bind: () => ({
          first: async () => ({ token_version: 1 }),
        }),
      }),
    } as unknown as D1Database;

    await expect(verifyUserSessionClaims(token, jwtSecret, db)).resolves.toBeNull();
  });
});
