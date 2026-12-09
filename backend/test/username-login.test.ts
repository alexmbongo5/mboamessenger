import { describe, expect, it } from 'vitest';
import { hashPassword } from '../src/lib/password';
import { app } from '../src/index';
import { CURRENT_TERMS_VERSION } from '../src/lib/legal';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';
const owner = {
  id: 'user-123',
  username: 'amina_n',
  phone_number: '+237670000001',
  display_name: 'Amina N.',
  password_hash: '',
  language: 'fr' as const,
  email: null,
  email_verifie: 0,
  token_version: 0,
  is_verified: 0,
  role: 'user' as const,
  deleted_at: null as string | null,
};

function d1Result(changes = 0) {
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

function createDatabase(options: { attempts?: number; includeUser?: boolean } = {}) {
  const attempts = new Map<string, number>();
  const users = new Map<
    string,
    Omit<typeof owner, 'email'> & {
      email: string | null;
      terms_version?: string;
      terms_accepted_at?: string;
    }
  >();
  if (options.includeUser !== false) users.set(owner.username, owner);
  const initialAttempts = options.attempts ?? 0;
  const db = {
    prepare(sql: string) {
      let bindings: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        async first() {
          if (sql.includes('FROM users WHERE username')) {
            return users.get(String(bindings[0]).toLowerCase()) ?? null;
          }
          if (sql.includes('FROM users WHERE id')) {
            return [...users.values()].find((user) => user.id === String(bindings[0])) ?? null;
          }
          return null;
        },
        async all() {
          if (sql.includes('FROM auth_login_attempts')) {
            const keys = bindings.map(String);
            return {
              success: true,
              results: keys.map((bucket_key) => ({
                bucket_key,
                attempts: attempts.get(bucket_key) ?? initialAttempts,
              })),
              meta: d1Result(),
            };
          }
          return { success: true, results: [], meta: d1Result() };
        },
        async run() {
          if (sql.includes('INSERT INTO auth_login_attempts')) {
            const key = String(bindings[0]);
            attempts.set(key, (attempts.get(key) ?? initialAttempts) + 1);
          } else if (sql.includes('INSERT INTO users')) {
            const user = {
              id: String(bindings[0]),
              username: String(bindings[1]),
              phone_number: String(bindings[2]),
              display_name: String(bindings[3]),
              password_hash: String(bindings[4]),
              language: String(bindings[5]) as typeof owner.language,
              email: String(bindings[6]),
              terms_version: String(bindings[7]),
              terms_accepted_at: String(bindings[8]),
              email_verifie: 0,
              token_version: 0,
              is_verified: 0,
              role: 'user' as const,
              deleted_at: null,
            };
            users.set(user.username.toLowerCase(), user);
          } else if (sql.includes('DELETE FROM auth_login_attempts')) {
            if (sql.includes('IN (?, ?)')) {
              for (const key of bindings.map(String)) attempts.delete(key);
            }
          }
          return { success: true, results: [], meta: d1Result(1) };
        },
      };
      return statement;
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      for (const statement of statements) await statement.run();
      return statements.map(() => ({ success: true, results: [], meta: d1Result(1) }));
    },
  };

  return { db: db as unknown as D1Database, users };
}

async function requestLogin(
  path: string,
  body: unknown,
  DB: D1Database,
  ip = '203.0.113.10',
) {
  return app.request(
    path,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': ip,
      },
      body: JSON.stringify(body),
    },
    { DB, JWT_SECRET: jwtSecret, APP_ENV: 'test' },
    { waitUntil: (promise) => { void promise; } } as ExecutionContext,
  );
}

