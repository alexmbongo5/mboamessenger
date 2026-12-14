import type { WorkerBindings } from '../env';

const retentionMs = 7 * 24 * 60 * 60 * 1000;
const maximumAttempts = 6;

type RegistryRequest = {
  messageId: string;
  installationId: string;
};

function isRegistryRequest(value: unknown): value is RegistryRequest {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.messageId === 'string'
    && typeof record.installationId === 'string'
    && record.messageId.length > 0
    && record.installationId.length > 0;
}

export class PushDeliveryRegistry {
  constructor(
    private readonly state: DurableObjectState,
    _env: WorkerBindings,
  ) {
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS message_device_pushes (
        message_id TEXT NOT NULL,
        installation_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
        attempt_count INTEGER NOT NULL,
        retryable INTEGER NOT NULL DEFAULT 0 CHECK (retryable IN (0, 1)),
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (message_id, installation_id)
      )
    `);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'DELETE' && url.pathname === '/purge') {
      this.state.storage.sql.exec('DELETE FROM message_device_pushes');
      await this.state.storage.deleteAlarm();
      return new Response(null, { status: 204 });
    }
    if (request.method !== 'POST') return new Response('Method not allowed.', { status: 405 });
    const body: unknown = await request.json().catch(() => null);
    if (!isRegistryRequest(body)) return new Response('Invalid push registry request.', { status: 400 });

    if (url.pathname === '/claim') {
      const now = Date.now();
      const claim = this.state.storage.sql.exec<{ attempt_count: number }>(
        `INSERT INTO message_device_pushes (
           message_id, installation_id, status, attempt_count, retryable, expires_at
         ) VALUES (?, ?, 'sending', 1, 0, ?)
         ON CONFLICT (message_id, installation_id) DO UPDATE SET
           status = 'sending',
           attempt_count = attempt_count + 1,
           retryable = 0,
           expires_at = excluded.expires_at
         WHERE status = 'failed' AND retryable = 1 AND attempt_count < ?
         RETURNING attempt_count`,
        body.messageId,
        body.installationId,
        now + retentionMs,
        maximumAttempts,
      ).toArray()[0];
      if (claim) {
        await this.scheduleCleanup();
        return Response.json({ claimed: true, attempt: claim.attempt_count });
      }

      const existing = this.state.storage.sql.exec<{ status: string }>(
        `SELECT status FROM message_device_pushes
         WHERE message_id = ? AND installation_id = ?`,
        body.messageId,
        body.installationId,
      ).toArray()[0];
      return Response.json({ claimed: false, status: existing?.status ?? 'unknown' });
    }

    if (url.pathname === '/sent' || url.pathname === '/failed') {
      const retryable = url.pathname === '/failed' && new URL(request.url).searchParams.get('retryable') === 'true';
      this.state.storage.sql.exec(
        `UPDATE message_device_pushes
         SET status = ?, retryable = ?, expires_at = ?
         WHERE message_id = ? AND installation_id = ? AND status = 'sending'`,
        url.pathname === '/sent' ? 'sent' : 'failed',
        Number(retryable),
        Date.now() + retentionMs,
        body.messageId,
        body.installationId,
      );
      await this.scheduleCleanup();
      return Response.json({ updated: true });
    }
    return new Response('Not found.', { status: 404 });
  }

  async alarm(): Promise<void> {
    this.state.storage.sql.exec(
      'DELETE FROM message_device_pushes WHERE expires_at <= ?',
      Date.now(),
    );
    const nextExpiry = this.state.storage.sql.exec<{ expires_at: number }>(
      'SELECT MIN(expires_at) AS expires_at FROM message_device_pushes',
    ).toArray()[0]?.expires_at;
    if (nextExpiry !== undefined && nextExpiry !== null) {
      await this.state.storage.setAlarm(Math.max(Date.now() + 1000, nextExpiry));
    }
  }

  private async scheduleCleanup(): Promise<void> {
    const expiresAt = this.state.storage.sql.exec<{ expires_at: number }>(
      'SELECT MIN(expires_at) AS expires_at FROM message_device_pushes',
    ).toArray()[0]?.expires_at;
    if (expiresAt !== undefined && expiresAt !== null) {
      await this.state.storage.setAlarm(Math.max(Date.now() + 1000, expiresAt));
    }
  }
}
