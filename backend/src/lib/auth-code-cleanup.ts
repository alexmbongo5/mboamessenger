import type { Bindings } from '../env';

export async function purgeExpiredAuthCodes(env: Pick<Bindings, 'DB'>): Promise<void> {
  const now = Date.now();
  const results = await env.DB.batch([
    env.DB.prepare('DELETE FROM email_verifications WHERE expire_le <= ?').bind(now),
    env.DB.prepare(
      'DELETE FROM password_resets WHERE expires_at <= ? OR reset_token_expires_at <= ?',
    ).bind(now, now),
  ]);
  if (results.some((result) => !result.success)) {
    throw new Error('D1 could not remove expired authentication codes.');
  }
}
