import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerBindings } from '../src/env';
import {
  sendGroupAvatarPushNotifications,
  sendMessagePushNotifications,
} from '../src/lib/push-notifications';

function makeRecipient(index: number, language: 'fr' | 'en' = 'fr') {
  return {
    user_id: `user_${index}`,
    token: `ExpoPushToken[token_${index}]`,
    platform: 'unknown' as 'android' | 'ios' | 'unknown',
    title: 'Discussion',
    conversation_type: 'group' as const,
    language,
    sender_name: 'Awa',
    sender_avatar_url: null,
    show_preview: 1,
    sound: 1,
    vibration: 1,
    muted: 0,
    unread_count: 2,
  };
}

function makeMessagePushInput(
  recipients: ReturnType<typeof makeRecipient>[],
  type: string,
  text: string,
) {
  return {
    conversationId: 'conversation-123',
    messageId: 'message-123',
    senderId: 'sender-123',
    sequence: 1,
    type,
    text,
    recipientIds: recipients.map((recipient) => recipient.user_id),
  };
}

function makeEnv(DB: WorkerBindings['DB']): WorkerBindings {
  const states = new Map<string, { status: string; attempt: number; retryable: boolean }>();
  const PUSH_DELIVERIES = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      fetch: async (request: Request) => {
        const body = await request.json() as { messageId: string; installationId: string };
        const key = `${name}:${body.messageId}:${body.installationId}`;
        const path = new URL(request.url).pathname;
        const state = states.get(key);
        if (path === '/claim') {
          if (!state) {
            states.set(key, { status: 'sending', attempt: 1, retryable: false });
            return Response.json({ claimed: true, attempt: 1 });
          }
          if (state.status === 'failed' && state.retryable && state.attempt < 6) {
            state.status = 'sending';
            state.attempt += 1;
            state.retryable = false;
            return Response.json({ claimed: true, attempt: state.attempt });
          }
          return Response.json({ claimed: false, status: state.status });
        }
        if (path === '/sent') {
          if (state) state.status = 'sent';
        } else if (path === '/failed' && state) {
          state.status = 'failed';
          state.retryable = new URL(request.url).searchParams.get('retryable') === 'true';
        }
        return Response.json({ updated: true });
      },
    }),
  };
  return {
    DB,
    DELIVERY_RECEIPT_SECRET: 'test-delivery-receipt-secret-32-bytes',
    PUSH_DELIVERIES: PUSH_DELIVERIES as unknown as DurableObjectNamespace,
  } as WorkerBindings;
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

    await expect(sendMessagePushNotifications(
      makeEnv(DB),
      makeMessagePushInput(recipients, 'text', 'Bonjour'),
    )).resolves.toEqual({
      acceptedRecipientIds: [],
      failedRecipientIds: ['user_1', 'user_2'],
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

    await expect(sendMessagePushNotifications(
      makeEnv(DB),
      makeMessagePushInput([makeRecipient(1)], 'text', 'Bonjour'),
    )).resolves.toEqual({
      acceptedRecipientIds: [],
      failedRecipientIds: ['user_1'],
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
    const env = {
      DB,
      EXPO_ACCESS_TOKEN: 'test-expo-access-token',
      DELIVERY_RECEIPT_SECRET: 'test-delivery-receipt-secret-32-bytes',
      PUSH_DELIVERIES: makeEnv(DB).PUSH_DELIVERIES,
    } as WorkerBindings;

    const sending = sendMessagePushNotifications(env, makeMessagePushInput([makeRecipient(1)], 'text', 'Bonjour'));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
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
    const env = makeEnv(DB);

    await sendMessagePushNotifications(env, makeMessagePushInput(recipients, 'text', 'Bonjour'));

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
      collapseId: 'message-123',
      threadId: 'conversation-123',
    });
    expect(secondBatch[0].body).toBe('Awa: New message');
    expect(statements[0]).toContain('recipient.muted_at IS NULL');
    expect(statements[0]).toContain('recipient.user_id IN (');
  });

  it('sends tagged Android system notifications and iOS notifications with signed receipt claims', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(JSON.stringify({
      data: [{ status: 'error', details: { error: 'MessageRateExceeded' } }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const android = { ...makeRecipient(1), platform: 'android' as const };
    const ios = { ...makeRecipient(2), platform: 'ios' as const };
    const { DB, statements } = makeBindings([android, ios]);

    await sendMessagePushNotifications(
      makeEnv(DB),
      makeMessagePushInput([android, ios], 'text', 'Bonjour'),
    );

    const sent = fetchMock.mock.calls.map(([, init]) =>
      JSON.parse(String(init?.body)) as Record<string, unknown>[]);
    const androidPush = sent.flat().find((push) => push.to === android.token);
    const iosPush = sent.flat().find((push) => push.to === ios.token);
    expect(androidPush).toMatchObject({
      title: 'Discussion',
      tag: 'message-123',
      collapseId: 'message-123',
      priority: 'high',
      data: {
        messageId: 'message-123',
        conversationId: 'conversation-123',
        sequence: 1,
        deliveryReceiptToken: expect.any(String),
      },
    });

    expect(androidPush).toHaveProperty('threadId', 'conversation-123');
    expect(iosPush).toMatchObject({
      mutableContent: true,
      priority: 'high',
      interruptionLevel: 'active',
      sound: 'default',
      data: {
        messageId: 'message-123',
        deliveryReceiptToken: expect.any(String),
      },
    });
    expect(statements[0]).toContain('recipient.muted_at IS NULL');
    expect(statements[0]).toContain('FROM blocks AS block');
  });

  it('reports only failed recipients so a retry does not resend accepted notifications', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: [
        { status: 'ok' },
        { status: 'error', details: { error: 'MessageRateExceeded' } },
      ],
    }), { status: 200 })));
    const recipients = [makeRecipient(1), makeRecipient(2)];
    const { DB } = makeBindings(recipients);

    await expect(sendMessagePushNotifications(
      makeEnv(DB),
      makeMessagePushInput(recipients, 'text', 'Bonjour'),
    )).resolves.toEqual({
      acceptedRecipientIds: ['user_1'],
      failedRecipientIds: ['user_2'],
    });
  });

  it('does not submit the same message and installation twice after provider acceptance', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      data: [{ status: 'ok' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const recipient = makeRecipient(1);
    const { DB } = makeBindings([recipient]);
    const env = makeEnv(DB);

    await sendMessagePushNotifications(env, makeMessagePushInput([recipient], 'text', 'Bonjour'));
    await sendMessagePushNotifications(env, makeMessagePushInput([recipient], 'text', 'Bonjour'));

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not resend after an ambiguous provider timeout', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('simulated timeout');
    });
    vi.stubGlobal('fetch', fetchMock);
    const recipient = makeRecipient(1);
    const { DB } = makeBindings([recipient]);
    const env = makeEnv(DB);

    await sendMessagePushNotifications(env, makeMessagePushInput([recipient], 'text', 'Bonjour'));
    await sendMessagePushNotifications(env, makeMessagePushInput([recipient], 'text', 'Bonjour'));

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends once to each distinct installation belonging to one recipient', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body)) as { to: string }[];
      return new Response(JSON.stringify({
        data: payload.map(() => ({ status: 'ok' })),
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const recipients = [
      { ...makeRecipient(1), user_id: 'same_user', token: 'ExpoPushToken[device_1]' },
      { ...makeRecipient(2), user_id: 'same_user', token: 'ExpoPushToken[device_2]' },
    ];
    const { DB } = makeBindings(recipients);

    await sendMessagePushNotifications(
      makeEnv(DB),
      makeMessagePushInput(recipients, 'text', 'Bonjour'),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { to: string }[];
    expect(sent.map((message) => message.to)).toEqual([
      'ExpoPushToken[device_1]',
      'ExpoPushToken[device_2]',
    ]);
  });

  it('removes a token rejected as unregistered by Expo', async () => {
    const deletedTokens: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: [{ status: 'error', details: { error: 'DeviceNotRegistered' } }],
    }), { status: 200 })));
    const { DB } = makeBindings([makeRecipient(1)], deletedTokens);
    const env = makeEnv(DB);

    await sendMessagePushNotifications(env, makeMessagePushInput([makeRecipient(1)], 'audio', ''));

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

    await sendMessagePushNotifications(makeEnv(DB), makeMessagePushInput([makeRecipient(1, 'en')], 'audio', ''));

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