describe('username authentication', () => {
  it('accepts a username and password, returning a signed session', async () => {
    owner.password_hash = await hashPassword('A correct password');
    const response = await requestLogin(
      '/auth/login',
      { username: '  AMINA_N ', password: 'A correct password' },
      createDatabase().db,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        accessToken: expect.any(String),
        user: {
          id: owner.id,
          username: owner.username,
          displayName: owner.display_name,
          phoneNumber: owner.phone_number,
        },
      },
    });
  });

  it('uses a same-site HttpOnly cookie instead of returning a bearer token to the Web app', async () => {
    owner.password_hash = await hashPassword('A correct password');
    const response = await app.request(
      'https://api.mboamessenger.com/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://mboamessenger.com',
          'CF-Connecting-IP': '203.0.113.12',
        },
        body: JSON.stringify({ username: owner.username, password: 'A correct password' }),
      },
      {
        DB: createDatabase().db,
        JWT_SECRET: jwtSecret,
        APP_ENV: 'test',
        CORS_ORIGINS: 'https://mboamessenger.com',
        WEB_SESSION_ORIGIN: 'https://mboamessenger.com',
        WEB_API_ORIGIN: 'https://api.mboamessenger.com',
      },
      { waitUntil: (promise) => { void promise; } } as ExecutionContext,
    );
    const payload = await response.json() as {
      data: { accessToken?: string; cookieSession?: boolean; csrfToken?: string };
    };
    const setCookie = response.headers.get('Set-Cookie') ?? '';

    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://mboamessenger.com');
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(payload.data).toMatchObject({
      cookieSession: true,
      csrfToken: expect.stringMatching(/^[a-f\d]{64}$/),
    });
    expect(payload.data.accessToken).toBeUndefined();
    expect(setCookie).toContain('__Host-mboa-session=');
    expect(setCookie).toContain('__Host-mboa-csrf=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');

    const sessionToken = setCookie.match(/__Host-mboa-session=([^;,]+)/)?.[1];
    const csrfToken = payload.data.csrfToken;
    expect(sessionToken).toBeTruthy();
    expect(csrfToken).toBeTruthy();
    const currentUser = await app.request(
      'https://api.mboamessenger.com/auth/me',
      {
        headers: {
          Origin: 'https://mboamessenger.com',
          Authorization: 'Bearer __mboa_cookie_session__',
          Cookie: `__Host-mboa-session=${sessionToken}; __Host-mboa-csrf=${csrfToken}`,
        },
      },
      {
        DB: createDatabase().db,
        JWT_SECRET: jwtSecret,
        CORS_ORIGINS: 'https://mboamessenger.com',
        WEB_SESSION_ORIGIN: 'https://mboamessenger.com',
        WEB_API_ORIGIN: 'https://api.mboamessenger.com',
      },
    );
    expect(currentUser.status).toBe(200);
    expect(await currentUser.json()).toMatchObject({
      data: { user: { id: owner.id, username: owner.username } },
    });

    const logout = await app.request(
      'https://api.mboamessenger.com/auth/logout',
      {
        method: 'POST',
        headers: {
          Origin: 'https://mboamessenger.com',
          'X-CSRF-Token': csrfToken!,
          Cookie: `__Host-mboa-session=${sessionToken}; __Host-mboa-csrf=${csrfToken}`,
        },
      },
      {
        DB: createDatabase().db,
        JWT_SECRET: jwtSecret,
        CORS_ORIGINS: 'https://mboamessenger.com',
        WEB_SESSION_ORIGIN: 'https://mboamessenger.com',
        WEB_API_ORIGIN: 'https://api.mboamessenger.com',
      },
    );
    expect(logout.status).toBe(200);
    expect(logout.headers.get('Set-Cookie')).toContain('Max-Age=0');
  });

  it('rejects first-party cookie mutations without the matching CSRF token', async () => {
    const response = await app.request(
      'https://api.mboamessenger.com/auth/logout',
      {
        method: 'POST',
        headers: {
          Origin: 'https://mboamessenger.com',
          Cookie: '__Host-mboa-session=not-a-jwt; __Host-mboa-csrf=' + 'a'.repeat(64),
        },
      },
      {
        DB: createDatabase().db,
        JWT_SECRET: jwtSecret,
        CORS_ORIGINS: 'https://mboamessenger.com',
        WEB_SESSION_ORIGIN: 'https://mboamessenger.com',
        WEB_API_ORIGIN: 'https://api.mboamessenger.com',
      },
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'CSRF_INVALID' },
    });
  });

  it('bootstraps a CSRF token without exposing whether a Web session exists', async () => {
    const response = await app.request(
      'https://api.mboamessenger.com/auth/session',
      { headers: { Origin: 'https://mboamessenger.com' } },
      {
        DB: createDatabase().db,
        JWT_SECRET: jwtSecret,
        CORS_ORIGINS: 'https://mboamessenger.com',
        WEB_SESSION_ORIGIN: 'https://mboamessenger.com',
        WEB_API_ORIGIN: 'https://api.mboamessenger.com',
      },
    );
    const payload = await response.json() as {
      data: { user: unknown; csrfToken: string | null };
    };

    expect(response.status).toBe(200);
    expect(payload.data).toMatchObject({
      user: null,
      csrfToken: expect.stringMatching(/^[a-f\d]{64}$/),
    });
    expect(response.headers.get('Set-Cookie')).toContain('__Host-mboa-csrf=');
  });

  it('uses the same generic message for an unknown user and an incorrect password', async () => {
    owner.password_hash = await hashPassword('A correct password');
    const wrongPassword = await requestLogin(
      '/api/auth/login',
      { username: owner.username, password: 'incorrect password' },
      createDatabase().db,
    );
    const unknownUser = await requestLogin(
      '/api/auth/login',
      { username: 'unknown_user', password: 'incorrect password' },
      createDatabase({ includeUser: false }).db,
      '203.0.113.11',
    );

    expect(wrongPassword.status).toBe(401);
    expect(unknownUser.status).toBe(401);
    const wrongPasswordPayload = await wrongPassword.json() as { error: unknown };
    const unknownUserPayload = await unknownUser.json() as { error: unknown };
    expect(wrongPasswordPayload.error).toEqual(unknownUserPayload.error);
    expect(wrongPasswordPayload).toMatchObject({
      error: { message: 'Identifiants incorrects' },
    });
  });

  it('blocks requests after the per-IP or per-username attempt limit', async () => {
    const response = await requestLogin(
      '/auth/login',
      { username: 'amina_n', password: 'anything' },
      createDatabase({ attempts: 5 }).db,
    );

    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({
      error: { code: 'AUTH_RATE_LIMITED' },
    });
  });

  it('checks username availability without regard to letter case', async () => {
    const available = await app.request(
      '/auth/username-available?username=New.Name_2',
      { headers: { 'CF-Connecting-IP': '203.0.113.20' } },
      { DB: createDatabase().db, JWT_SECRET: jwtSecret },
    );
    const taken = await app.request(
      '/auth/username-available?username=AMINA_N',
      { headers: { 'CF-Connecting-IP': '203.0.113.21' } },
      { DB: createDatabase().db, JWT_SECRET: jwtSecret },
    );

    expect(available.status).toBe(200);
    expect(await available.json()).toEqual({
      data: { username: 'new.name_2', available: true },
    });
    expect(taken.status).toBe(200);
    expect(await taken.json()).toEqual({
      data: { username: 'amina_n', available: false },
    });
  });

  it('rejects malformed usernames in availability checks', async () => {
    const response = await app.request(
      '/auth/username-available?username=ab',
      { headers: { 'CF-Connecting-IP': '203.0.113.22' } },
      { DB: createDatabase().db, JWT_SECRET: jwtSecret },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'INVALID_USERNAME' },
    });
  });

  it('registers with an email and stores a salted PBKDF2 hash', async () => {
    const database = createDatabase({ includeUser: false });
    const response = await requestLogin(
      '/auth/register',
      {
        username: 'New.Name_2',
        email: 'recovery@example.com',
        password: 'password8',
        termsVersion: CURRENT_TERMS_VERSION,
        termsAcceptedAt: '2026-11-22T00:00:00.000Z',
      },
      database.db,
      '203.0.113.23',
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      data: {
        accessToken: expect.any(String),
        user: {
          username: 'new.name_2',
          displayName: 'new.name_2',
          phoneNumber: null,
        },
      },
    });
    const registeredUser = database.users.get('new.name_2');
    expect(registeredUser?.password_hash).toMatch(/^pbkdf2-sha256\$100000\$/);
    expect(registeredUser?.phone_number).toMatch(/^internal:/);
    expect(registeredUser?.terms_version).toBe(CURRENT_TERMS_VERSION);
    expect(registeredUser?.terms_accepted_at).toBe('2026-11-22T00:00:00.000Z');
  });

  it('refuses registration when legal acceptance is missing', async () => {
    const database = createDatabase({ includeUser: false });
    const response = await requestLogin(
      '/auth/register',
      {
        username: 'newuser',
        email: 'recovery@example.com',
        password: 'password8',
      },
      database.db,
      '203.0.113.26',
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(database.users.size).toBe(0);
  });

  it('rejects usernames already registered with a different letter case', async () => {
    const response = await requestLogin(
      '/auth/register',
      {
        username: 'AMINA_N',
        email: 'recovery@example.com',
        password: 'password8',
        termsVersion: CURRENT_TERMS_VERSION,
        termsAcceptedAt: '2026-11-22T00:00:00.000Z',
      },
      createDatabase().db,
      '203.0.113.25',
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'USERNAME_ALREADY_TAKEN' },
    });
  });

  it('rate limits registration attempts', async () => {
    const response = await requestLogin(
      '/auth/register',
      {
        username: 'newuser',
        email: 'recovery@example.com',
        password: 'password8',
        termsVersion: CURRENT_TERMS_VERSION,
        termsAcceptedAt: '2026-11-22T00:00:00.000Z',
      },
      createDatabase({ includeUser: false, attempts: 5 }).db,
      '203.0.113.24',
    );

    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({
      error: { code: 'AUTH_RATE_LIMITED' },
    });
  });
});
