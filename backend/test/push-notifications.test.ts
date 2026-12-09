import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerBindings } from '../src/env';
import {
  sendGroupAvatarPushNotifications,
  sendMessagePushNotifications,
} from '../src/lib/push-notifications';

function makeRecipient(index: number, language: 'fr' | 'en' = 'fr') {
  return {
    token: `ExpoPushToken[token_${index}]`,
    title: 'Discussion',
    conversation_type: 'group' as const,
    language,
    sender_name: 'Awa',
    sender_avatar_url: null,
    show_preview: 1,
    sound: 1,
    vibration: 1,
    unread_count: 2,
  };
}

function makeBindings(recipients: ReturnType<typeof makeRecipient>[], deletedTokens: string[] = []) {
  const statements: string[] = [];
  const DB = {
    prepare(sql: string) {
      statements.push(sql);
      return {
        bind(...values: unknown[]) {
          return {
            all: async () => ({ success: true, results: recipients }),
            run: async () => {
              if (sql.startsWith('DELETE FROM push_tokens')) deletedTokens.push(String(values[0]));
              return { success: true };
            },
          };
        },
      };
    },
  };
  return { DB: DB as unknown as WorkerBindings['DB'], statements };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('message push delivery', () => {
  it('splits and retries a batch that contains tokens from multiple Expo projects', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const messages = JSON.parse(String(init?.body)) as { to: string }[];
      if (messages.length > 1) {
        return new Response(JSON.stringify({
          errors: [{ code: 'PUSH_TOO_MANY_EXPERIENCE_IDS' }],
        }), { status: 400 });
      }
      return new Response(JSON.stringify({
        data: [{ status: 'error', details: { error: 'MessageRateExceeded' } }],
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const recipients = [makeRecipient(1), makeRecipient(2)];
    const { DB } = makeBindings(recipients);

    await sendMessagePushNotifications({ DB } as WorkerBindings, {
      conversationId: 'conversation-123',
      senderId: 'sender-123',
      type: 'text',
      text: 'Bonjour',
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const requestSizes = fetchMock.mock.calls.map(([, init]) =>
      (JSON.parse(String(init?.body)) as { to: string }[]).length);
    expect(requestSizes).toEqual([2, 1, 1]);
  });

  it('logs Expo request error codes without logging notification data', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      errors: [{ code: 'PUSH_TOO_MANY_EXPERIENCE_IDS' }],
    }), { status: 400 })));
    const { DB } = makeBindings([makeRecipient(1)]);

    await sendMessagePushNotifications({ DB } as WorkerBindings, {
      conversationId: 'conversation-123',
      senderId: 'sender-123',
      type: 'text',
      text: 'Bonjour',
    });

    expect(errorLog).toHaveBeenCalledWith('Expo message push request failed.', {
      status: 400,
      errors: ['PUSH_TOO_MANY_EXPERIENCE_IDS'],
    });
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('ExpoPushToken[token_1]');
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('Bonjour');
  });

  it('uses the Expo access token and logs provider receipt errors without logging device tokens', async () => {
    vi.useFakeTimers();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/push/send')) {
        return new Response(JSON.stringify({
          data: [{ status: 'ok', id: 'ticket-1' }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        data: { 'ticket-1': { status: 'error', details: { error: 'InvalidCredentials' } } },
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { DB } = makeBindings([makeRecipient(1)]);
    const env = { DB, EXPO_ACCESS_TOKEN: 'test-expo-access-token' } as WorkerBindings;

    const sending = sendMessagePushNotifications(env, {
      conversationId: 'conversation-123',
      senderId: 'sender-123',
      type: 'text',
      text: 'Bonjour',
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await sending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-expo-access-token');
    }
    expect(errorLog).toHaveBeenCalledWith('Expo receipt push errors.', { InvalidCredentials: 1 });
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('ExpoPushToken[token_1]');
  });

  it('sends batches of at most 100 and uses group sender and privacy preferences', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const messages = JSON.parse(String(init?.body)) as { body: string }[];
      return new Response(JSON.stringify({
        data: messages.map(() => ({ status: 'error', details: { error: 'MessageRateExceeded' } })),
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const recipients = Array.from({ length: 101 }, (_, index) => ({
      ...makeRecipient(index),
      show_preview: index === 100 ? 0 : 1,
      language: index === 100 ? 'en' as const : 'fr' as const,
    }));
    const { DB, statements } = makeBindings(recipients);
    const env = { DB } as WorkerBindings;

    await sendMessagePushNotifications(env, {
      conversationId: 'conversation-123',
      senderId: 'sender-123',
      type: 'text',
      text: 'Bonjour',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBatch = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as {
      body: string;
      collapseId: string;
      threadId: string;
    }[];
    const secondBatch = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as { body: string }[];
    expect(firstBatch).toHaveLength(100);
    expect(secondBatch).toHaveLength(1);
    expect(firstBatch[0]).toMatchObject({
      body: 'Awa: Bonjour',
      collapseId: 'conversation-123',
      threadId: 'conversation-123',
    });
    expect(secondBatch[0].body).toBe('Awa: New message');
    expect(statements[0]).toContain('recipient.muted_until IS NULL');
    expect(statements[0]).toContain('recipient.muted_until <= unixepoch()');
  });

  it('removes a token rejected as unregistered by Expo', async () => {
    const deletedTokens: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: [{ status: 'error', details: { error: 'DeviceNotRegistered' } }],
    }), { status: 200 })));
    const { DB } = makeBindings([makeRecipient(1)], deletedTokens);
    const env = { DB } as WorkerBindings;

    await sendMessagePushNotifications(env, {
      conversationId: 'conversation-123',
      senderId: 'sender-123',
      type: 'audio',
      text: '',
    });

    expect(deletedTokens).toEqual(['ExpoPushToken[token_1]']);
  });

  it('localizes media previews in the recipient language', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const messages = JSON.parse(String(init?.body)) as { body: string }[];
      return new Response(JSON.stringify({
        data: messages.map(() => ({ status: 'error', details: { error: 'MessageRateExceeded' } })),
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { DB } = makeBindings([makeRecipient(1, 'en')]);

    await sendMessagePushNotifications({ DB } as WorkerBindings, {
      conversationId: 'conversation-123',
      senderId: 'sender-123',
      type: 'audio',
      text: '',
    });

    const sent = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { body: string }[];
    expect(sent[0].body).toBe('Awa: Voice message');
  });

  it('localizes group avatar event notifications per recipient', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const messages = JSON.parse(String(init?.body)) as { body: string }[];
      return new Response(JSON.stringify({
        data: messages.map(() => ({ status: 'error', details: { error: 'MessageRateExceeded' } })),
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const recipient = { token: 'ExpoPushToken[token_1]', title: 'Friends', language: 'en' };
    const DB = {
      prepare() {
        return {
          bind() {
            return { all: async () => ({ success: true, results: [recipient] }) };
          },
        };
      },
    } as unknown as WorkerBindings['DB'];

    await sendGroupAvatarPushNotifications({ DB } as WorkerBindings, {
      conversationId: 'conversation-123',
      actorId: 'actor-123',
      actorName: 'Awa',
      action: 'changed',
      avatarVersion: 2,
      onlineUserIds: [],
    });

    const sent = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { body: string }[];
    expect(sent[0].body).toBe('Awa changed the group photo');
  });
});
