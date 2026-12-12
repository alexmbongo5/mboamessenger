import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-file-system', () => ({
  File: class File {},
  UploadType: { BinaryContent: 0 },
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000001' }));
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('../src/i18n', () => ({
  default: { exists: () => false, t: () => '' },
}));
vi.mock('../src/store/auth', () => ({
  COOKIE_SESSION_ACCESS_TOKEN: '__mboa_cookie_session__',
  useAuthStore: { getState: () => ({}) },
}));

import { parseConversationSocketEvent } from '../src/api/client';

describe('conversation socket protocol compatibility', () => {
  it('accepts a legacy ready event without nested protocolVersion', () => {
    expect(parseConversationSocketEvent({
      type: 'ready',
      data: { lastSequence: 4, serverTime: 123 },
    })).toMatchObject({
      type: 'ready',
      data: { lastSequence: 4, serverTime: 123 },
    });
  });

  it('accepts legacy resync and pong events without nested protocolVersion', () => {
    expect(parseConversationSocketEvent({
      type: 'resync_required',
      data: { lastSequence: 4, serverTime: 123 },
    })).toMatchObject({ type: 'resync_required', data: { lastSequence: 4 } });
    expect(parseConversationSocketEvent({
      type: 'pong',
      data: {},
    })).toMatchObject({ type: 'pong', data: {} });
  });

  it('continues to accept the current protocol event shape', () => {
    expect(parseConversationSocketEvent({
      type: 'ready',
      protocolVersion: 2,
      data: { protocolVersion: 2, lastSequence: 4 },
    })).toMatchObject({ type: 'ready', protocolVersion: 2 });
  });

  it('normalizes message acknowledgements that put the id inside the message', () => {
    const clientMessageId = '123e4567-e89b-42d3-a456-426614174000';
    expect(parseConversationSocketEvent({
      type: 'message_ack',
      data: {
        message: {
          id: 'message-1',
          clientMessageId,
          conversationId: 'conversation-1',
          senderId: 'user-1',
          text: 'Hello',
          createdAt: new Date(0).toISOString(),
        },
        serverReceivedAt: 1,
        acknowledgedAt: 2,
        timings: { validationMs: 0, writeMs: 0, recordReadMs: 0 },
      },
    })).toMatchObject({
      type: 'message_ack',
      data: { clientMessageId, message: { clientMessageId } },
    });

    expect(parseConversationSocketEvent({
      type: 'message_ack',
      data: {
        message: {
          id: 'message-1',
          conversationId: 'conversation-1',
          senderId: 'user-1',
          text: 'Hello',
          createdAt: new Date(0).toISOString(),
        },
        serverReceivedAt: 1,
        acknowledgedAt: 2,
        timings: { validationMs: 0, writeMs: 0, recordReadMs: 0 },
      },
    })).toBeNull();
  });
});
