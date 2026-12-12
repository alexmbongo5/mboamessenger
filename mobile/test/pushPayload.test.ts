import { describe, expect, it } from 'vitest';
import { parseMessagePushData } from '../src/notifications/pushPayload';

const messageData = {
  deliveryReceiptToken: 'signed-token',
  messageId: 'message-1',
  conversationId: 'conversation-1',
};

describe('background message push payload', () => {
  it('extracts headless data-only payloads when notification is null', () => {
    expect(parseMessagePushData({
      notification: null,
      data: { dataString: JSON.stringify(messageData) },
    })).toMatchObject(messageData);
  });

  it('extracts data from a foreground notification object', () => {
    expect(parseMessagePushData({
      notification: {
        request: { content: { data: messageData } },
      },
    })).toMatchObject(messageData);
  });

  it('ignores malformed and unrelated task payloads', () => {
    expect(parseMessagePushData({
      notification: null,
      data: { dataString: '{invalid' },
    })).toBeNull();
    expect(parseMessagePushData({ notification: null, data: {} })).toBeNull();
  });
});
