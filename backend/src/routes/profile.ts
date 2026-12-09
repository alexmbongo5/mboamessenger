import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables, WorkerBindings } from '../env';
import { ApiError } from '../errors';
import { verifyPassword } from '../lib/password';
import { languageSchema, type SupportedLanguage } from '../lib/languages';
import { logActionDiagnostic } from '../lib/action-diagnostics';
import { emailSchema, requireAuthentication } from './auth';
import {
  AUTH_CODE_RATE_LIMIT_WINDOW_MS,
  AUTH_CODE_RESEND_DELAY_MS,
  maskEmail,
} from '../lib/auth-codes';
import { createEmailVerification, verifyEmailCode } from '../lib/email-verification';
import { queueEmail } from '../lib/email';
import { consumeRateLimit } from '../lib/rate-limit';
import { isReservedOfficialName } from '../lib/official-account';
import {
  invalidateConversationRecipientCache,
  invalidateUserContactCache,
} from '../lib/realtime-cache';

const profileInputSchema = z.object({
  displayName: z.string().trim().min(1).max(60).optional(),
  about: z.string().trim().max(140).optional(),
  language: languageSchema.optional(),
}).refine(
  (input) => input.displayName !== undefined || input.about !== undefined || input.language !== undefined,
  'Au moins un champ doit être renseigné.',
).refine(
  (input) => input.displayName === undefined || !isReservedOfficialName(input.displayName),
  { message: 'Ce nom est réservé au compte officiel mboa Messenger.', path: ['displayName'] },
);

const avatarUploadInputSchema = z.object({
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
});

const passwordInputSchema = z.object({
  password: z.string().min(8).max(128),
});
const emailUpdateInputSchema = z.object({
  email: emailSchema,
  currentPassword: z.string().min(1).max(128).optional(),
});
const emailVerificationInputSchema = z.object({
  code: z.string().regex(/^\d{6}$/),
});

type ProfileRecord = {
  id: string;
  username: string;
  display_name: string;
  phone_number: string;
  about: string | null;
  avatar_url: string | null;
  language: SupportedLanguage;
  email: string | null;
  email_verifie: number;
  is_verified: number;
  role: 'user' | 'admin';
};

const profileRoutes = new Hono<{
  Bindings: WorkerBindings;
  Variables: AuthVariables;
}>();
const avatarRoutes = new Hono<{
  Bindings: WorkerBindings;
  Variables: { requestId: string };
}>();

async function readJson<Schema extends z.ZodType>(
  request: { json: () => Promise<unknown> },
  schema: Schema,
  message: string,
): Promise<z.output<Schema>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, 'INVALID_JSON', 'Le JSON envoyé est invalide.');
    throw error;
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiError(400, 'INVALID_REQUEST', message);
  return parsed.data;
}

function toProfile(user: ProfileRecord) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    phoneNumber: user.phone_number.startsWith('internal:') ? null : user.phone_number,
    about: user.about,
    avatarUrl: user.avatar_url,
    language: user.language,
    emailMasked: maskEmail(user.email),
    emailVerified: user.email_verifie === 1,
    isVerified: user.is_verified === 1,
    role: user.role,
  };
}

