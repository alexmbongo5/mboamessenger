import { describe, expect, it } from 'vitest';
import {
  createDeliveryReceiptToken,
  verifyDeliveryReceiptToken,
} from '../src/lib/delivery-receipt-token';

const secret = 'test-delivery-receipt-secret-32-bytes';

describe('delivery receipt tokens', () => {
  it('accepts a signed token only for its configured lifetime', async () => {
    const { token, claims } = await createDeliveryReceiptToken(secret, {
      conversationId: 'conversation-1',
      messageId: 'message-1',
      recipientId: 'recipient-1',
      sequence: 12,
    }, 1_000);

    await expect(verifyDeliveryReceiptToken(secret, token, 1_001)).resolves.toMatchObject({
      conversationId: 'conversation-1',
      messageId: 'message-1',
      recipientId: 'recipient-1',
      sequence: 12,
    });
    await expect(verifyDeliveryReceiptToken(secret, token, claims.expiresAt)).resolves.toBeNull();
  });

  it('rejects altered, malformed, and incorrectly signed tokens', async () => {
    const { token } = await createDeliveryReceiptToken(secret, {
      conversationId: 'conversation-1',
      messageId: 'message-1',
      recipientId: 'recipient-1',
      sequence: 12,
    }, 1_000);

    await expect(verifyDeliveryReceiptToken(secret, `${token}x`, 1_001)).resolves.toBeNull();
    await expect(verifyDeliveryReceiptToken(secret, 'not-a-token', 1_001)).resolves.toBeNull();
    await expect(verifyDeliveryReceiptToken(`${secret}x`, token, 1_001)).resolves.toBeNull();
  });
});
