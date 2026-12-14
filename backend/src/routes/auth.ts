import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AuthVariables, Bindings } from '../env';
import { ApiError } from '../errors';
import { assertJwtConfiguration, createAccessToken } from '../lib/jwt';
import { isDeletedAccountSession, revokeUserWebSockets, verifyUserSessionClaims } from '../lib/session';
import { hashPassword, verifyPassword } from '../lib/password';
import { isReservedOfficialName } from '../lib/official-account';
import { CURRENT_TERMS_VERSION } from '../lib/legal';
import { languageSchema, type SupportedLanguage } from '../lib/languages';
import {
  AUTH_CODE_LIFETIME_MS,
  AUTH_CODE_RATE_LIMIT_WINDOW_MS,
  AUTH_CODE_RESEND_DELAY_MS,
  constantTimeHexEqual,
  generateAuthCode,
  generateAuthCodeSalt,
  generatePasswordResetToken,
  hashAuthCode,
  hashPasswordResetCode,
  hashPasswordResetToken,
  maskEmail,
} from '../lib/auth-codes';
import { queueEmail } from '../lib/email';
import { createEmailVerification, verifyEmailCode } from '../lib/email-verification';
import { consumeRateLimit } from '../lib/rate-limit';
import {
  CSRF_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  WEB_COOKIE_SESSION_MARKER,
  clearedSessionCookie,
  clearedSessionCookies,
  createCsrfToken,
  csrfCookie,
  getCookieValue,
  isFirstPartyWebSessionRequest,
  sessionCookie,
} from '../lib/web-session';

const phoneNumberSchema = z
  .string()
  .trim()
  .transform((value: string) => value.replace(/[\s()-]/g, ''))
  .transform((value: string) => (value.startsWith('+') ? value : `+${value}`))
  .pipe(z.string().regex(/^\+[1-9]\d{6,14}$/, 'Numéro de téléphone invalide.'));
const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.string().regex(/^[a-z0-9._]{3,20}$/, 'Utilise 3 à 20 lettres, chiffres, points ou tirets bas.'));
export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.string().email().max(254));

export const registerSchema = z.object({
  username: usernameSchema,
  email: emailSchema,
  password: z.string().min(8, 'Le mot de passe doit contenir au moins 8 caractères.').max(128),
  language: languageSchema.default('fr'),
  termsVersion: z.literal(CURRENT_TERMS_VERSION),
  termsAcceptedAt: z.string().datetime(),
});

const loginUsernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.string().regex(/^[a-z0-9._]{3,24}$/, 'Nom d’utilisateur invalide.'));
const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(8, 'Le nouveau mot de passe doit contenir au moins 8 caractères.').max(128),
});

export const loginSchema = z.object({
  username: loginUsernameSchema,
  password: z.string().min(1).max(128),
});

type RegisterInput = z.output<typeof registerSchema>;
type LoginInput = z.output<typeof loginSchema>;
type PublicUser = {
  id: string;
  username: string;
  displayName: string;
  phoneNumber: string | null;
  language: SupportedLanguage;
  emailMasked: string | null;
  emailVerified: boolean;
  isVerified: boolean;
  role: 'user' | 'admin';
};
type AuthContext = Context<{ Bindings: Bindings; Variables: AuthVariables }>;

function addCookie(context: AuthContext, value: string): void {
  context.header('Set-Cookie', value, { append: true });
}

function sessionResponse(
  context: AuthContext,
  accessToken: string,
  user: PublicUser,
  status: 200 | 201 = 200,
): Response {
  if (!isFirstPartyWebSessionRequest(context.req.raw, context.env)) {
    return context.json({ data: { accessToken, user } }, status);
  }

  const csrfToken = createCsrfToken();
  addCookie(context, sessionCookie(accessToken));
  addCookie(context, csrfCookie(csrfToken));
  return context.json({ data: { cookieSession: true, csrfToken, user } }, status);
}

const authRoutes = new Hono<{
  Bindings: Bindings;
  Variables: AuthVariables;
}>();

const dummyPasswordHash =
  'pbkdf2-sha256$100000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const LOGIN_LIMIT = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

async function readBody<Schema extends z.ZodType>(
  context: AuthContext,
  schema: Schema,
): Promise<z.output<Schema>> {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new ApiError(400, 'INVALID_JSON', 'Le corps de la requête doit être un JSON valide.');
    }
    throw error;
  }

  const result = schema.safeParse(body);
  if (!result.success) {
    throw new ApiError(400, 'INVALID_REQUEST', 'Vérifie les informations saisies.');
  }
  return result.data;
}

