import { beforeAll, describe, expect, it, vi } from 'vitest';
import { verifyAccessToken, createAccessToken } from '../src/lib/jwt';
import { ConversationHub } from '../src/durable-objects/ConversationHub';
import { app } from '../src/index';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';

beforeAll(() => {
  vi.stubGlobal('WebSocketRequestResponsePair', class {
    constructor(
      readonly request: string,
      readonly response: string,
    ) {}
  });
});

function makeDurableObjectState(overrides: Record<string, unknown> = {}) {
  return {
    storage: {
      sql: {
        exec: () => ({ toArray: () => [] }),
      },
    },
    setWebSocketAutoResponse: () => {},
    acceptWebSocket: () => {},
    getWebSockets: () => [],
    waitUntil: () => {},
    ...overrides,
  } as unknown as DurableObjectState;
}

function makeConversationDb(isParticipant: boolean) {
  const statements: string[] = [];
  const rows = [
    {
      id: 'message-new',
      conversation_id: 'conversation-123',
      seq: 2,
      sender_id: 'member-123',
      body: 'Second message',
      created_at: '2026-10-06T10:02:00.000Z',
    },
    {
      id: 'message-old',
      conversation_id: 'conversation-123',
      seq: 1,
      sender_id: 'member-456',
      body: 'First message',
      created_at: '2026-10-06T10:01:00.000Z',
    },
  ];

  const db = {
    prepare: (sql: string) => {
      if (!sql.includes('SELECT token_version, role, deleted_at FROM users')) statements.push(sql);
      return {
        bind: (...bindings: unknown[]) => ({
          first: async () => sql.includes('SELECT token_version, role, deleted_at FROM users')
            ? { token_version: 0, role: 'user', deleted_at: null }
            : sql.includes('SELECT last_message_seq FROM conversations')
              ? { last_message_seq: 2 }
            : sql.includes('FROM participants') && isParticipant
              ? { allowed: 1 }
              : null,
          all: async () =>
            ({
              success: true,
              results: bindings.includes(1) ? rows.slice(0, 1) : rows,
              meta: {
                duration: 0,
                size_after: 0,
                rows_read: 0,
                rows_written: 0,
                last_row_id: 0,
                changed_db: false,
                changes: 0,
              },
            }) as D1Result<(typeof rows)[number]>,
        }),
      };
    },
  };

  return { db: db as unknown as D1Database, statements };
}

function makeConversationListDb(rows: unknown[]) {
  const statements: string[] = [];
  const db = {
    prepare: (sql: string) => {
      if (!sql.includes('SELECT token_version, role, deleted_at FROM users')) statements.push(sql);
      return {
        bind: (..._bindings: unknown[]) => ({
          first: async () => sql.includes('SELECT token_version, role, deleted_at FROM users')
            ? { token_version: 0, role: 'user', deleted_at: null }
            : null,
          all: async () =>
            ({
              success: true,
              results: rows,
              meta: {
                duration: 0,
                size_after: 0,
                rows_read: 0,
                rows_written: 0,
                last_row_id: 0,
                changed_db: false,
                changes: 0,
              },
            }) as D1Result<unknown>,
        }),
      };
    },
  };
  return { db: db as unknown as D1Database, statements };
}

function makeConversationWriteDb(changes: number) {
  const statements: string[] = [];
  const db = {
    prepare: (sql: string) => {
      if (!sql.includes('SELECT token_version, role, deleted_at FROM users')) statements.push(sql);
      return {
        bind: (..._bindings: unknown[]) => ({
          run: async () =>
            ({
              success: true,
              results: [],
              meta: {
                duration: 0,
                size_after: 0,
                rows_read: 0,
                rows_written: changes,
                last_row_id: 0,
                changed_db: changes > 0,
                changes,
              },
            }) as D1Result<unknown>,
          first: async () => sql.includes('SELECT token_version, role, deleted_at FROM users')
            ? { token_version: 0, role: 'user', deleted_at: null }
            : { exists: true },
        }),
      };
    },
  };
  return { db: db as unknown as D1Database, statements };
}

