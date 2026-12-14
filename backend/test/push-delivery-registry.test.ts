import { describe, expect, it, vi } from 'vitest';
import type { WorkerBindings } from '../src/env';
import { PushDeliveryRegistry } from '../src/durable-objects/PushDeliveryRegistry';

type PushState = {
  status: string;
  attempt_count: number;
  retryable: number;
  expires_at: number;
};

function makeRegistry() {
  const rows = new Map<string, PushState>();
  const setAlarm = vi.fn(async () => {});
  const deleteAlarm = vi.fn(async () => {});
  const state = {
    storage: {
      sql: {
        exec: (sql: string, ...values: (string | number)[]) => {
          let result: Array<Record<string, unknown>> = [];
          if (sql.includes('INSERT INTO message_device_pushes')) {
            const [messageId, installationId, expiresAt, maximumAttempts] = values as [string, string, number, number];
            const key = `${messageId}:${installationId}`;
            const previous = rows.get(key);
            if (!previous) {
              const next = { status: 'sending', attempt_count: 1, retryable: 0, expires_at: expiresAt };
              rows.set(key, next);
              result = [{ attempt_count: next.attempt_count }];
            } else if (previous.status === 'failed' && previous.retryable === 1
              && previous.attempt_count < maximumAttempts) {
              previous.status = 'sending';
              previous.attempt_count += 1;
              previous.retryable = 0;
              previous.expires_at = expiresAt;
              result = [{ attempt_count: previous.attempt_count }];
            }
          } else if (sql.includes('SELECT status FROM message_device_pushes')) {
            const row = rows.get(`${values[0]}:${values[1]}`);
            if (row) result = [{ status: row.status }];
          } else if (sql.includes('UPDATE message_device_pushes')) {
            const [status, retryable, expiresAt, messageId, installationId] = values as [
              string, number, number, string, string,
            ];
            const row = rows.get(`${messageId}:${installationId}`);
            if (row && row.status === 'sending') {
              row.status = status;
              row.retryable = retryable;
              row.expires_at = expiresAt;
            }
          } else if (sql.includes('DELETE FROM message_device_pushes')) {
            if (sql.includes('expires_at')) {
              const expiresAt = Number(values[0]);
              for (const [key, row] of rows) {
                if (row.expires_at <= expiresAt) rows.delete(key);
              }
            } else {
              rows.clear();
            }
          } else if (sql.includes('SELECT MIN(expires_at)')) {
            const expirations = [...rows.values()].map((row) => row.expires_at);
            result = [{ expires_at: expirations.length ? Math.min(...expirations) : null }];
          }
          return { toArray: () => result };
        },
      },
      setAlarm,
      deleteAlarm,
    },
  } as unknown as DurableObjectState;
  return {
    registry: new PushDeliveryRegistry(state, {} as WorkerBindings),
    rows,
    setAlarm,
    deleteAlarm,
  };
}

function registryRequest(path: string, body: { messageId: string; installationId: string }): Request {
  return new Request(new URL(path, 'https://push-registry'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('recipient push delivery registry', () => {
  it('atomically allows only one concurrent claim for a message and installation', async () => {
    const { registry } = makeRegistry();
    const body = { messageId: 'message-1', installationId: 'install-1' };
    const responses = await Promise.all([
      registry.fetch(registryRequest('/claim', body)),
      registry.fetch(registryRequest('/claim', body)),
    ]);

    const results = await Promise.all(responses.map((response) => response.json() as Promise<{ claimed: boolean }>));
    expect(results.filter((result) => result.claimed)).toHaveLength(1);
  });

  it('retries only a definitive provider rejection and stops after acceptance', async () => {
    const { registry, rows } = makeRegistry();
    const body = { messageId: 'message-2', installationId: 'install-1' };
    const first = await registry.fetch(registryRequest('/claim', body));
    expect(await first.json()).toMatchObject({ claimed: true, attempt: 1 });

    await registry.fetch(registryRequest('/failed?retryable=true', body));
    const retry = await registry.fetch(registryRequest('/claim', body));
    expect(await retry.json()).toMatchObject({ claimed: true, attempt: 2 });

    await registry.fetch(registryRequest('/sent', body));
    const duplicate = await registry.fetch(registryRequest('/claim', body));
    expect(await duplicate.json()).toMatchObject({ claimed: false, status: 'sent' });
    expect(rows.get('message-2:install-1')?.attempt_count).toBe(2);
  });

  it('does not retry a definitive failure marked terminal', async () => {
    const { registry } = makeRegistry();
    const body = { messageId: 'message-3', installationId: 'install-1' };
    await registry.fetch(registryRequest('/claim', body));
    await registry.fetch(registryRequest('/failed?retryable=false', body));

    const retry = await registry.fetch(registryRequest('/claim', body));
    expect(await retry.json()).toMatchObject({ claimed: false, status: 'failed' });
  });

  it('purges all per-user delivery attempts when an account is deleted', async () => {
    const { registry, rows, deleteAlarm } = makeRegistry();
    await registry.fetch(registryRequest('/claim', {
      messageId: 'message-4',
      installationId: 'install-1',
    }));

    const response = await registry.fetch(new Request('https://push-registry/purge', {
      method: 'DELETE',
    }));

    expect(response.status).toBe(204);
    expect(rows.size).toBe(0);
    expect(deleteAlarm).toHaveBeenCalledOnce();
  });
});
