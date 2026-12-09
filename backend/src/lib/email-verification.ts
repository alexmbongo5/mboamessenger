import type { Bindings } from '../env';
import { ApiError } from '../errors';
import type { SupportedLanguage } from './languages';
import {
  AUTH_CODE_LIFETIME_MS,
  constantTimeHexEqual,
  generateAuthCode,
  hashAuthCode,
} from './auth-codes';
import { queueEmail } from './email';

type VerificationEnvironment = Pick<
  Bindings,
  'DB' | 'JWT_SECRET' | 'APP_ENV' | 'EMAIL_FROM' | 'RESEND_API_KEY'
>;

export async function createEmailVerification(
  env: VerificationEnvironment,
  executionContext: Pick<ExecutionContext, 'waitUntil'>,
  userId: string,
  email: string,
  language: SupportedLanguage,
): Promise<void> {
  const id = crypto.randomUUID();
  const code = generateAuthCode();
  const codeHash = await hashAuthCode(env.JWT_SECRET, 'verification', id, code);
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE email_verifications SET tentatives = 5
       WHERE user_id = ? AND tentatives < 5`,
    ).bind(userId),
    env.DB.prepare(
      `INSERT INTO email_verifications
         (id, user_id, email_cible, code_hash, expire_le, tentatives)
       VALUES (?, ?, ?, ?, ?, 0)`,
    ).bind(id, userId, email, codeHash, Date.now() + AUTH_CODE_LIFETIME_MS),
  ]);
  if (results.some((result) => !result.success) || results[1].meta.changes !== 1) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de préparer la vérification de l’e-mail.');
  }
  queueEmail(executionContext, env, {
    kind: 'verification',
    to: email,
    code,
    language,
  });
}

export async function verifyEmailCode(
  db: D1Database,
  secret: string,
  userId: string,
  code: string,
  email?: string,
): Promise<{ id: string; email: string } | null> {
  const filter = email === undefined ? '' : ' AND email_cible = ?';
  const statement = db.prepare(
    `SELECT id, email_cible, code_hash, expire_le, tentatives
     FROM email_verifications
     WHERE user_id = ? AND expire_le > ? AND tentatives < 5${filter}
     ORDER BY "créé_le" DESC, id DESC
     LIMIT 1`,
  );
  const query = email === undefined
    ? statement.bind(userId, Date.now())
    : statement.bind(userId, Date.now(), email);
  const verification = await query.first<{
    id: string;
    email_cible: string;
    code_hash: string;
    expire_le: number;
    tentatives: number;
  }>();
  if (!verification || verification.expire_le <= Date.now() || verification.tentatives >= 5) {
    return null;
  }

  const actualHash = await hashAuthCode(secret, 'verification', verification.id, code);
  if (!constantTimeHexEqual(actualHash, verification.code_hash)) {
    const updated = await db.prepare(
      `UPDATE email_verifications SET tentatives = tentatives + 1
       WHERE id = ? AND expire_le > ? AND tentatives < 5`,
    ).bind(verification.id, Date.now()).run();
    if (!updated.success) throw new Error('D1 could not update email verification attempts.');
    return null;
  }
  return { id: verification.id, email: verification.email_cible };
}
