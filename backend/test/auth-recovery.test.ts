import { describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import {
  generateAuthCodeSalt,
  hashPasswordResetCode,
  hashPasswordResetToken,
} from '../src/lib/auth-codes';
import { verifyPassword } from '../src/lib/password';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';

type RecoveryUser = {
  id: string;
  username: string;
  email: string | null;
  email_verifie: number;
  language: 'fr' | 'en';
  password_hash: string;
  token_version: number;
};

type ResetRow = {
  id: string;
  user_id: string;
  email: string;
  language: 'fr' | 'en';
  code_hash: string;
  code_salt: string;
  expires_at: number;
  legacy_expires_at?: number;
  attempts: number;
  used_at: string | null;
  created_at: string;
  reset_token_hash: string | null;
  reset_token_expires_at: number | null;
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

function createRecoveryDatabase(
  initialUser: Partial<RecoveryUser> | null = {},
) {
  const user: RecoveryUser | null = initialUser === null
    ? null
    : {
        id: 'user-123',
        username: 'amina',
        email: 'person@example.com',
        email_verifie: 1,
        language: 'fr',
        password_hash: 'old-password-hash',
        token_version: 0,
        ...initialUser,
      };
  const resets: ResetRow[] = [];
  const rateLimits = new Map<string, { startedAt: number; attempts: number }>();

  const result = (changes = 0) => ({
    success: true,
    results: [],
    meta: d1Result(changes),
  });

  const db = {
    prepare(sql: string) {
      let bindings: unknown[] = [];
      const statement = {
        sql,
        get bindings() { return bindings; },
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        async first() {
          if (sql.includes('SELECT id, email, language FROM users')) {
            if (!user || user.email_verifie !== 1 || !user.email) return null;
            if (sql.includes('WHERE email =')) {
              return user.email.toLowerCase() === String(bindings[0]).toLowerCase()
                ? { id: user.id, email: user.email, language: user.language }
                : null;
            }
            return user.username.toLowerCase() === String(bindings[0]).toLowerCase()
              ? { id: user.id, email: user.email, language: user.language }
              : null;
          }
          if (sql.includes('SELECT created_at FROM password_resets')) {
            const latest = resets
              .filter((reset) => reset.user_id === bindings[0])
              .sort((left, right) => right.created_at.localeCompare(left.created_at))[0];
            return latest ? { created_at: latest.created_at } : null;
          }
          if (sql.includes('FROM password_resets AS r') && sql.includes('r.reset_token_expires_at')) {
            const reset = resets.find((item) => item.reset_token_hash === bindings[0]);
            return reset ? { ...reset } : null;
          }
          if (sql.includes('FROM password_resets AS r')) {
            if (!user || user.email_verifie !== 1 || !user.email) return null;
            const [emailEnabled, email, usernameEnabled, username] = bindings;
            const matches = (Number(emailEnabled) === 1 && user.email.toLowerCase() === String(email).toLowerCase())
              || (Number(usernameEnabled) === 1 && user.username.toLowerCase() === String(username).toLowerCase());
            if (!matches) return null;
            const latest = resets
              .filter((reset) => reset.user_id === user.id)
              .sort((left, right) => right.created_at.localeCompare(left.created_at))[0];
            return latest ? { ...latest } : null;
          }
          return null;
        },
        async all() {
          if (sql.includes('SELECT attempts FROM auth_login_attempts')) {
            return {
              success: true,
              results: (bindings as string[]).map((key) => ({
                attempts: rateLimits.get(key)?.attempts ?? 0,
              })),
              meta: d1Result(),
            };
          }
          return { success: true, results: [], meta: d1Result() };
        },
        async run() {
          if (sql.includes('INSERT INTO auth_login_attempts')) {
            const [key, now, windowMs] = bindings as [string, number, number];
            const current = rateLimits.get(key);
            if (!current || current.startedAt + windowMs <= now) {
              rateLimits.set(key, { startedAt: now, attempts: 1 });
            } else {
              current.attempts += 1;
            }
            return result(1);
          }
          if (sql.includes('UPDATE password_resets SET attempts = attempts + 1')) {
            const reset = resets.find((item) => item.id === bindings[0]);
            if (!reset || reset.attempts >= 5) return result();
            reset.attempts += 1;
            return result(1);
          }
          if (sql.includes('UPDATE password_resets') && sql.includes('SET reset_token_hash = ?')) {
            const [tokenHash, expiresAt, id] = bindings as [string, number, string];
            const reset = resets.find((item) => item.id === id);
            if (!reset || reset.used_at || reset.reset_token_hash || reset.expires_at <= Date.now()) {
              return result();
            }
            reset.reset_token_hash = tokenHash;
            reset.reset_token_expires_at = expiresAt;
            return result(1);
          }
          return result();
        },
      };
      return statement;
    },
    async batch(statements: Array<{ sql?: string; bindings?: unknown[]; run: () => Promise<ReturnType<typeof result>> }>) {
      const results = [];
      for (const statement of statements) {
        const sql = statement.sql ?? '';
        const bindings = statement.bindings ?? [];
        if (sql.includes('INSERT INTO password_resets')) {
          if (!sql.includes('expire_le')) {
            throw new Error('NOT NULL constraint failed: password_resets.expire_le');
          }
          const [id, userId, codeHash, codeSalt, expiresAt, legacyExpiresAt, createdAt] = bindings;
          if (user && userId === user.id) {
            resets.push({
              id: String(id),
              user_id: String(userId),
              email: user.email ?? '',
              language: user.language,
              code_hash: String(codeHash),
              code_salt: String(codeSalt),
              expires_at: Number(expiresAt),
              legacy_expires_at: Number(legacyExpiresAt),
              attempts: 0,
              used_at: null,
              created_at: String(createdAt),
              reset_token_hash: null,
              reset_token_expires_at: null,
            });
            results.push(result(1));
          } else {
            results.push(result());
          }
        } else if (sql.includes('UPDATE users') && sql.includes('SET password_hash')) {
          const [passwordHash, userId, resetId, , resetTokenHash, now] = bindings;
          const reset = resets.find((item) => item.id === resetId
            && item.user_id === userId
            && item.reset_token_hash === resetTokenHash
            && item.used_at === null
            && (item.reset_token_expires_at ?? 0) > Number(now));
          if (user && user.id === userId && reset) {
            user.password_hash = String(passwordHash);
            user.token_version += 1;
            results.push(result(1));
          } else {
            results.push(result());
          }
        } else if (sql.includes('UPDATE password_resets SET used_at = ?')) {
          const [usedAt, userId] = bindings;
          let changes = 0;
          for (const reset of resets) {
            if (reset.user_id === userId && reset.used_at === null) {
              reset.used_at = String(usedAt);
              reset.reset_token_hash = null;
              changes += 1;
            }
          }
          results.push(result(changes));
        } else {
          results.push(await statement.run());
        }
      }
      return results;
    },
  };

  return {
    db: db as unknown as D1Database,
    user,
    resets,
  };
}

async function callRecoveryRoute(
  DB: D1Database,
  path: '/auth/forgot-password' | '/auth/verify-reset-code' | '/auth/reset-password',
  body: unknown,
  pending: Promise<unknown>[] = [],
) {
  return app.request(
    path,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.80' },
      body: JSON.stringify(body),
    },
    {
      DB,
      JWT_SECRET: jwtSecret,
      APP_ENV: 'production',
      EMAIL_FROM: 'mboa <no-reply@example.com>',
      RESEND_API_KEY: 'test-key',
    },
    { waitUntil: (promise: Promise<unknown>) => { pending.push(promise); } } as ExecutionContext,
  );
}

describe('password recovery', () => {
  it('keeps forgot-password responses neutral for unknown and email-less accounts', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    try {
      const unknown = createRecoveryDatabase(null);
      const emailLess = createRecoveryDatabase({ email: null, email_verifie: 0 });
      const unknownResponse = await callRecoveryRoute(
        unknown.db,
        '/auth/forgot-password',
        { identifier: 'person@example.com' },
      );
      const emailLessResponse = await callRecoveryRoute(
        emailLess.db,
        '/auth/forgot-password',
        { identifier: 'amina' },
      );

      expect(unknownResponse.status).toBe(202);
      expect(emailLessResponse.status).toBe(202);
      expect(await unknownResponse.json()).toMatchObject({ data: { accepted: true } });
      expect(await emailLessResponse.json()).toMatchObject({ data: { accepted: true } });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sends a salted code by username and consumes a one-time reset token', async () => {
    const account = createRecoveryDatabase();
    const requests: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal('fetch', fetch);

    try {
      const pending: Promise<unknown>[] = [];
      const sent = await callRecoveryRoute(
        account.db,
        '/auth/forgot-password',
        { identifier: 'amina' },
        pending,
      );
      await Promise.all(pending);

      expect(sent.status).toBe(202);
      expect(account.resets).toHaveLength(1);
      expect(account.resets[0].code_salt).not.toBe('');
      expect(account.resets[0].legacy_expires_at).toBe(account.resets[0].expires_at);
      expect(account.resets[0].code_hash).not.toMatch(/^\d{6}$/);
      expect(requests[0]).toMatchObject({
        subject: 'Votre code de réinitialisation mboa Messenger',
        from: 'mboa <no-reply@example.com>',
        to: ['person@example.com'],
      });
      expect(requests[0].html).toContain('#174D3A');
      expect(requests[0].html).toContain('#D6A84F');

      const code = String(requests[0].text).match(/\b\d{6}\b/)?.[0];
      expect(code).toBeTruthy();
      const verification = await callRecoveryRoute(
        account.db,
        '/auth/verify-reset-code',
        { identifier: 'amina', code },
      );
      expect(verification.status).toBe(200);
      const { data } = await verification.json() as { data: { resetToken: string } };
      expect(data.resetToken).toMatch(/^[a-f\d]{64}$/i);
      expect(account.resets[0].reset_token_hash).toBe(await hashPasswordResetToken(data.resetToken));
      expect(account.resets[0].reset_token_hash).not.toBe(data.resetToken);

      const resetResponse = await callRecoveryRoute(
        account.db,
        '/auth/reset-password',
        { resetToken: data.resetToken, newPassword: 'a secure new password' },
      );
      expect(resetResponse.status).toBe(200);
      expect(account.user?.token_version).toBe(1);
      expect(account.resets[0].used_at).toBeTruthy();
      expect(await verifyPassword('a secure new password', account.user?.password_hash ?? '')).toBe(true);

      const reused = await callRecoveryRoute(
        account.db,
        '/auth/reset-password',
        { resetToken: data.resetToken, newPassword: 'another secure password' },
      );
      expect(reused.status).toBe(400);
      expect(await reused.json()).toMatchObject({
        error: { code: 'RESET_TOKEN_INVALID' },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  }, 15_000);

  it('invalidates a code after five attempts and reports expiration explicitly', async () => {
    const account = createRecoveryDatabase();
    const salt = generateAuthCodeSalt();
    account.resets.push({
      id: 'reset-123',
      user_id: 'user-123',
      email: 'person@example.com',
      language: 'fr',
      code_hash: await hashPasswordResetCode('123456', salt),
      code_salt: salt,
      expires_at: Date.now() + 10 * 60 * 1000,
      attempts: 0,
      used_at: null,
      created_at: new Date().toISOString(),
      reset_token_hash: null,
      reset_token_expires_at: null,
    });

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await callRecoveryRoute(account.db, '/auth/verify-reset-code', {
        identifier: 'person@example.com',
        code: '000000',
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: 'RESET_CODE_INVALID' },
      });
    }
    const fifthAttempt = await callRecoveryRoute(account.db, '/auth/verify-reset-code', {
      identifier: 'person@example.com',
      code: '000000',
    });
    expect(fifthAttempt.status).toBe(429);
    expect(await fifthAttempt.json()).toMatchObject({
      error: { code: 'RESET_CODE_TOO_MANY_ATTEMPTS' },
    });
    expect(account.resets[0].attempts).toBe(5);

    account.resets[0].attempts = 0;
    account.resets[0].expires_at = Date.now() - 1;
    const expired = await callRecoveryRoute(account.db, '/auth/verify-reset-code', {
      identifier: 'person@example.com',
      code: '123456',
    });
    expect(expired.status).toBe(410);
    expect(await expired.json()).toMatchObject({
      error: { code: 'RESET_CODE_EXPIRED' },
    });
  }, 15_000);

  it('limits requests and rejects an expired reset token', async () => {
    const account = createRecoveryDatabase();
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const pending: Promise<unknown>[] = [];
        const response = await callRecoveryRoute(
          account.db,
          '/auth/forgot-password',
          { identifier: 'amina' },
          pending,
        );
        await Promise.all(pending);
        expect(response.status).toBe(202);
      }
      const limited = await callRecoveryRoute(account.db, '/auth/forgot-password', {
        identifier: 'amina',
      });
      expect(limited.status).toBe(429);
      expect(await limited.json()).toMatchObject({
        error: { code: 'RESET_RATE_LIMITED' },
      });

      const token = 'a'.repeat(64);
      account.resets.push({
        id: 'expired-token',
        user_id: 'user-123',
        email: 'person@example.com',
        language: 'fr',
        code_hash: '',
        code_salt: '',
        expires_at: Date.now() - 1,
        attempts: 0,
        used_at: null,
        created_at: new Date().toISOString(),
        reset_token_hash: await hashPasswordResetToken(token),
        reset_token_expires_at: Date.now() - 1,
      });
      const expired = await callRecoveryRoute(account.db, '/auth/reset-password', {
        resetToken: token,
        newPassword: 'a secure new password',
      });
      expect(expired.status).toBe(410);
      expect(await expired.json()).toMatchObject({
        error: { code: 'RESET_TOKEN_EXPIRED' },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  }, 15_000);
});