function toPublicUser(user: {
  id: string;
  username: string;
  display_name: string;
  phone_number: string;
  language: SupportedLanguage;
  email?: string | null;
  email_verifie?: number;
  is_verified?: number;
  role?: 'user' | 'admin';
}): PublicUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    phoneNumber: user.phone_number.startsWith('internal:') ? null : user.phone_number,
    language: user.language,
    emailMasked: maskEmail(user.email ?? null),
    emailVerified: user.email_verifie === 1,
    isVerified: user.is_verified === 1,
    role: user.role ?? 'user',
  };
}

async function consumeAuthRateLimit(
  context: AuthContext,
  scope: string,
  username: string,
  limit = LOGIN_LIMIT,
): Promise<void> {
  const ipAddress = context.req.header('CF-Connecting-IP') ?? 'unknown';
  if (!await consumeRateLimit(
    context.env.DB,
    ipAddress,
    scope,
    username,
    limit,
    LOGIN_WINDOW_MS,
  )) {
    throw new ApiError(429, 'AUTH_RATE_LIMITED', 'Trop de tentatives. Réessaie dans 15 minutes.');
  }
}

async function consumeScopedAuthRateLimit(
  context: AuthContext,
  scope: string,
  identity: string,
  limit: number,
  windowMs = AUTH_CODE_RATE_LIMIT_WINDOW_MS,
): Promise<boolean> {
  const ipAddress = context.req.header('CF-Connecting-IP') ?? 'unknown';
  return consumeRateLimit(context.env.DB, ipAddress, scope, identity, limit, windowMs);
}

function authCodeError(): ApiError {
  return new ApiError(400, 'INVALID_OR_EXPIRED_CODE', 'Ce code est invalide ou a expiré.');
}

authRoutes.get('/username-available', async (context) => {
  const parsed = usernameSchema.safeParse(context.req.query('username'));
  if (!parsed.success) {
    throw new ApiError(
      400,
      'INVALID_USERNAME',
      'Utilise 3 à 20 lettres, chiffres, points ou tirets bas.',
    );
  }

  await consumeAuthRateLimit(context, 'username-availability', parsed.data, 30);
  if (isReservedOfficialName(parsed.data)) {
    return context.json({ data: { username: parsed.data, available: false } });
  }
  const user = await context.env.DB.prepare(
    'SELECT 1 FROM users WHERE username = ? COLLATE NOCASE LIMIT 1',
  )
    .bind(parsed.data)
    .first();
  return context.json({ data: { username: parsed.data, available: !user } });
});

authRoutes.get('/session', async (context) => {
  const firstPartyRequest = isFirstPartyWebSessionRequest(context.req.raw, context.env);
  let csrfToken: string | null = null;
  let user: PublicUser | null = null;
  if (firstPartyRequest) {
    csrfToken = getCookieValue(context.req.raw, CSRF_COOKIE_NAME);
    if (!csrfToken || !/^[a-f\d]{64}$/i.test(csrfToken)) {
      csrfToken = createCsrfToken();
      addCookie(context as AuthContext, csrfCookie(csrfToken));
    }

    const token = getCookieValue(context.req.raw, SESSION_COOKIE_NAME);
    if (token) {
      const session = await verifyUserSessionClaims(token, context.env.JWT_SECRET, context.env.DB);
      if (session) {
        const row = await context.env.DB.prepare(
          `SELECT id, username, phone_number, display_name, language, email, email_verifie,
                  is_verified, role
           FROM users WHERE id = ? LIMIT 1`,
        ).bind(session.userId).first<{
          id: string;
          username: string;
          phone_number: string;
          display_name: string;
          language: SupportedLanguage;
          email: string | null;
          email_verifie: number;
          is_verified: number;
          role: 'user' | 'admin';
        }>();
        if (row) user = toPublicUser(row);
      }
      if (!user) addCookie(context as AuthContext, clearedSessionCookie());
    }
  }
  return context.json({ data: { user, csrfToken } });
});

authRoutes.post('/logout', async (context) => {
  if (isFirstPartyWebSessionRequest(context.req.raw, context.env)) {
    for (const value of clearedSessionCookies()) addCookie(context as AuthContext, value);
  }
  return context.json({ data: { loggedOut: true } });
});

