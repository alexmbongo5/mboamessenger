async function hashKey(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function consumeRateLimit(
  db: D1Database,
  ipAddress: string,
  scope: string,
  identity: string,
  limit: number,
  windowMs: number,
): Promise<boolean> {
  const keys = await Promise.all([
    hashKey(`${scope}:ip:${ipAddress}`),
    hashKey(`${scope}:identity:${identity}`),
  ]);
  const now = Date.now();
  const updates = keys.map((key) =>
    db.prepare(
      `INSERT INTO auth_login_attempts (bucket_key, window_started_at, attempts)
       VALUES (?, ?, 1)
       ON CONFLICT(bucket_key) DO UPDATE SET
         attempts = CASE
           WHEN auth_login_attempts.window_started_at + ? <= ? THEN 1
           ELSE auth_login_attempts.attempts + 1
         END,
         window_started_at = CASE
           WHEN auth_login_attempts.window_started_at + ? <= ? THEN ?
           ELSE auth_login_attempts.window_started_at
         END`,
    ).bind(key, now, windowMs, now, windowMs, now, now),
  );
  const cleanup = db.prepare(
    'DELETE FROM auth_login_attempts WHERE window_started_at + ? <= ?',
  ).bind(60 * 60 * 1000, now);
  const results = await db.batch([cleanup, ...updates]);
  if (results.some((result) => !result.success)) {
    throw new Error('D1 could not update authentication rate limits.');
  }
  const buckets = await db.prepare(
    'SELECT attempts FROM auth_login_attempts WHERE bucket_key IN (?, ?)',
  )
    .bind(...keys)
    .all<{ attempts: number }>();
  if (!buckets.success || buckets.results.length !== keys.length) {
    throw new Error('D1 could not read authentication rate limits.');
  }
  return buckets.results.every((bucket) => bucket.attempts <= limit);
}