function makeMessageDb(
  withStory = false,
  restoredParticipants: Array<{
    user_id: string;
    deleted_at: string | null;
    hidden_at: string | null;
    archived: number;
  }> = [],
) {
  const statements: string[] = [];
  const events: unknown[] = [];
  const queuedPushes: unknown[] = [];
  let messageAlreadyPersisted = false;
  const message = {
    id: 'message-saved',
    conversation_id: 'conversation-123',
    seq: 1,
    sender_id: 'member-123',
    body: 'Bonjour',
    created_at: '2026-10-07T10:00:00.000Z',
    reply_to_id: null,
    reply_body: null,
    reply_sender_id: null,
    delivery_status: 'sent' as const,
    reactions: '[]',
    ...(withStory ? {
      story_id: 'story-123',
      story_type: 'photo',
      story_body: null,
      story_caption: 'Coucou !',
      story_background_color: null,
    } : {}),
  };
  const makeResult = (changes = 1) => ({
    success: true,
    results: [],
    meta: {
      duration: 0,
      size_after: 0,
      rows_read: 0,
      rows_written: changes,
      last_row_id: 0,
      changed_db: changes > 0,
      changes,
    },
  });
  const db = {
    prepare: (sql: string) => {
      if (!sql.includes('SELECT token_version, role, deleted_at FROM users')) statements.push(sql);
      return {
        bind: (..._bindings: unknown[]) => ({
          first: async () => sql.includes('SELECT token_version, role, deleted_at FROM users')
            ? { token_version: 0, role: 'user', deleted_at: null }
            : sql.trimStart().startsWith(
            'SELECT 1 FROM participants WHERE conversation_id = ? AND user_id = ?',
          )
            ? { allowed: 1 }
            : sql.trimStart().startsWith('SELECT id FROM messages')
             ? messageAlreadyPersisted ? { id: 'message-saved' } : null
            : sql.includes('SELECT archived, pinned, pinned_at, muted_until, deleted_at')
              ? {
                  archived: 0,
                  pinned: 0,
                  pinned_at: null,
                  muted_until: null,
                  deleted_at: null,
                  cleared_before_seq: 1,
                }
            : sql.includes('FROM stories AS s')
              ? withStory
                ? {
                    id: 'story-123',
                    user_id: 'peer-456',
                    type: 'photo',
                    body: null,
                    caption: 'Coucou !',
                    background_color: null,
                  }
                : null
              : sql.trimStart().startsWith('SELECT COALESCE(')
                ? { reactions: '[]' }
                : message,
          run: async () => makeResult(),
          all: async () => sql.includes('FROM participants')
            && sql.includes('JOIN users')
            ? { ...makeResult(0), results: restoredParticipants }
            : makeResult(),
        }),
      };
    },
    batch: async (prepared: unknown[]) => {
      const results = prepared.map((_, index) =>
        makeResult(index === 0 && messageAlreadyPersisted ? 0 : 1));
      messageAlreadyPersisted = true;
      return results;
    },
  };
  const namespace = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (request: Request) => {
        const body = await request.json();
        if (request.url.endsWith('/reserve-message-sequence')) {
          return Response.json({ sequence: 2 });
        }
        if (request.url.endsWith('/queue-delivery-push')) {
          queuedPushes.push(body);
          return new Response(null, { status: 202 });
        }
        events.push(body);
        return request.url.endsWith('/record-receipt')
          ? Response.json({ recorded: true })
          : new Response(null, { status: 204 });
      },
    }),
  };
  return {
    db: db as unknown as D1Database,
    namespace: namespace as unknown as DurableObjectNamespace,
    statements,
    events,
    queuedPushes,
  };
}