authRoutes.post('/register', async (context) => {
  const input: RegisterInput = await readBody(context, registerSchema);
  assertJwtConfiguration(context.env.JWT_SECRET);
  await consumeAuthRateLimit(context, 'registration', input.username);
  if (isReservedOfficialName(input.username)) {
    throw new ApiError(400, 'USERNAME_RESERVED', 'Ce nom est réservé au compte officiel mboa Messenger.');
  }
  const existingUser = await context.env.DB.prepare(
    'SELECT 1 FROM users WHERE username = ? COLLATE NOCASE LIMIT 1',
  )
    .bind(input.username)
    .first();
  if (existingUser) {
    throw new ApiError(409, 'USERNAME_ALREADY_TAKEN', 'Ce nom d’utilisateur est déjà utilisé.');
  }
  const existingEmail = await context.env.DB.prepare(
    'SELECT 1 FROM users WHERE email = ? COLLATE NOCASE LIMIT 1',
  )
    .bind(input.email)
    .first();
  if (existingEmail) {
    throw new ApiError(409, 'EMAIL_UNAVAILABLE', 'Impossible d’utiliser cette adresse e-mail.');
  }
  if (!await consumeScopedAuthRateLimit(
    context as AuthContext,
    'verification-send',
    input.email,
    3,
  )) {
    throw new ApiError(429, 'EMAIL_RATE_LIMITED', 'Attends avant de demander un autre code.');
  }

  const id = crypto.randomUUID();
  const accessToken = await createAccessToken(id, context.env.JWT_SECRET);
  const passwordHash = await hashPassword(input.password);
  const internalPhoneReference = `internal:${id}`;
  const result = await context.env.DB.prepare(
    `INSERT INTO users (
       id, username, phone_number, display_name, password_hash, language, email,
       terms_version, terms_accepted_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
  )
    .bind(
      id,
      input.username,
      internalPhoneReference,
      input.username,
      passwordHash,
      input.language,
      input.email,
      input.termsVersion,
      input.termsAcceptedAt,
    )
    .run();

  if (!result.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'La création du compte a échoué.');
  }
  if (result.meta.changes !== 1) {
    const existingUsername = await context.env.DB.prepare(
      'SELECT 1 FROM users WHERE username = ? COLLATE NOCASE LIMIT 1',
    )
      .bind(input.username)
      .first();
    if (existingUsername) {
      throw new ApiError(409, 'USERNAME_ALREADY_TAKEN', 'Ce nom d’utilisateur est déjà utilisé.');
    }
    const emailConflict = await context.env.DB.prepare(
      'SELECT 1 FROM users WHERE email = ? COLLATE NOCASE LIMIT 1',
    ).bind(input.email).first();
    if (emailConflict) {
      throw new ApiError(409, 'EMAIL_UNAVAILABLE', 'Impossible d’utiliser cette adresse e-mail.');
    }
    throw new ApiError(409, 'PHONE_ALREADY_REGISTERED', 'Ce numéro est déjà associé à un compte.');
  }

  const user = {
    id,
    username: input.username,
    display_name: input.username,
    phone_number: internalPhoneReference,
    language: input.language,
    email: input.email,
    email_verifie: 0,
    is_verified: 0,
    role: 'user' as const,
  };
  await createEmailVerification(
    context.env,
    context.executionCtx,
    id,
    input.email,
    input.language,
  );
  return sessionResponse(context as AuthContext, accessToken, toPublicUser(user), 201);
});

authRoutes.post('/login', async (context) => {
  const input: LoginInput = await readBody(context, loginSchema);
  assertJwtConfiguration(context.env.JWT_SECRET);
  await consumeAuthRateLimit(context, 'login', input.username);
  const now = Date.now();
  const lockout = await context.env.DB.prepare(
    'SELECT locked_until FROM auth_account_lockouts WHERE username_key = ? LIMIT 1',
  ).bind(input.username).first<{ locked_until: number | null }>();
  if (lockout?.locked_until && lockout.locked_until > now) {
    throw new ApiError(429, 'ACCOUNT_TEMPORARILY_LOCKED', 'Compte temporairement verrouillé après plusieurs échecs. Réessaie dans 15 minutes.');
  }
  const user = await context.env.DB.prepare(
    `SELECT id, username, phone_number, display_name, password_hash, language,
            email, email_verifie, token_version, is_verified, role
     FROM users WHERE username = ? COLLATE NOCASE AND deleted_at IS NULL LIMIT 1`,
  )
    .bind(input.username)
    .first<{
      id: string;
      username: string;
      phone_number: string;
      display_name: string;
      password_hash: string;
      language: SupportedLanguage;
      email: string | null;
      email_verifie: number;
      token_version: number;
      is_verified: number;
      role: 'user' | 'admin';
    }>();

  const passwordMatches = await verifyPassword(
    input.password,
    user?.password_hash ?? dummyPasswordHash,
  );
  if (!user || !passwordMatches) {
    const failed = await context.env.DB.prepare(
      `INSERT INTO auth_account_lockouts (username_key, failed_attempts, locked_until)
       VALUES (?, 1, NULL)
       ON CONFLICT(username_key) DO UPDATE SET
         failed_attempts = CASE
           WHEN auth_account_lockouts.locked_until IS NOT NULL
             AND auth_account_lockouts.locked_until <= ? THEN 1
           ELSE auth_account_lockouts.failed_attempts + 1
         END,
         locked_until = CASE
           WHEN (CASE
             WHEN auth_account_lockouts.locked_until IS NOT NULL
               AND auth_account_lockouts.locked_until <= ? THEN 1
             ELSE auth_account_lockouts.failed_attempts + 1
           END) >= ? THEN ?
           WHEN auth_account_lockouts.locked_until IS NOT NULL
             AND auth_account_lockouts.locked_until <= ? THEN NULL
           ELSE auth_account_lockouts.locked_until
         END`,
    ).bind(input.username, now, now, LOGIN_LIMIT, now + LOGIN_WINDOW_MS, now).run();
    if (!failed.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier les identifiants.');
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Identifiants incorrects');
  }

  const clearedLockout = await context.env.DB.prepare(
    'DELETE FROM auth_account_lockouts WHERE username_key = ?',
  ).bind(input.username).run();
  if (!clearedLockout.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de réinitialiser le verrouillage du compte.');
  const accessToken = await createAccessToken(user.id, context.env.JWT_SECRET, user.token_version, user.role);
  return sessionResponse(context as AuthContext, accessToken, toPublicUser(user));
});

export function authenticationMiddleware<Environment extends Bindings>(): MiddlewareHandler<{
  Bindings: Environment;
  Variables: AuthVariables;
}> {
  return async (context, next) => {
  const authorization = context.req.header('Authorization');
  const bearerToken = authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
  const firstPartyRequest = isFirstPartyWebSessionRequest(context.req.raw, context.env);
  const cookieToken = firstPartyRequest
    ? getCookieValue(context.req.raw, SESSION_COOKIE_NAME)
    : null;
  let token = bearerToken && bearerToken !== WEB_COOKIE_SESSION_MARKER
    ? bearerToken
    : cookieToken ?? undefined;

  if (!token && context.req.header('Upgrade')?.toLowerCase() === 'websocket') {
    const protocols = (context.req.header('Sec-WebSocket-Protocol') ?? '')
      .split(',')
      .map((protocol) => protocol.trim());
    if (protocols.includes('mboa')) {
      token = protocols
        .find((protocol) => protocol.startsWith('mboa.jwt.'))
        ?.slice('mboa.jwt.'.length);
    }
  }

  if (!token) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Connecte-toi pour continuer.');
  }

  const session = await verifyUserSessionClaims(token, context.env.JWT_SECRET, context.env.DB);
  if (!session) {
    if (await isDeletedAccountSession(token, context.env.JWT_SECRET, context.env.DB)) {
      throw new ApiError(401, 'ACCOUNT_DELETED', 'Ce compte a été supprimé.');
    }
    throw new ApiError(401, 'UNAUTHORIZED', 'Ta session a expiré. Reconnecte-toi.');
  }
  context.set('authUserId', session.userId);
  context.set('authTokenVersion', session.tokenVersion);
  context.set('authRole', session.role);
  await next();
  };
}

export const requireAuthentication = authenticationMiddleware<Bindings>();

authRoutes.get('/me', requireAuthentication, async (context) => {
  const user = await context.env.DB.prepare(
    `SELECT id, username, phone_number, display_name, language, email, email_verifie,
            is_verified, role
     FROM users WHERE id = ? LIMIT 1`,
  )
    .bind(context.get('authUserId'))
    .first<{
      id: string;
      username: string;
      phone_number: string;
      display_name: string;
      language: SupportedLanguage;
      email: string | null;
      email_verifie: number;
      is_verified: number;
      role: 'user' | 'admin';
    }>();

  if (!user) {
    throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');
  }
  return context.json({ data: { user: toPublicUser(user) } });
});

const verificationCodeSchema = z.object({
  code: z.string().regex(/^\d{6}$/),
});
const recoveryIdentifierSchema = z.object({
  identifier: z.string().trim().min(1).max(254).optional(),
  email: emailSchema.optional(),
});
const forgotPasswordSchema = recoveryIdentifierSchema.refine(
  (input) => Boolean(input.identifier || input.email),
);
const verifyResetCodeSchema = recoveryIdentifierSchema.extend({
  code: z.string().regex(/^\d{6}$/),
}).refine((input) => Boolean(input.identifier || input.email));
const resetPasswordSchema = z.object({
  resetToken: z.string().regex(/^[a-f\d]{64}$/i),
  newPassword: z.string().min(8).max(128),
});

authRoutes.post('/verify-email', requireAuthentication, async (context) => {
  const input = await readBody(context as AuthContext, verificationCodeSchema);
  const userId = context.get('authUserId');
  const user = await context.env.DB.prepare(
    'SELECT email, email_verifie FROM users WHERE id = ? LIMIT 1',
  ).bind(userId).first<{ email: string | null; email_verifie: number }>();
  if (!user?.email) {
    throw new ApiError(400, 'EMAIL_NOT_AVAILABLE', 'Ajoute une adresse e-mail avant de la vérifier.');
  }
  if (user.email_verifie === 1) return context.json({ data: { verified: true } });
  if (!await consumeScopedAuthRateLimit(
    context as AuthContext,
    'verification-check',
    user.email,
    10,
  )) {
    throw new ApiError(429, 'CODE_RATE_LIMITED', 'Trop de tentatives. Réessaie plus tard.');
  }

  const verification = await verifyEmailCode(
    context.env.DB,
    context.env.JWT_SECRET,
    userId,
    input.code,
    user.email,
  );
  if (!verification) throw authCodeError();
  const results = await context.env.DB.batch([
    context.env.DB.prepare(
      'UPDATE users SET email_verifie = 1 WHERE id = ? AND email = ? AND email_verifie = 0',
    ).bind(userId, verification.email),
    context.env.DB.prepare(
      'UPDATE email_verifications SET tentatives = 5 WHERE user_id = ? AND tentatives < 5',
    ).bind(userId),
  ]);
  if (results.some((result) => !result.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier l’adresse e-mail.');
  }
  if (results[0].meta.changes !== 1) {
    const alreadyVerified = await context.env.DB.prepare(
      'SELECT email_verifie FROM users WHERE id = ? LIMIT 1',
    ).bind(userId).first<{ email_verifie: number }>();
    if (alreadyVerified?.email_verifie !== 1) throw authCodeError();
  }
  return context.json({ data: { verified: true } });
});

authRoutes.post('/resend-verification', requireAuthentication, async (context) => {
  const userId = context.get('authUserId');
  const user = await context.env.DB.prepare(
    'SELECT email, email_verifie, language FROM users WHERE id = ? LIMIT 1',
  ).bind(userId).first<{
    email: string | null;
    email_verifie: number;
    language: SupportedLanguage;
  }>();
  if (!user?.email) {
    throw new ApiError(400, 'EMAIL_NOT_AVAILABLE', 'Aucune adresse e-mail n’est enregistrée.');
  }
  if (user.email_verifie === 1) {
    throw new ApiError(409, 'EMAIL_ALREADY_VERIFIED', 'Cette adresse e-mail est déjà vérifiée.');
  }
  if (!await consumeScopedAuthRateLimit(
    context as AuthContext,
    'verification-send',
    user.email,
    3,
  )) {
    throw new ApiError(429, 'EMAIL_RATE_LIMITED', 'Attends avant de demander un autre code.');
  }
  const latest = await context.env.DB.prepare(
    `SELECT "créé_le" AS created_at FROM email_verifications
     WHERE user_id = ? ORDER BY "créé_le" DESC, id DESC LIMIT 1`,
  ).bind(userId).first<{ created_at: string }>();
  if (latest && Date.now() - Date.parse(latest.created_at) < AUTH_CODE_RESEND_DELAY_MS) {
    throw new ApiError(429, 'CODE_RESEND_WAIT', 'Attends avant de demander un autre code.');
  }

  await createEmailVerification(
    context.env,
    context.executionCtx,
    userId,
    user.email,
    user.language,
  );
  return context.json({ data: { sent: true } });
});

authRoutes.post('/forgot-password', async (context) => {
  const input = await readBody(context as AuthContext, forgotPasswordSchema);
  assertJwtConfiguration(context.env.JWT_SECRET);
  const startedAt = Date.now();
  const identifier = (input.identifier ?? input.email ?? '').trim().toLowerCase();
  const canSend = await consumeScopedAuthRateLimit(
    context as AuthContext,
    'password-reset-send',
    identifier,
    5,
  );
  if (!canSend) {
    throw new ApiError(429, 'RESET_RATE_LIMITED', 'Trop de demandes. Réessaie dans une heure.');
  }

  const emailInput = emailSchema.safeParse(identifier);
  const usernameInput = loginUsernameSchema.safeParse(identifier);
  const user = emailInput.success
    ? await context.env.DB.prepare(
      `SELECT id, email, language FROM users
       WHERE email = ? COLLATE NOCASE AND email_verifie = 1 LIMIT 1`,
    ).bind(emailInput.data).first<{
      id: string;
      email: string;
      language: SupportedLanguage;
    }>()
    : usernameInput.success
      ? await context.env.DB.prepare(
        `SELECT id, email, language FROM users
         WHERE username = ? COLLATE NOCASE AND email_verifie = 1 AND email IS NOT NULL LIMIT 1`,
      ).bind(usernameInput.data).first<{
        id: string;
        email: string;
        language: SupportedLanguage;
      }>()
      : null;

  if (user) {
    const accountCanSend = await consumeScopedAuthRateLimit(
      context as AuthContext,
      'password-reset-send-account',
      user.id,
      5,
    );
    if (!accountCanSend) {
      const minimumResponseTimeMs = 250;
      const remainingDelay = minimumResponseTimeMs - (Date.now() - startedAt);
      if (remainingDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, remainingDelay));
      }
      return context.json({ data: { accepted: true } }, 202);
    }

    const now = Date.now();
    const latest = await context.env.DB.prepare(
      `SELECT created_at FROM password_resets
       WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
    ).bind(user.id).first<{ created_at: string }>();
    if (!latest || now - Date.parse(latest.created_at) >= AUTH_CODE_RESEND_DELAY_MS) {
      const id = crypto.randomUUID();
      const code = generateAuthCode();
      const codeSalt = generateAuthCodeSalt();
      const codeHash = await hashPasswordResetCode(code, codeSalt);
      const inserted = await context.env.DB.batch([
        context.env.DB.prepare(
          `UPDATE password_resets SET used_at = ?
           WHERE user_id = ? AND used_at IS NULL`,
        ).bind(new Date(now).toISOString(), user.id),
        context.env.DB.prepare(
          `INSERT INTO password_resets
             (id, user_id, code_hash, code_salt, expires_at, expire_le, attempts, used_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?)`,
        ).bind(
          id,
          user.id,
          codeHash,
          codeSalt,
          now + AUTH_CODE_LIFETIME_MS,
          now + AUTH_CODE_LIFETIME_MS,
          new Date(now).toISOString(),
        ),
      ]);
      if (inserted.some((result) => !result.success) || inserted[1].meta.changes !== 1) {
        throw new ApiError(500, 'DATABASE_ERROR', 'La demande est temporairement indisponible.');
      }
      queueEmail(context.executionCtx, context.env, {
        kind: 'password-reset',
        to: user.email,
        code,
        language: user.language,
      });
    }
  }

  const minimumResponseTimeMs = 250;
  const remainingDelay = minimumResponseTimeMs - (Date.now() - startedAt);
  if (remainingDelay > 0) {
    await new Promise((resolve) => setTimeout(resolve, remainingDelay));
  }
  return context.json({ data: { accepted: true } }, 202);
});

