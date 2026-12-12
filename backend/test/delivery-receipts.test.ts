import { describe, expect, it, vi } from 'vitest';
import type { WorkerBindings } from '../src/env';
import receiptRoutes from '../src/routes/receipts';
import { app } from '../src/index';
import { createDeliveryReceiptToken } from '../src/lib/delivery-receipt-token';

const secret = 'test-delivery-receipt-secret-32-bytes';

describe('delivered receipt endpoint', () => {
  it('forwards a valid signed receipt to the conversation Durable Object without D1', async () => {
    const fetch = vi.fn(async () => Response.json({ recorded: true }));
    const namespace = {
      idFromName: vi.fn((name: string) => `do:${name}`),
      get: vi.fn(() => ({ fetch })),
    };
    const env = {
      DELIVERY_RECEIPT_SECRET: secret,
      CONVERSATIONS: namespace,
    } as unknown as WorkerBindings;
    const { token } = await createDeliveryReceiptToken(secret, {
      conversationId: 'conversation-1',
      messageId: 'message-1',
      recipientId: 'recipient-1',
      sequence: 12,
    });

    const response = await receiptRoutes.request('/delivered', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, channel: 'ios_extension' }),
    }, env);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ data: { recorded: true } });
    expect(namespace.idFromName).toHaveBeenCalledWith('conversation-1');
    expect(fetch).toHaveBeenCalledWith(expect.objectContaining({
      method: 'POST',
      url: 'https://conversation-hub/api/conversations/conversation-1/record-signed-receipt',
    }));
  });

  it('rejects invalid tokens before routing to a Durable Object', async () => {
    const get = vi.fn();
    const env = {
      DELIVERY_RECEIPT_SECRET: secret,
      CONVERSATIONS: { idFromName: vi.fn(), get },
    } as unknown as WorkerBindings;

    const response = await app.request('/api/receipts/delivered', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'tampered', channel: 'android_data' }),
    }, env);

    expect(response.status).toBe(404);
    expect(get).not.toHaveBeenCalled();
  });
});