describe('conversation WebSocket authorization', () => {
  it('verifies that malformed and tampered access tokens cannot be used', async () => {
    const token = await createAccessToken('member-123', jwtSecret);
    const [header, payload, signature] = token.split('.');
    const changedSignature = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
    const tamperedToken = `${header}.${payload}.${changedSignature}`;

    await expect(verifyAccessToken(token, jwtSecret)).resolves.toBe('member-123');
    await expect(verifyAccessToken(tamperedToken, jwtSecret)).resolves.toBe(null);
    await expect(verifyAccessToken('not-a-jwt', jwtSecret)).resolves.toBe(null);
  });

  it('rejects invalid upgrades and websocket subprotocols', async () => {
    const hub = new ConversationHub(makeDurableObjectState(), {
      DB: {} as D1Database,
      JWT_SECRET: jwtSecret,
    });

    await expect(
      hub.fetch(new Request('https://worker.test/api/conversations/abc/socket')),
    ).resolves.toMatchObject({ status: 426 });

    const missingProtocol = new Request('https://worker.test/api/conversations/abc/socket', {
      headers: {
        Upgrade: 'websocket',
      },
    });
    await expect(hub.fetch(missingProtocol)).resolves.toMatchObject({ status: 401 });
  });

  it('issues a short-lived WebSocket ticket and consumes it once for the inbox socket', async () => {
    const deviceId = '4f9a4f3e-6847-4d43-9db5-3291b48773e4';
    const capturedRequests: Request[] = [];
    let ticketUsed = false;
    const db = {
      prepare: (sql: string) => ({
        bind: (..._bindings: unknown[]) => ({
          run: async () => ({
            success: true,
            meta: { changes: 1 },
            results: [],
          }),
          first: async () => {
            if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
            if (sql.includes('SELECT token_version FROM users')) return { token_version: 0 };
            if (!sql.includes('UPDATE websocket_tickets')) return null;
            if (ticketUsed) return null;
            ticketUsed = true;
            return {
              user_id: 'member-123',
              device_id: deviceId,
              conversation_id: null,
              token_version: 0,
            };
          },
        }),
      }),
    };
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (request: Request) => {
          capturedRequests.push(request);
          return new Response(null, { status: 200 });
        },
      }),
    };
    const env = {
      DB: db as unknown as D1Database,
      JWT_SECRET: jwtSecret,
      CONVERSATIONS: namespace as unknown as DurableObjectNamespace,
    };
    const token = await createAccessToken('member-123', jwtSecret);
    const ticketResponse = await app.request('/api/conversations/socket-ticket', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ deviceId }),
    }, env);
    expect(ticketResponse.status).toBe(200);
    const ticketPayload = await ticketResponse.json() as {
      data: { ticket: string; expiresAt: number; deviceId: string };
    };
    expect(ticketPayload.data).toMatchObject({ deviceId });
    expect(ticketPayload.data.expiresAt).toBeGreaterThan(Date.now());

    const upgrade = () => new Request('https://worker.test/api/conversations/socket', {
      headers: {
        Upgrade: 'websocket',
        'Sec-WebSocket-Protocol': `mboa, mboa.v2, mboa.ticket.${ticketPayload.data.ticket}`,
      },
    });
    const firstUpgrade = await app.fetch(upgrade(), env);
    expect(firstUpgrade.status, await firstUpgrade.clone().text()).toBe(200);
    expect(capturedRequests[0].headers.get('X-Mboa-Authenticated-User')).toBe('member-123');
    expect(capturedRequests[0].headers.get('X-Mboa-Device-ID')).toBe(deviceId);
    expect(capturedRequests[0].headers.get('X-Mboa-Protocol-Version')).toBe('2');
    expect(capturedRequests[0].headers.get('Sec-WebSocket-Protocol')).toBe('mboa.v2');

    const replayedTicket = await app.fetch(upgrade(), env);
    expect(replayedTicket.status).toBe(401);
  });

  it('rejects invalid websocket message payloads without accessing D1', async () => {
    const hub = new ConversationHub(
      makeDurableObjectState(),
      {
        DB: {} as D1Database,
        JWT_SECRET: jwtSecret,
      },
    );
    const messages: string[] = [];
    const socket = {
      deserializeAttachment: () => ({ userId: 'member-123', conversationId: 'conversation-123' }),
      readyState: WebSocket.OPEN,
      send: (message: string) => messages.push(message),
    } as unknown as WebSocket;

    await hub.webSocketMessage(socket, JSON.stringify({ type: 'message', text: '   ' }));

    expect(messages).toEqual([
      JSON.stringify({
        type: 'error',
        data: {
          code: 'INVALID_MESSAGE',
          message: 'Vérifie le contenu du message.',
        },
      }),
    ]);
  });

  it('writes the sender outbox and schedules an alarm before ack without D1 or another Durable Object', async () => {
    const operations: string[] = [];
    const sql = {
      exec: (statement: string) => {
        operations.push(statement);
        return { toArray: () => [] };
      },
    };
    const db = { prepare: vi.fn() };
    const namespace = { get: vi.fn() };
    const attachment = {
      userId: 'member-123',
      tokenVersion: 0,
      deviceId: 'device-123',
      connectedAt: Date.now(),
      protocolVersion: 2 as const,
      handshakeComplete: true,
      lastAcknowledgedSequence: 0,
      rateWindowStartedAt: Date.now(),
      rateMessageCount: 0,
    };
    const sent: string[] = [];
    const state = makeDurableObjectState({
      storage: {
        sql,
        setAlarm: async () => {
          operations.push('alarm');
        },
      },
      waitUntil: () => {},
    });
    const hub = new ConversationHub(state, {
      DB: db as unknown as D1Database,
      CONVERSATIONS: namespace as unknown as DurableObjectNamespace,
      JWT_SECRET: jwtSecret,
    });
    const socket = {
      deserializeAttachment: () => attachment,
      serializeAttachment: () => {},
      readyState: WebSocket.OPEN,
      send: (message: string) => {
        operations.push('ack');
        sent.push(message);
      },
    } as unknown as WebSocket;

    await hub.webSocketMessage(socket, JSON.stringify({
      type: 'send_message',
      conversationId: 'conversation-123',
      clientMessageId: '4f9a4f3e-6847-4d43-9db5-3291b48773e4',
      text: 'durable ack',
    }));

    const acknowledgement = JSON.parse(sent[0]);
    expect(acknowledgement).toMatchObject({
      type: 'message_ack',
      data: {
        clientMessageId: '4f9a4f3e-6847-4d43-9db5-3291b48773e4',
        message: {
          id: expect.any(String),
          conversationId: 'conversation-123',
          createdAt: expect.any(String),
        },
      },
    });
    expect(acknowledgement.data.message.seq).toBeUndefined();
    expect(db.prepare).not.toHaveBeenCalled();
    expect(namespace.get).not.toHaveBeenCalled();
    expect(operations.findIndex((operation) => operation.includes('INSERT INTO sender_message_outbox')))
      .toBeLessThan(operations.indexOf('alarm'));
    expect(operations.indexOf('alarm')).toBeLessThan(operations.indexOf('ack'));
  });

  it('requires the V2 hello handshake before replaying events', async () => {
    let autoResponse: { request: string; response: string } | undefined;
    let attachment = {
      userId: 'member-123',
      tokenVersion: 0,
      deviceId: '4f9a4f3e-6847-4d43-9db5-3291b48773e4',
      conversationId: 'conversation-123',
      connectedAt: Date.now(),
      protocolVersion: 2 as const,
      handshakeComplete: false,
      lastAcknowledgedSequence: 0,
      rateWindowStartedAt: Date.now(),
      rateMessageCount: 0,
    };
    const sent: string[] = [];
    const sql = {
      exec: (statement: string) => ({
        toArray: () => statement.includes('MIN(sequence)')
          ? [{ firstSequence: null, lastSequence: 0 }]
          : [],
      }),
    };
    const state = makeDurableObjectState({
      storage: { sql },
      setWebSocketAutoResponse: (pair: { request: string; response: string }) => {
        autoResponse = pair;
      },
    });
    const hub = new ConversationHub(state, {
      DB: {} as D1Database,
      JWT_SECRET: jwtSecret,
    });
    const socket = {
      deserializeAttachment: () => attachment,
      serializeAttachment: (next: typeof attachment) => { attachment = next; },
      send: (message: string) => sent.push(message),
      close: vi.fn(),
      readyState: WebSocket.OPEN,
    } as unknown as WebSocket;

    await hub.webSocketMessage(socket, JSON.stringify({
      type: 'hello',
      protocolVersion: 2,
      deviceId: attachment.deviceId,
      lastCursor: 0,
    }));

    expect(autoResponse).toEqual({ request: 'ping', response: 'pong' });
    expect(attachment.handshakeComplete).toBe(true);
    expect(sent.map((message) => JSON.parse(message).type)).toEqual(['clock', 'ready']);
    expect(JSON.parse(sent[0])).toMatchObject({
      type: 'clock',
      data: { serverTime: expect.any(Number) },
    });
    expect(JSON.parse(sent[1])).toMatchObject({
      type: 'ready',
      data: { protocolVersion: 2, lastSequence: 0, serverTime: expect.any(Number) },
    });
  });

  it('invalidates cached conversation recipients and block relationships through the hub control route', async () => {
    const statements: string[] = [];
    const hub = new ConversationHub(
      makeDurableObjectState({
        storage: {
          sql: {
            exec: (statement: string) => {
              statements.push(statement);
              return { toArray: () => [] };
            },
          },
        },
      }),
      {
        DB: {} as D1Database,
        JWT_SECRET: jwtSecret,
      },
    );

    const response = await hub.fetch(new Request(
      'https://conversation-hub/api/conversations/cache/invalidate-recipients',
      { method: 'POST' },
    ));
    const blockResponse = await hub.fetch(new Request(
      'https://conversation-hub/api/conversations/cache/invalidate-blocks',
      { method: 'POST' },
    ));

    expect(response.status).toBe(204);
    expect(blockResponse.status).toBe(204);
    expect(statements).toContain('DELETE FROM realtime_cache WHERE cache_key IN (?, ?)');
    expect(statements).toContain(
      "DELETE FROM realtime_cache WHERE cache_key LIKE 'block:%' OR cache_key = 'conversation-blocks'",
    );
  });

  it('queues delivery pushes without enumerating recipients in the message path', async () => {
    const operations: Array<{ statement: string; bindings: Array<string | number> }> = [];
    const sql = {
      exec: (statement: string, ...bindings: Array<string | number>) => {
        operations.push({ statement, bindings });
        if (statement.includes('SELECT cache_json, expires_at FROM realtime_cache')) {
          return {
            toArray: () => [{
              cache_json: JSON.stringify(['sender-123', 'recipient-1', 'recipient-2']),
              expires_at: Date.now() + 60_000,
            }],
          };
        }
        return { toArray: () => [] };
      },
    };
    const hub = new ConversationHub(makeDurableObjectState({
      storage: {
        sql,
        setAlarm: async () => {},
      },
      waitUntil: () => {},
    }), {
      DB: {} as D1Database,
      JWT_SECRET: jwtSecret,
    });

    const response = await hub.fetch(new Request(
      'https://conversation-hub/api/conversations/conversation-123/queue-delivery-push',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: 'conversation-123',
          messageId: 'message-123',
          senderId: 'sender-123',
          sequence: 1,
          type: 'text',
          text: 'Bonjour',
        }),
      },
    ));

    expect(response.status).toBe(202);
    expect(operations.some(({ statement }) =>
      statement.includes('INSERT OR IGNORE INTO pending_delivery_pushes'))).toBe(true);
    expect(operations.some(({ statement }) =>
      statement.includes('INSERT OR IGNORE INTO pending_delivery_push_recipients'))).toBe(false);
  });

  it('caches block checks between events and refreshes them after block invalidation', async () => {
    const cache = new Map<string, { cache_json: string; expires_at: number }>();
    let blockReads = 0;
    const sql = {
      exec: (statement: string, ...bindings: Array<string | number>) => {
        let rows: Array<{ cache_json: string; expires_at: number }> = [];
        if (statement.includes('SELECT cache_json, expires_at')) {
          const cached = cache.get(String(bindings[0]));
          rows = cached ? [cached] : [];
        } else if (statement.includes('INSERT INTO realtime_cache')) {
          cache.set(String(bindings[0]), {
            cache_json: String(bindings[1]),
            expires_at: Number(bindings[2]),
          });
        } else if (statement.includes("cache_key LIKE 'block:%'")) {
          for (const key of cache.keys()) {
            if (key.startsWith('block:')) cache.delete(key);
          }
        } else if (statement.includes('DELETE FROM realtime_cache WHERE expires_at')) {
          for (const [key, value] of cache) {
            if (value.expires_at <= Number(bindings[0])) cache.delete(key);
          }
        }
        return { toArray: () => rows };
      },
    };
    const sent: string[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        userId: 'peer-123',
        tokenVersion: 0,
        deviceId: 'device-123',
        connectedAt: Date.now(),
        protocolVersion: 2,
        handshakeComplete: true,
        lastAcknowledgedSequence: 0,
        rateWindowStartedAt: Date.now(),
        rateMessageCount: 0,
      }),
      send: (message: string) => sent.push(message),
    };
    const hub = new ConversationHub(
      makeDurableObjectState({
        storage: { sql },
        getWebSockets: () => [socket],
      }),
      {
        DB: {
          prepare: () => ({
            bind: () => ({
              all: async () => {
                blockReads += 1;
                return { success: true, results: [] };
              },
            }),
          }),
        } as unknown as D1Database,
        JWT_SECRET: jwtSecret,
      },
    );
    const sendPresence = () => hub.fetch(new Request(
      'https://conversation-hub/api/conversations/events',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Mboa-Inbox-Forwarded': '1',
        },
        body: JSON.stringify({
          type: 'presence',
          data: { userId: 'actor-123', online: true },
        }),
      },
    ));

    await sendPresence();
    await sendPresence();
    expect(blockReads).toBe(1);
    expect(sent).toHaveLength(2);

    await hub.fetch(new Request(
      'https://conversation-hub/api/conversations/cache/invalidate-blocks',
      { method: 'POST' },
    ));
    await sendPresence();
    expect(blockReads).toBe(2);
  });

  it('closes sockets for a member immediately after access is revoked', async () => {
    const revokedSocket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        userId: 'member-123',
        tokenVersion: 0,
        deviceId: 'device-123',
        conversationId: 'conversation-123',
        connectedAt: Date.now(),
        protocolVersion: 2 as const,
        handshakeComplete: true,
        lastAcknowledgedSequence: 0,
        rateWindowStartedAt: Date.now(),
        rateMessageCount: 0,
      }),
      serializeAttachment: vi.fn(),
      close: vi.fn(),
    };
    const otherSocket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        userId: 'member-456',
        tokenVersion: 0,
        deviceId: 'device-456',
        conversationId: 'conversation-123',
        connectedAt: Date.now(),
        protocolVersion: 2 as const,
        handshakeComplete: true,
        lastAcknowledgedSequence: 0,
        rateWindowStartedAt: Date.now(),
        rateMessageCount: 0,
      }),
      close: vi.fn(),
    };
    const hub = new ConversationHub(makeDurableObjectState({
      getWebSockets: (tag: string) => tag === 'conversation:conversation-123'
        ? [revokedSocket, otherSocket]
        : [],
    }), {
      DB: {} as D1Database,
      JWT_SECRET: jwtSecret,
    });

    const response = await hub.fetch(new Request(
      'https://conversation-hub/api/conversations/revoke-member',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'conversation-123', userId: 'member-123' }),
      },
    ));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ closedSockets: 1 });
    expect(revokedSocket.close).toHaveBeenCalledWith(4003, 'Conversation access revoked');
    expect(otherSocket.close).not.toHaveBeenCalled();
  });

  it('broadcasts only to sockets for the target conversation', async () => {
    const delivered: string[] = [];
    const sockets = [
      {
        readyState: WebSocket.OPEN,
        deserializeAttachment: () => ({
          userId: 'member-123',
          tokenVersion: 0,
          deviceId: 'device-123',
          conversationId: 'conversation-123',
          connectedAt: Date.now(),
          protocolVersion: 1,
          handshakeComplete: true,
          lastAcknowledgedSequence: 0,
          rateWindowStartedAt: Date.now(),
          rateMessageCount: 0,
        }),
        send: (event: string) => delivered.push(`room:${event}`),
      },
      {
        readyState: WebSocket.OPEN,
        deserializeAttachment: () => ({
          userId: 'member-123',
          tokenVersion: 0,
          deviceId: 'device-456',
          connectedAt: Date.now(),
          protocolVersion: 1,
          handshakeComplete: true,
          lastAcknowledgedSequence: 0,
          rateWindowStartedAt: Date.now(),
          rateMessageCount: 0,
        }),
        send: (event: string) => delivered.push(`inbox:${event}`),
      },
      {
        readyState: WebSocket.OPEN,
        deserializeAttachment: () => ({
          userId: 'member-456',
          tokenVersion: 0,
          deviceId: 'device-789',
          conversationId: 'other-conversation',
          connectedAt: Date.now(),
          protocolVersion: 1,
          handshakeComplete: true,
          lastAcknowledgedSequence: 0,
          rateWindowStartedAt: Date.now(),
          rateMessageCount: 0,
        }),
        send: (event: string) => delivered.push(`other:${event}`),
      },
    ] as unknown as WebSocket[];
    const db = {
      prepare: () => ({
        bind: () => ({
          all: async () => ({ success: true, results: [] }),
        }),
      }),
    };
    const hub = new ConversationHub(
      makeDurableObjectState({ getWebSockets: () => sockets }),
      { DB: db as unknown as D1Database, JWT_SECRET: jwtSecret },
    );
    const response = await hub.fetch(new Request(
      'https://worker.test/api/conversations/events',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'typing',
          data: { userId: 'member-456', isTyping: true, conversationId: 'conversation-123' },
        }),
      },
    ));

    expect(response.status).toBe(204);
    expect(delivered).toHaveLength(2);
    expect(delivered.every((event) => event.includes('"conversationId":"conversation-123"'))).toBe(true);
  });

  it('returns conversation messages in chronological order for a participant', async () => {
    const { db, statements } = makeConversationDb(true);
    const token = await createAccessToken('member-123', jwtSecret);
    const response = await app.request(
      '/api/conversations/conversation-123/messages?limit=1',
      {
        headers: { Authorization: `Bearer ${token}` },
      },
      {
        DB: db,
        JWT_SECRET: jwtSecret,
        CONVERSATIONS: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: async () => new Response(null, { status: 204 }) }),
        } as unknown as DurableObjectNamespace,
      },
    );

    expect(response.status).toBe(200);
    expect(statements.some((statement) =>
      statement.includes('ORDER BY m.created_at DESC, m.id DESC'))).toBe(true);
    expect(await response.json()).toEqual({
      data: {
        messages: [
          {
            id: 'message-new',
            conversationId: 'conversation-123',
            seq: 2,
            senderId: 'member-123',
            text: 'Second message',
            createdAt: '2026-10-06T10:02:00.000Z',
            status: 'sent',
            replyTo: null,
            storyPreview: null,
            sharedPostId: null,
            reactions: [],
          },
        ],
        nextBefore: 'message-new',
      },
    });
  });

  describe('conversation inbox API', () => {
    it('loads an ordered cursor page with one database query', async () => {
      const conversations = ['conversation-3', 'conversation-2', 'conversation-1'].map((id, index) => ({
        id,
        type: 'direct',
        title: `Contact ${index}`,
        updated_at: `2026-10-06T10:0${3 - index}:00.000Z`,
        peer_user_id: `peer-${index}`,
        last_message: 'Salut',
        last_message_at: '2026-10-06T10:03:00.000Z',
        last_message_sender_id: `peer-${index}`,
        my_role: 'member',
        member_count: 2,
        unread_count: index,
        is_pinned: index === 0 ? 1 : 0,
        is_muted: 0,
        peer_avatar_url: null,
      }));
      const { db, statements } = makeConversationListDb(conversations);
      const token = await createAccessToken('member-123', jwtSecret);
      const response = await app.request(
        '/api/conversations?limit=2',
        { headers: { Authorization: `Bearer ${token}` } },
        {
          DB: db,
          JWT_SECRET: jwtSecret,
          CONVERSATIONS: {} as DurableObjectNamespace,
        },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        data: {
          conversations: [
            { id: 'conversation-3', unreadCount: 0, isPinned: true, isMuted: false },
            { id: 'conversation-2', unreadCount: 1, isPinned: false },
          ],
          nextCursor: 'conversation-2',
        },
      });
      expect(statements).toHaveLength(1);
      expect(statements[0]).toContain('ORDER BY');
      expect(statements[0]).toContain('CASE WHEN ? = 0 THEN mine.pinned END DESC');
      expect(statements[0]).toContain('cursor_conversation');
      expect(statements[0]).toContain('visible_new_message.seq > mine.cleared_before_seq');
    });

    it('rejects invalid conversation page sizes', async () => {
      const { db, statements } = makeConversationListDb([]);
      const token = await createAccessToken('member-123', jwtSecret);
      const response = await app.request(
        '/api/conversations?limit=101',
        { headers: { Authorization: `Bearer ${token}` } },
        {
          DB: db,
          JWT_SECRET: jwtSecret,
          CONVERSATIONS: {} as DurableObjectNamespace,
        },
      );

      expect(response.status).toBe(400);
      expect(statements).toHaveLength(0);
    });

    it('loads and updates the account preference for archived conversations', async () => {
      const statements: string[] = [];
      const bindings: unknown[][] = [];
      const db = {
        prepare: (sql: string) => {
          if (!sql.includes('SELECT token_version, role, deleted_at FROM users')) statements.push(sql);
          return {
            bind: (...values: unknown[]) => {
              if (!sql.includes('SELECT token_version, role, deleted_at FROM users')) bindings.push(values);
              return {
                first: async () => sql.includes('SELECT token_version, role, deleted_at FROM users')
                  ? { token_version: 0, role: 'user', deleted_at: null }
                  : { keep_archived: 1 },
                run: async () => ({
                  success: true,
                  results: [],
                  meta: {
                    duration: 0,
                    size_after: 0,
                    rows_read: 0,
                    rows_written: 1,
                    last_row_id: 0,
                    changed_db: true,
                    changes: sql.includes('UPDATE users SET keep_archived') ? 4 : 1,
                  },
                }),
              };
            },
          };
        },
      } as unknown as D1Database;
      const token = await createAccessToken('member-123', jwtSecret);
      const environment = {
        DB: db,
        JWT_SECRET: jwtSecret,
        CONVERSATIONS: {} as DurableObjectNamespace,
      };

      const getResponse = await app.request(
        '/api/conversations/preferences',
        { headers: { Authorization: ['Bearer', token].join(' ') } },
        environment,
      );
      expect(getResponse.status).toBe(200);
      expect(await getResponse.json()).toEqual({ data: { keepArchived: true } });

      const patchResponse = await app.request(
        '/api/conversations/preferences',
        {
          method: 'PATCH',
          headers: {
            Authorization: ['Bearer', token].join(' '),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ keepArchived: false }),
        },
        environment,
      );
      expect(patchResponse.status).toBe(200);
      expect(await patchResponse.json()).toEqual({ data: { keepArchived: false } });
      expect(statements.some((statement) => statement.includes('SELECT keep_archived FROM users'))).toBe(true);
      expect(bindings.some((values) => values[0] === 0 && values[1] === 'member-123')).toBe(true);
    });

    it('persists read and pin actions on the current participant', async () => {
      const { db, statements } = makeConversationWriteDb(1);
      const token = await createAccessToken('member-123', jwtSecret);
      const response = await app.request(
        '/api/conversations/conversation-123/settings',
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'read' }),
        },
        {
          DB: db,
          JWT_SECRET: jwtSecret,
          CONVERSATIONS: {} as DurableObjectNamespace,
        },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: { conversationId: 'conversation-123', action: 'read' },
      });
      expect(statements).toHaveLength(1);
      expect(statements[0]).toContain('last_read_at');
      expect(statements[0]).toContain('UPDATE participants');
    });

    it('hides a conversation for the current user without removing membership', async () => {
      const statements: string[] = [];
      const db = {
        prepare: (sql: string) => {
          if (!sql.includes('SELECT token_version, role, deleted_at FROM users')) statements.push(sql);
          return {
            bind: () => ({
              first: async () => {
                if (sql.includes('SELECT token_version, role, deleted_at FROM users')) return { token_version: 0, role: 'user', deleted_at: null };
                if (sql.includes('SELECT 1 FROM participants WHERE conversation_id = ?')) {
                  return { allowed: 1 };
                }
                if (sql.includes('SELECT cleared_before_seq FROM participants')) {
                  return { cleared_before_seq: 3 };
                }
                if (sql.includes('SELECT COALESCE(MAX(seq), 0) AS latest_seq')) {
                  return { latest_seq: 7 };
                }
                if (sql.includes('SELECT archived, pinned, pinned_at')) {
                  return {
                    archived: 0,
                    pinned: 0,
                    pinned_at: null,
                    muted_until: null,
                    deleted_at: '2026-11-08T00:00:00.000Z',
                    cleared_before_seq: 7,
                  };
                }
                return null;
              },
              run: async () => ({
                success: true,
                results: [],
                meta: { duration: 0, size_after: 0, rows_read: 0, rows_written: 1, last_row_id: 0, changed_db: true, changes: 1 },
              }),
            }),
          };
        },
      } as unknown as D1Database;
      const token = await createAccessToken('member-123', jwtSecret);
      const response = await app.request(
        '/api/conversations/conversation-123',
        { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
        {
          DB: db,
          JWT_SECRET: jwtSecret,
          CONVERSATIONS: {
            idFromName: (name: string) => name,
            get: () => ({ fetch: async () => new Response(null, { status: 204 }) }),
          } as unknown as DurableObjectNamespace,
        },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: {
          conversationId: 'conversation-123',
          deleted: true,
          state: {
            archived: false,
            pinned: false,
            pinnedAt: null,
            mutedUntil: null,
            deletedAt: '2026-11-08T00:00:00.000Z',
            clearedBeforeSeq: 7,
          },
        },
      });
      expect(statements.some((statement) => statement.includes('UPDATE participants'))).toBe(true);
      expect(statements.some((statement) => statement.includes('cleared_before_seq'))).toBe(true);
      expect(statements.some((statement) => statement.includes('SELECT COALESCE(MAX(seq), 0) AS latest_seq'))).toBe(true);
      expect(statements.some((statement) => statement.includes('DELETE FROM participants'))).toBe(false);
    });

    it('clears messages by creating personal suppressions and marking the conversation read', async () => {
      const statements: string[] = [];
      const makeResult = (changes: number) => ({
        success: true,
        results: [],
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: 0,
          rows_written: changes,
          last_row_id: 0,
          changed_db: changes > 0,
          changes,
        },
      });
      const db = {
        prepare: (sql: string) => {
          if (!sql.includes('SELECT token_version, role, deleted_at FROM users')) statements.push(sql);
          return {
            bind: () => ({
              first: async () => sql.includes('SELECT token_version, role, deleted_at FROM users')
                ? { token_version: 0, role: 'user', deleted_at: null }
                : { allowed: 1 },
              run: async () => makeResult(1),
            }),
          };
        },
        batch: async (prepared: unknown[]) => prepared.map((_, index) => makeResult(index === 0 ? 3 : 1)),
      } as unknown as D1Database;
      const token = await createAccessToken('member-123', jwtSecret);
      const response = await app.request(
        '/api/conversations/conversation-123/clear',
        { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
        { DB: db, JWT_SECRET: jwtSecret, CONVERSATIONS: {} as DurableObjectNamespace },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: { conversationId: 'conversation-123', cleared: true, suppressedCount: 3 },
      });
      expect(statements.some((sql) => sql.includes('INSERT OR IGNORE INTO message_suppressions'))).toBe(true);
      expect(statements.some((sql) => sql.includes('UPDATE participants SET last_read_at'))).toBe(true);
    });
  });

  it('does not expose messages to people who are not conversation participants', async () => {
    const { db } = makeConversationDb(false);
    const token = await createAccessToken('intruder-456', jwtSecret);
    const response = await app.request(
      '/api/conversations/conversation-123/messages',
      {
        headers: { Authorization: `Bearer ${token}` },
      },
      {
        DB: db,
        JWT_SECRET: jwtSecret,
        CONVERSATIONS: {} as DurableObjectNamespace,
      },
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: {
        code: 'CONVERSATION_NOT_FOUND',
        message: 'Cette discussion est introuvable.',
      },
    });
  });

  describe('conversation messaging API', () => {
    it('includes a visible story preview in a reply and broadcasts it', async () => {
      const { db, namespace, events } = makeMessageDb(true);
      const token = await createAccessToken('member-123', jwtSecret);
      const response = await app.request(
        '/api/conversations/conversation-123/messages',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            clientMessageId: '02ec7482-cc15-4ace-85c2-6bb18c130c01',
            text: 'Coucou !',
            storyId: 'story-123',
          }),
        },
        { DB: db, JWT_SECRET: jwtSecret, CONVERSATIONS: namespace },
        { waitUntil: () => {} } as unknown as ExecutionContext,
      );

      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        data: {
          message: {
            storyPreview: {
              id: 'story-123',
              type: 'photo',
              text: null,
              caption: 'Coucou !',
            },
          },
        },
      });
      expect(events[0]).toMatchObject({
        type: 'message',
        data: { storyPreview: { id: 'story-123', type: 'photo' } },
      });
    });

    it('rejects a reply when the referenced story is not visible to the sender', async () => {
      const { db, namespace, statements } = makeMessageDb();
      const token = await createAccessToken('member-123', jwtSecret);
      const response = await app.request(
        '/api/conversations/conversation-123/messages',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            clientMessageId: '02ec7482-cc15-4ace-85c2-6bb18c130c01',
            text: 'Coucou !',
            storyId: 'story-private',
          }),
        },
        { DB: db, JWT_SECRET: jwtSecret, CONVERSATIONS: namespace },
      );

      expect(response.status).toBe(404);
      expect(statements.some((sql) => sql.includes('INSERT INTO messages'))).toBe(false);
    });

    it('persists a member message once and broadcasts its idempotency key', async () => {
      const { db, namespace, events, statements } = makeMessageDb();
      const token = await createAccessToken('member-123', jwtSecret);
      const clientMessageId = '02ec7482-cc15-4ace-85c2-6bb18c130c01';
      const response = await app.request(
        '/api/conversations/conversation-123/messages',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ clientMessageId, text: 'Bonjour' }),
        },
        { DB: db, JWT_SECRET: jwtSecret, CONVERSATIONS: namespace },
        { waitUntil: () => {} } as unknown as ExecutionContext,
      );

      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        data: { message: { id: 'message-saved', text: 'Bonjour', status: 'sent' } },
      });
      expect(statements.some((sql) => sql.includes('client_message_id'))).toBe(true);
      expect(events).toEqual([{
        type: 'message',
        data: expect.objectContaining({
          conversationId: 'conversation-123',
          clientMessageId,
          text: 'Bonjour',
        }),
      }]);
    });

    it('does not enqueue another push when an idempotent HTTP send is replayed', async () => {
      const { db, namespace, queuedPushes } = makeMessageDb();
      const token = await createAccessToken('member-123', jwtSecret);
      const clientMessageId = '02ec7482-cc15-4ace-85c2-6bb18c130c01';
      const pending: Promise<unknown>[] = [];
      const executionContext = {
        waitUntil: (promise: Promise<unknown>) => pending.push(promise),
      } as unknown as ExecutionContext;
      const request = () => app.request(
        '/api/conversations/conversation-123/messages',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ clientMessageId, text: 'Bonjour' }),
        },
        { DB: db, JWT_SECRET: jwtSecret, CONVERSATIONS: namespace },
        executionContext,
      );

      expect((await request()).status).toBe(201);
      expect((await request()).status).toBe(201);
      await Promise.all(pending);
      expect(queuedPushes).toHaveLength(1);
    });

    it('restores a deleted participant when a new message arrives without clearing their history threshold', async () => {
      const { db, namespace, events } = makeMessageDb(false, [{
        user_id: 'member-456',
        deleted_at: '2026-10-07T09:00:00.000Z',
        hidden_at: null,
        archived: 0,
      }]);
      const token = await createAccessToken('member-123', jwtSecret);
      const response = await app.request(
        '/api/conversations/conversation-123/messages',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            clientMessageId: '02ec7482-cc15-4ace-85c2-6bb18c130c01',
            text: 'Après suppression',
          }),
        },
        { DB: db, JWT_SECRET: jwtSecret, CONVERSATIONS: namespace },
        { waitUntil: () => {} } as unknown as ExecutionContext,
      );

      expect(response.status).toBe(201);
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'conversation_restored',
          data: expect.objectContaining({
            conversationId: 'conversation-123',
            clearedBeforeSeq: 1,
          }),
        }),
        expect.objectContaining({ type: 'message' }),
      ]));
    });

    it('rejects messages from non-members before writing to D1', async () => {
      const db = {
        prepare: (sql: string) => ({
          bind: () => ({
            first: async () => sql.includes('SELECT token_version, role, deleted_at FROM users')
              ? { token_version: 0, role: 'user', deleted_at: null }
              : null,
          }),
        }),
        batch: async () => {
          throw new Error('Non-members must not write messages.');
        },
      } as unknown as D1Database;
      const token = await createAccessToken('intruder-456', jwtSecret);
      const response = await app.request(
        '/api/conversations/conversation-123/messages',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            clientMessageId: '02ec7482-cc15-4ace-85c2-6bb18c130c01',
            text: 'Bonjour',
          }),
        },
        { DB: db, JWT_SECRET: jwtSecret, CONVERSATIONS: {} as DurableObjectNamespace },
      );

      expect(response.status).toBe(404);
    });

    it('records a read cursor through the conversation Durable Object', async () => {
      const { db, namespace, events, statements } = makeMessageDb();
      const token = await createAccessToken('member-123', jwtSecret);
      const response = await app.request(
        '/api/conversations/conversation-123/messages/read',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ throughMessageId: 'message-saved' }),
        },
        { DB: db, JWT_SECRET: jwtSecret, CONVERSATIONS: namespace },
      );

      expect(response.status).toBe(200);
      expect(events).toEqual([expect.objectContaining({
        conversationId: 'conversation-123',
        throughMessageId: 'message-saved',
        userId: 'member-123',
        status: 'read',
      })]);
      expect(statements).toHaveLength(0);
    });

    it('stores an emoji reaction after checking conversation membership', async () => {
      const { db, namespace, events } = makeMessageDb();
      const token = await createAccessToken('member-123', jwtSecret);
      const response = await app.request(
        '/api/conversations/conversation-123/messages/message-saved/reactions',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ emoji: '❤️' }),
        },
        { DB: db, JWT_SECRET: jwtSecret, CONVERSATIONS: namespace },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: { messageId: 'message-saved', reactions: [] },
      });
      expect(events).toContainEqual({
        type: 'reaction',
        data: {
          conversationId: 'conversation-123',
          messageId: 'message-saved',
          userId: 'member-123',
          emoji: '❤️',
        },
      });
    });
  });
});