type PasswordResetRecord = {
  id: string;
  user_id: string;
  email: string;
  language: SupportedLanguage;
  code_hash: string;
  code_salt: string;
  expires_at: number;
  attempts: number;
  used_at: string | null;
  reset_token_hash: string | null;
};

async function findLatestPasswordReset(
  context: AuthContext,
  identifier: string,
): Promise<PasswordResetRecord | null> {
  const email = emailSchema.safeParse(identifier);
  const username = loginUsernameSchema.safeParse(identifier);
  if (!email.success && !username.success) return null;
  return context.env.DB.prepare(
    `SELECT r.id, r.user_id, u.email, u.language, r.code_hash, r.code_salt,
            r.expires_at, r.attempts, r.used_at, r.reset_token_hash
     FROM password_resets AS r
     JOIN users AS u ON u.id = r.user_id
     WHERE u.email IS NOT NULL AND u.email_verifie = 1
       AND ((? = 1 AND u.email = ? COLLATE NOCASE)
         OR (? = 1 AND u.username = ? COLLATE NOCASE))
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT 1`,
  ).bind(
    email.success ? 1 : 0,
    email.success ? email.data : '',
    username.success ? 1 : 0,
    username.success ? username.data : '',
  ).first<PasswordResetRecord>();
}

async function verifyPasswordResetCode(
  context: AuthContext,
  reset: PasswordResetRecord | null,
  code: string,
): Promise<PasswordResetRecord> {
  if (!reset) {
    await hashPasswordResetCode(code, '00000000000000000000000000000000');
    throw new ApiError(400, 'RESET_CODE_INVALID', 'Le code est invalide.');
  }
  if (reset.used_at || reset.reset_token_hash) {
    throw new ApiError(400, 'RESET_CODE_INVALID', 'Le code est invalide.');
  }
  if (reset.expires_at <= Date.now()) {
    throw new ApiError(410, 'RESET_CODE_EXPIRED', 'Le code a expiré. Demande-en un nouveau.');
  }
  if (reset.attempts >= 5) {
    throw new ApiError(429, 'RESET_CODE_TOO_MANY_ATTEMPTS', 'Trop de tentatives. Demande un nouveau code.');
  }

  const actualHash = await hashPasswordResetCode(code, reset.code_salt);
  if (!constantTimeHexEqual(actualHash, reset.code_hash)) {
    const updated = await context.env.DB.prepare(
      `UPDATE password_resets SET attempts = attempts + 1
       WHERE id = ? AND used_at IS NULL AND reset_token_hash IS NULL
         AND expires_at > ? AND attempts < 5`,
    ).bind(reset.id, Date.now()).run();
    if (!updated.success) {
      throw new ApiError(500, 'DATABASE_ERROR', 'La demande est temporairement indisponible.');
    }
    if (reset.attempts + 1 >= 5) {
      throw new ApiError(429, 'RESET_CODE_TOO_MANY_ATTEMPTS', 'Trop de tentatives. Demande un nouveau code.');
    }
    throw new ApiError(400, 'RESET_CODE_INVALID', 'Le code est invalide.');
  }
  return reset;
}