async function hashUploadToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function readAvatarBody(request: Request): Promise<Uint8Array> {
  const reader = request.body?.getReader();
  if (!reader) throw new ApiError(400, 'EMPTY_AVATAR', 'La photo envoyée est vide.');
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > 5 * 1024 * 1024) {
        await reader.cancel();
        throw new ApiError(413, 'AVATAR_TOO_LARGE', 'La photo doit peser 5 Mo ou moins.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (byteLength === 0) throw new ApiError(400, 'EMPTY_AVATAR', 'La photo envoyée est vide.');
  const body = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

profileRoutes.use('*', requireAuthentication);

profileRoutes.get('/', async (context) => {
  const user = await context.env.DB.prepare(
    `SELECT id, username, display_name, phone_number, about, avatar_url, language,
            email, email_verifie, is_verified, role
     FROM users WHERE id = ? LIMIT 1`,
  ).bind(context.get('authUserId')).first<ProfileRecord>();
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');
  return context.json({ data: { user: toProfile(user) } });
});

profileRoutes.post('/email', async (context) => {
  const input = await readJson(
    context.req,
    emailUpdateInputSchema,
    'Saisis une adresse e-mail valide.',
  );
  const userId = context.get('authUserId');
  const user = await context.env.DB.prepare(
    'SELECT email, email_verifie, password_hash, language FROM users WHERE id = ? LIMIT 1',
  ).bind(userId).first<{
    email: string | null;
    email_verifie: number;
    password_hash: string;
    language: SupportedLanguage;
  }>();
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');
  if (user.email && !input.currentPassword) {
    throw new ApiError(400, 'CURRENT_PASSWORD_REQUIRED', 'Saisis ton mot de passe actuel.');
  }
  if (user.email && !await verifyPassword(input.currentPassword ?? '', user.password_hash)) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Le mot de passe actuel est incorrect.');
  }
  if (user.email === input.email) {
    throw new ApiError(400, 'EMAIL_UNCHANGED', 'Saisis une autre adresse e-mail.');
  }

  const allowed = await consumeRateLimit(
    context.env.DB,
    context.req.header('CF-Connecting-IP') ?? 'unknown',
    'verification-send',
    input.email,
    3,
    AUTH_CODE_RATE_LIMIT_WINDOW_MS,
  );
  if (!allowed) {
    throw new ApiError(429, 'EMAIL_RATE_LIMITED', 'Attends avant de demander un autre code.');
  }
  const existingEmail = await context.env.DB.prepare(
    'SELECT 1 FROM users WHERE email = ? COLLATE NOCASE AND id != ? LIMIT 1',
  ).bind(input.email, userId).first();
  if (existingEmail) {
    throw new ApiError(409, 'EMAIL_UNAVAILABLE', 'Impossible d’utiliser cette adresse e-mail.');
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
    input.email,
    user.language,
  );
  return context.json({ data: { sent: true, emailMasked: maskEmail(input.email) } });
});

profileRoutes.post('/email/verify', async (context) => {
  const input = await readJson(
    context.req,
    emailVerificationInputSchema,
    'Saisis le code à 6 chiffres reçu par e-mail.',
  );
  const userId = context.get('authUserId');
  const user = await context.env.DB.prepare(
    'SELECT email, email_verifie, language FROM users WHERE id = ? LIMIT 1',
  ).bind(userId).first<{
    email: string | null;
    email_verifie: number;
    language: SupportedLanguage;
  }>();
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');

  const allowed = await consumeRateLimit(
    context.env.DB,
    context.req.header('CF-Connecting-IP') ?? 'unknown',
    'verification-check',
    userId,
    10,
    AUTH_CODE_RATE_LIMIT_WINDOW_MS,
  );
  if (!allowed) {
    throw new ApiError(429, 'CODE_RATE_LIMITED', 'Trop de tentatives. Réessaie plus tard.');
  }
  const verification = await verifyEmailCode(
    context.env.DB,
    context.env.JWT_SECRET,
    userId,
    input.code,
  );
  if (!verification) {
    throw new ApiError(400, 'INVALID_OR_EXPIRED_CODE', 'Ce code est invalide ou a expiré.');
  }

  const updated = await context.env.DB.batch([
    context.env.DB.prepare(
      `UPDATE users
       SET email = ?, email_verifie = 1,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND NOT EXISTS (
         SELECT 1 FROM users AS existing
         WHERE existing.email = ? COLLATE NOCASE AND existing.id != users.id
       ) AND EXISTS (
         SELECT 1 FROM email_verifications
         WHERE id = ? AND user_id = ? AND tentatives < 5 AND expire_le > ?
       )`,
    ).bind(
      verification.email,
      userId,
      verification.email,
      verification.id,
      userId,
      Date.now(),
    ),
    context.env.DB.prepare(
      'UPDATE email_verifications SET tentatives = 5 WHERE user_id = ? AND tentatives < 5',
    ).bind(userId),
  ]);
  if (updated.some((result) => !result.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier l’adresse e-mail.');
  }
  if (updated[0].meta.changes !== 1) {
    throw new ApiError(409, 'EMAIL_UNAVAILABLE', 'Impossible d’utiliser cette adresse e-mail.');
  }
  if (user.email && user.email_verifie === 1) {
    queueEmail(context.executionCtx, context.env, {
      kind: 'email-changed',
      to: user.email,
      language: user.language,
    });
  }
  return context.json({
    data: {
      emailMasked: maskEmail(verification.email),
      emailVerified: true,
    },
  });
});

profileRoutes.patch('/', async (context) => {
  const requestId = context.get('requestId');
  logActionDiagnostic(context.env, requestId, 'profile-update', 'validation-start');
  const input = await readJson(
    context.req,
    profileInputSchema,
    'Le nom affiché ou le statut « à propos » n’est pas valide.',
  );
  logActionDiagnostic(context.env, requestId, 'profile-update', 'validation-finished', {
    fieldCount: Number(input.displayName !== undefined)
      + Number(input.about !== undefined)
      + Number(input.language !== undefined),
  });
  const userId = context.get('authUserId');
  if (input.language !== undefined) {
    const now = Date.now();
    const limit = await context.env.DB.prepare(
      `INSERT INTO language_update_rate_limits (user_id, window_started_at, request_count)
       VALUES (?, ?, 1)
       ON CONFLICT(user_id) DO UPDATE SET
         request_count = CASE
           WHEN language_update_rate_limits.window_started_at + 3600000 <= ? THEN 1
           ELSE language_update_rate_limits.request_count + 1
         END,
         window_started_at = CASE
           WHEN language_update_rate_limits.window_started_at + 3600000 <= ? THEN ?
           ELSE language_update_rate_limits.window_started_at
         END`,
    ).bind(userId, now, now, now, now).run();
    if (!limit.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de modifier la langue.');
    const rate = await context.env.DB.prepare(
      'SELECT request_count FROM language_update_rate_limits WHERE user_id = ? LIMIT 1',
    ).bind(userId).first<{ request_count: number }>();
    if (!rate) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier la limite de langue.');
    if (rate.request_count > 10) {
      throw new ApiError(429, 'LANGUAGE_RATE_LIMITED', 'Trop de changements de langue. Réessaie plus tard.');
    }
  }

  const user = await context.env.DB.prepare(
    `SELECT id, username, display_name, phone_number, about, avatar_url, language,
            email, email_verifie, is_verified, role
     FROM users WHERE id = ? LIMIT 1`,
  ).bind(userId).first<ProfileRecord>();
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');
  if (user.username === 'mboa.messenger'
    && input.displayName !== undefined
    && input.displayName !== 'Mboa Messenger') {
    throw new ApiError(403, 'OFFICIAL_ACCOUNT_PROTECTED', 'Le nom du compte officiel ne peut pas être modifié.');
  }

  const updates: string[] = [];
  const values: (string | null)[] = [];
  if (input.displayName !== undefined) {
    updates.push('display_name = ?');
    values.push(input.displayName);
  }
  if (input.about !== undefined) {
    updates.push('about = ?');
    values.push(input.about || null);
  }
  if (input.language !== undefined) {
    updates.push('language = ?');
    values.push(input.language);
  }
  updates.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");
  logActionDiagnostic(context.env, requestId, 'profile-update', 'd1-write-start');
  const result = await context.env.DB.prepare(
    `UPDATE users SET ${updates.join(', ')} WHERE id = ?`,
  ).bind(...values, userId).run();
  if (!result.success || result.meta.changes < 1) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer le profil.');
  }
  logActionDiagnostic(context.env, requestId, 'profile-update', 'd1-write-committed', {
    changes: result.meta.changes,
  });
  logActionDiagnostic(context.env, requestId, 'profile-update', 'response-ready', { status: 200 });
  return context.json({
    data: {
      user: toProfile({
        ...user,
        display_name: input.displayName ?? user.display_name,
        about: input.about === undefined ? user.about : input.about || null,
        language: input.language ?? user.language,
      }),
    },
  });
});

profileRoutes.post('/avatar-upload', async (context) => {
  const requestId = context.get('requestId');
  logActionDiagnostic(context.env, requestId, 'profile-avatar', 'validation-start');
  const input = await readJson(
    context.req,
    avatarUploadInputSchema,
    'Choisis une image JPEG, PNG ou WebP.',
  );
  logActionDiagnostic(context.env, requestId, 'profile-avatar', 'validation-finished');
  const userId = context.get('authUserId');
  const user = await context.env.DB.prepare(
    'SELECT username FROM users WHERE id = ? LIMIT 1',
  ).bind(userId).first<{ username: string }>();
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');
  if (user.username === 'mboa.messenger') {
    throw new ApiError(403, 'OFFICIAL_ACCOUNT_PROTECTED', 'La photo du compte officiel est celle de l’icône mboa Messenger.');
  }
  const token = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const tokenHash = await hashUploadToken(token);
  const avatarKey = `profile-avatars/${userId}/${crypto.randomUUID()}`;
  const expiresAt = Date.now() + 5 * 60 * 1000;
  const inserted = await context.env.DB.prepare(
    `INSERT INTO profile_avatar_uploads (token_hash, user_id, avatar_key, content_type, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(tokenHash, userId, avatarKey, input.contentType, expiresAt).run();
  if (!inserted.success || inserted.meta.changes !== 1) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de préparer l’envoi de la photo.');
  }
  logActionDiagnostic(context.env, requestId, 'profile-avatar', 'upload-ticket-created');

  const origin = new URL(context.req.url).origin;
  return context.json({
    data: {
      uploadUrl: `${origin}/api/me/avatar-upload/${token}`,
      method: 'PUT',
      contentType: input.contentType,
      expiresAt: new Date(expiresAt).toISOString(),
    },
  }, 201);
});

avatarRoutes.put('/:token', async (context) => {
  const requestId = context.get('requestId');
  logActionDiagnostic(context.env, requestId, 'profile-avatar', 'upload-validation-start');
  const token = context.req.param('token');
  if (!/^[0-9a-f-]{72}$/i.test(token)) {
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien d’envoi est invalide ou expiré.');
  }
  const tokenHash = await hashUploadToken(token);
  const upload = await context.env.DB.prepare(
    `SELECT user_id, avatar_key, content_type, expires_at
     FROM profile_avatar_uploads WHERE token_hash = ? LIMIT 1`,
  ).bind(tokenHash).first<{
    user_id: string;
    avatar_key: string;
    content_type: string;
    expires_at: number;
  }>();
  if (!upload || upload.expires_at <= Date.now()) {
    if (upload) await context.env.DB.prepare(
      'DELETE FROM profile_avatar_uploads WHERE token_hash = ?',
    ).bind(tokenHash).run();
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien d’envoi est invalide ou expiré.');
  }
  const user = await context.env.DB.prepare(
    'SELECT username FROM users WHERE id = ? LIMIT 1',
  ).bind(upload.user_id).first<{ username: string }>();
  if (user?.username === 'mboa.messenger') {
    throw new ApiError(403, 'OFFICIAL_ACCOUNT_PROTECTED', 'La photo du compte officiel est celle de l’icône mboa Messenger.');
  }

  const contentLength = Number(context.req.header('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > 5 * 1024 * 1024) {
    throw new ApiError(413, 'AVATAR_TOO_LARGE', 'La photo doit peser 5 Mo ou moins.');
  }
  if (context.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== upload.content_type) {
    throw new ApiError(415, 'INVALID_AVATAR_TYPE', 'Le type de la photo ne correspond pas au lien.');
  }

  const body = await readAvatarBody(context.req.raw);
  logActionDiagnostic(context.env, requestId, 'profile-avatar', 'upload-validation-finished', {
    bytes: body.byteLength,
  });
  const consumed = await context.env.DB.prepare(
    `DELETE FROM profile_avatar_uploads
     WHERE token_hash = ? AND expires_at > ?`,
  ).bind(tokenHash, Date.now()).run();
  if (!consumed.success || consumed.meta.changes !== 1) {
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien d’envoi est invalide, expiré ou déjà utilisé.');
  }
  logActionDiagnostic(context.env, requestId, 'profile-avatar', 'r2-write-start', {
    bytes: body.byteLength,
  });
  await context.env.STATUS_MEDIA.put(upload.avatar_key, body, {
    httpMetadata: { contentType: upload.content_type, cacheControl: 'public, max-age=31536000, immutable' },
  });
  logActionDiagnostic(context.env, requestId, 'profile-avatar', 'r2-write-committed', {
    bytes: body.byteLength,
  });
  const avatarUrl = `${new URL(context.req.url).origin}/api/profile-avatars/${encodeURIComponent(upload.user_id)}/${upload.avatar_key.split('/').at(-1)}`;
  logActionDiagnostic(context.env, requestId, 'profile-avatar', 'old-avatar-read-start');
  const old = await context.env.DB.prepare(
    'SELECT avatar_url FROM users WHERE id = ? LIMIT 1',
  ).bind(upload.user_id).first<{ avatar_url: string | null }>();
  logActionDiagnostic(context.env, requestId, 'profile-avatar', 'old-avatar-read-finished');
  const updated = await context.env.DB.prepare(
    `UPDATE users SET avatar_url = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ? AND username != 'mboa.messenger'`,
  ).bind(avatarUrl, upload.user_id).run();
  if (!updated.success || updated.meta.changes < 1) {
    logActionDiagnostic(context.env, requestId, 'profile-avatar', 'd1-write-failed', {
      success: updated.success,
      changes: updated.meta.changes,
    });
    await context.env.STATUS_MEDIA.delete(upload.avatar_key);
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer la photo du profil.');
  }
  logActionDiagnostic(context.env, requestId, 'profile-avatar', 'd1-write-committed', {
    changes: updated.meta.changes,
  });
  const previousKey = old?.avatar_url?.match(/\/api\/profile-avatars\/[^/]+\/([0-9a-f-]{36})$/)?.[1];
  if (previousKey) {
    try {
      logActionDiagnostic(context.env, requestId, 'profile-avatar', 'old-avatar-cleanup-start');
      await context.env.STATUS_MEDIA.delete(`profile-avatars/${upload.user_id}/${previousKey}`);
      logActionDiagnostic(context.env, requestId, 'profile-avatar', 'old-avatar-cleanup-finished');
    } catch (error) {
      logActionDiagnostic(context.env, requestId, 'profile-avatar', 'old-avatar-cleanup-failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      console.error('Impossible de nettoyer l’ancienne photo du profil.', error);
    }
  }
  logActionDiagnostic(context.env, requestId, 'profile-avatar', 'response-ready', { status: 200 });
  return context.json({ data: { avatarUrl } });
});

avatarRoutes.get('/:userId/:avatarId', async (context) => {
  const userId = context.req.param('userId');
  const avatarId = context.req.param('avatarId');
  if (!/^[0-9a-f-]{36}$/i.test(avatarId)) return context.notFound();
  const user = await context.env.DB.prepare(
    'SELECT avatar_url FROM users WHERE id = ? LIMIT 1',
  ).bind(userId).first<{ avatar_url: string | null }>();
  const expectedUrl = `${new URL(context.req.url).origin}/api/profile-avatars/${encodeURIComponent(userId)}/${avatarId}`;
  if (!user?.avatar_url || user.avatar_url !== expectedUrl) return context.notFound();
  const object = await context.env.STATUS_MEDIA.get(`profile-avatars/${userId}/${avatarId}`);
  if (!object) return context.notFound();
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/octet-stream');
  }
  headers.set('ETag', object.httpEtag);
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(object.body, { headers });
});

profileRoutes.delete('/', async (context) => {
  const { password } = await readJson(context.req, passwordInputSchema, 'Saisis ton mot de passe pour supprimer le compte.');
  const userId = context.get('authUserId');
  const user = await context.env.DB.prepare(
    'SELECT password_hash, avatar_url, username FROM users WHERE id = ? LIMIT 1',
  ).bind(userId).first<{ password_hash: string; avatar_url: string | null; username: string }>();
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');
  if (user.username === 'mboa.messenger') {
    throw new ApiError(403, 'OFFICIAL_ACCOUNT_PROTECTED', 'Le compte officiel ne peut pas être supprimé.');
  }
  if (!await verifyPassword(password, user.password_hash)) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Le mot de passe est incorrect.');
  }

  const statusKeys = await context.env.DB.prepare(
    'SELECT media_key FROM status_updates WHERE user_id = ? AND media_key IS NOT NULL',
  ).bind(userId).all<{ media_key: string }>();
  if (!statusKeys.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de préparer la suppression du compte.');
  const keys = statusKeys.results.map((row) => row.media_key);
  const avatarId = user.avatar_url?.match(/\/api\/profile-avatars\/[^/]+\/([0-9a-f-]{36})$/)?.[1];
  if (avatarId) keys.push(`profile-avatars/${userId}/${avatarId}`);

  const memberships = await context.env.DB.prepare(
    'SELECT conversation_id FROM participants WHERE user_id = ?',
  ).bind(userId).all<{ conversation_id: string }>();
  const directContacts = await context.env.DB.prepare(
    `SELECT DISTINCT peer.user_id
     FROM participants AS mine
     JOIN conversations AS conversation
       ON conversation.id = mine.conversation_id AND conversation.type = 'direct'
     JOIN participants AS peer
       ON peer.conversation_id = conversation.id AND peer.user_id != mine.user_id
     WHERE mine.user_id = ?`,
  ).bind(userId).all<{ user_id: string }>();
  if (!memberships.success || !directContacts.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de préparer la suppression du compte.');
  }

  const results = await context.env.DB.batch([
    context.env.DB.prepare(
      `DELETE FROM conversations
       WHERE created_by = ?
         AND NOT EXISTS (
           SELECT 1 FROM participants AS peer
           WHERE peer.conversation_id = conversations.id AND peer.user_id != ?
         )`,
    ).bind(userId, userId),
    context.env.DB.prepare(
      `UPDATE conversations
       SET created_by = (
         SELECT peer.user_id FROM participants AS peer
         WHERE peer.conversation_id = conversations.id AND peer.user_id != ?
         ORDER BY CASE peer.role WHEN 'admin' THEN 0 ELSE 1 END, peer.joined_at
         LIMIT 1
       )
       WHERE created_by = ?
         AND EXISTS (
           SELECT 1 FROM participants AS peer
           WHERE peer.conversation_id = conversations.id AND peer.user_id != ?
         )`,
    ).bind(userId, userId, userId),
    context.env.DB.prepare('DELETE FROM messages WHERE sender_id = ?').bind(userId),
    context.env.DB.prepare('DELETE FROM participants WHERE user_id = ?').bind(userId),
    context.env.DB.prepare('DELETE FROM users WHERE id = ?').bind(userId),
  ]);
  if (results.some((result) => !result.success) || results[4].meta.changes !== 1) {
    throw new ApiError(500, 'DATABASE_ERROR', 'La suppression du compte a échoué.');
  }
  try {
    const invalidations: Array<() => Promise<void>> = [
      ...memberships.results.map(({ conversation_id }) =>
        () => invalidateConversationRecipientCache(context.env, conversation_id)),
      ...directContacts.results.map(({ user_id }) =>
        () => invalidateUserContactCache(context.env, user_id)),
    ];
    for (let index = 0; index < invalidations.length; index += 25) {
      await Promise.all(invalidations.slice(index, index + 25).map((invalidate) => invalidate()));
    }
  } catch (error) {
    console.error('The account was deleted but realtime membership caches could not be invalidated.', error);
    throw new ApiError(
      500,
      'REALTIME_CACHE_INVALIDATION_FAILED',
      'Le compte est supprimé, mais la synchronisation des discussions est en attente.',
    );
  }
  for (const key of keys) {
    try {
      await context.env.STATUS_MEDIA.delete(key);
    } catch (error) {
      console.error('Impossible de nettoyer un média du compte supprimé.', error);
    }
  }
  return context.json({ data: { deleted: true } });
});

export default profileRoutes;
export { avatarRoutes };