authRoutes.post('/verify-reset-code', async (context) => {
  const input = await readBody(context as AuthContext, verifyResetCodeSchema);
  assertJwtConfiguration(context.env.JWT_SECRET);
  const identifier = (input.identifier ?? input.email ?? '').trim().toLowerCase();
  if (!await consumeScopedAuthRateLimit(
    context as AuthContext,
    'password-reset-check',
    identifier,
    10,
  )) {
    throw new ApiError(429, 'RESET_RATE_LIMITED', 'Trop de demandes. Réessaie plus tard.');
  }
  const reset = await findLatestPasswordReset(context as AuthContext, identifier);
  if (reset && !await consumeScopedAuthRateLimit(
    context as AuthContext,
    'password-reset-check-account',
    reset.user_id,
    10,
  )) {
    throw new ApiError(429, 'RESET_RATE_LIMITED', 'Trop de demandes. Réessaie plus tard.');
  }
  const verifiedReset = await verifyPasswordResetCode(context as AuthContext, reset, input.code);
  const resetToken = generatePasswordResetToken();
  const resetTokenHash = await hashPasswordResetToken(resetToken);
  const now = Date.now();
  const updated = await context.env.DB.prepare(
    `UPDATE password_resets
     SET reset_token_hash = ?, reset_token_expires_at = ?
     WHERE id = ? AND used_at IS NULL AND reset_token_hash IS NULL
       AND expires_at > ? AND attempts < 5`,
  ).bind(
    resetTokenHash,
    now + AUTH_CODE_LIFETIME_MS,
    verifiedReset.id,
    now,
  ).run();
  if (!updated.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'La demande est temporairement indisponible.');
  }
  if (updated.meta.changes !== 1) {
    throw new ApiError(400, 'RESET_CODE_INVALID', 'Le code est invalide.');
  }
  return context.json({ data: { resetToken } });
});

authRoutes.post('/reset-password', async (context) => {
  const input = await readBody(context as AuthContext, resetPasswordSchema);
  assertJwtConfiguration(context.env.JWT_SECRET);
  const resetTokenHash = await hashPasswordResetToken(input.resetToken);
  const reset = await context.env.DB.prepare(
    `SELECT r.id, r.user_id, u.email, u.language, r.reset_token_expires_at, r.used_at
     FROM password_resets AS r
     JOIN users AS u ON u.id = r.user_id
     WHERE r.reset_token_hash = ? LIMIT 1`,
  ).bind(resetTokenHash).first<{
    id: string;
    user_id: string;
    email: string;
    language: SupportedLanguage;
    reset_token_expires_at: number | null;
    used_at: string | null;
  }>();
  if (!await consumeScopedAuthRateLimit(
    context as AuthContext,
    'password-reset-finish',
    reset?.user_id ?? resetTokenHash,
    5,
  )) {
    throw new ApiError(429, 'RESET_RATE_LIMITED', 'Trop de demandes. Réessaie plus tard.');
  }
  if (!reset || reset.used_at) {
    throw new ApiError(400, 'RESET_TOKEN_INVALID', 'Le lien de réinitialisation est invalide.');
  }
  if (!reset.reset_token_expires_at || reset.reset_token_expires_at <= Date.now()) {
    throw new ApiError(410, 'RESET_TOKEN_EXPIRED', 'Le lien a expiré. Recommence la récupération.');
  }

  const passwordHash = await hashPassword(input.newPassword);
  const now = Date.now();
  const results = await context.env.DB.batch([
    context.env.DB.prepare(
      `UPDATE users
       SET password_hash = ?, token_version = token_version + 1,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND EXISTS (
         SELECT 1 FROM password_resets
         WHERE id = ? AND user_id = ? AND reset_token_hash = ?
           AND reset_token_expires_at > ? AND used_at IS NULL
       )`,
    ).bind(passwordHash, reset.user_id, reset.id, reset.user_id, resetTokenHash, now),
    context.env.DB.prepare(
      `UPDATE password_resets SET used_at = ?, reset_token_hash = NULL
       WHERE user_id = ? AND used_at IS NULL`,
    ).bind(new Date(now).toISOString(), reset.user_id),
    context.env.DB.prepare(
      'UPDATE email_verifications SET tentatives = 5 WHERE user_id = ? AND tentatives < 5',
    ).bind(reset.user_id),
    context.env.DB.prepare(
      'DELETE FROM websocket_tickets WHERE user_id = ?',
    ).bind(reset.user_id),
  ]);
  if (results.some((result) => !result.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de réinitialiser le mot de passe.');
  }
  if (results[0].meta.changes !== 1) {
    throw new ApiError(400, 'RESET_TOKEN_INVALID', 'Le lien de réinitialisation est invalide.');
  }
  context.executionCtx.waitUntil(
    revokeUserWebSockets(context.env, reset.user_id).catch((error: unknown) => {
      console.error('[auth] WebSocket revocation failed after password reset.', error);
    }),
  );
  queueEmail(context.executionCtx, context.env, {
    kind: 'password-changed',
    to: reset.email,
    changedAt: new Date(),
    language: reset.language,
  });
  if (isFirstPartyWebSessionRequest(context.req.raw, context.env)) {
    for (const value of clearedSessionCookies()) addCookie(context as AuthContext, value);
  }
  return context.json({ data: { reset: true } });
});

authRoutes.post('/change-password', requireAuthentication, async (context) => {
  const input = await readBody(context as AuthContext, changePasswordSchema);
  if (input.currentPassword === input.newPassword) {
    throw new ApiError(400, 'PASSWORD_UNCHANGED', 'Choisis un mot de passe différent de l’ancien.');
  }
  const user = await context.env.DB.prepare(
    'SELECT password_hash FROM users WHERE id = ? LIMIT 1',
  ).bind(context.get('authUserId')).first<{ password_hash: string }>();
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');
  if (!await verifyPassword(input.currentPassword, user.password_hash)) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Le mot de passe actuel est incorrect.');
  }
  const passwordHash = await hashPassword(input.newPassword);
  const result = await context.env.DB.prepare(
    `UPDATE users SET password_hash = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ?`,
  ).bind(passwordHash, context.get('authUserId')).run();
  if (!result.success || result.meta.changes !== 1) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de modifier le mot de passe.');
  }
  return context.json({ data: { changed: true } });
});

export default authRoutes;
