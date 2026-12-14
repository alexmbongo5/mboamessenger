import { z } from 'zod';
import type { Bindings } from '../env';
import { verifyUserSessionClaims } from '../lib/session';
import { hasBlockRelationFromDatabase } from '../lib/blocks';
import { parseStoredMessageMedia } from '../lib/media-response';
import { sendMessagePushNotifications } from '../lib/push-notifications';

const messageMediaJsonSql = `(
  SELECT COALESCE(json_group_array(json_object(
    'id', media.id, 'type', media.type, 'mimeType', media.mime_type,
    'size', media.size, 'width', media.width, 'height', media.height,
    'durationSeconds', media.duration_seconds, 'waveform', media.waveform,
    'fileName', media.file_name, 'caption', media.caption,
    'sortOrder', media.sort_order, 'thumbAvailable', media.thumb_key IS NOT NULL
  )), '[]')
  FROM media WHERE media.message_id = m.id
) AS media_json`;

const messageSchema = z.object({
  type: z.literal('message'),
  text: z.string().trim().min(1).max(4000),
  clientMessageId: z.string().uuid().optional(),
});

const clientSocketMessageSchema = z.discriminatedUnion('type', [
  messageSchema,
  z.object({
    type: z.literal('send_message'),
    conversationId: z.string().min(1).max(100),
    clientMessageId: z.string().uuid(),
    text: z.string().trim().min(1).max(4000),
  }),
  z.object({
    type: z.literal('receipt'),
    conversationId: z.string().min(1).max(100),
    throughMessageId: z.string().min(1).max(100),
    throughSeq: z.number().int().positive().safe(),
    status: z.enum(['delivered', 'read']),
    source: z.enum(['websocket', 'resync']).optional(),
  }),
  z.object({
    type: z.literal('typing'),
    isTyping: z.boolean(),
    conversationId: z.string().min(1).max(100).optional(),
  }),
  z.object({
    type: z.literal('hello'),
    protocolVersion: z.literal(2),
    deviceId: z.string().uuid(),
    connectionId: z.string().uuid().optional(),
    lastCursor: z.number().int().nonnegative().safe(),
  }),
  z.object({
    type: z.literal('ack'),
    protocolVersion: z.literal(2),
    eventId: z.string().min(1).max(200),
    sequence: z.number().int().positive().safe(),
  }),
  z.object({ type: z.literal('ping'), protocolVersion: z.literal(2) }),
]);

type SocketAttachment = {
  userId: string;
  tokenVersion: number;
  deviceId: string;
  connectedAt: number;
  protocolVersion: 1 | 2;
  handshakeComplete: boolean;
  lastAcknowledgedSequence: number;
  rateWindowStartedAt: number;
  rateMessageCount: number;
  connectionId?: string;
  clientConnectionId?: string;
  closeInitiator?: string;
  conversationId?: string;
};

type PersistedTextMessage = {
  message: {
    id: string;
    conversationId: string;
    seq: number;
    senderId: string;
    text: string;
    createdAt: string;
    status: 'sent';
    replyTo: null;
    clientMessageId: string;
  };
  blocked: boolean;
  inserted: boolean;
  restoreCandidates: Array<{ user_id: string; was_deleted: number }>;
  timings: {
    validationMs: number;
    writeMs: number;
    recordReadMs: number;
  };
};

class RealtimeMessageError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'RealtimeMessageError';
  }
}

const inboxEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message'),
    data: z.object({
      id: z.string(),
      conversationId: z.string(),
      seq: z.number().int().nonnegative().safe(),
      senderId: z.string(),
      text: z.string(),
      type: z.enum(['text', 'audio', 'image', 'video', 'document', 'album']).optional(),
      media: z.array(z.object({
        id: z.string(),
        type: z.enum(['image', 'video', 'audio', 'document']),
        mimeType: z.string(),
        size: z.number(),
        width: z.number().nullable(),
        height: z.number().nullable(),
        durationSeconds: z.number().nullable(),
        waveform: z.array(z.number()).nullable(),
        fileName: z.string().nullable(),
        caption: z.string().nullable(),
        sortOrder: z.number(),
        thumbAvailable: z.boolean(),
      })).optional(),
      createdAt: z.string(),
      clientMessageId: z.string().optional(),
      replyTo: z.object({ id: z.string(), text: z.string(), senderId: z.string() }).nullable().optional(),
      storyPreview: z.object({
        id: z.string(),
        type: z.enum(['photo', 'video', 'text']),
        text: z.string().nullable(),
        caption: z.string().nullable(),
        backgroundColor: z.string().nullable(),
      }).nullable().optional(),
      sharedPostId: z.string().nullable().optional(),
      status: z.enum(['sent', 'delivered', 'read']).optional(),
      listened: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('message_status'),
    data: z.object({
      conversationId: z.string().min(1),
      messageId: z.string().min(1),
      clientMessageId: z.string().uuid(),
      status: z.literal('failed'),
    }),
  }),
  z.object({
    type: z.literal('presence'),
    data: z.object({
      userId: z.string(),
      online: z.boolean(),
      lastSeenAt: z.string().nullable().optional(),
      conversationId: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('typing'),
    data: z.object({
      userId: z.string(),
      isTyping: z.boolean(),
      conversationId: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('receipt'),
    data: z.object({
      conversationId: z.string(),
      userId: z.string(),
      throughMessageId: z.string(),
      status: z.enum(['delivered', 'read']),
      deliveredSeq: z.number().int().nonnegative().safe().optional(),
      readSeq: z.number().int().nonnegative().safe().optional(),
    }),
  }),
  z.object({
    type: z.literal('message_deleted'),
    data: z.object({
      conversationId: z.string(),
      messageId: z.string(),
      messageIds: z.array(z.string()).min(1).max(100).optional(),
      userId: z.string(),
      scope: z.enum(['me', 'all']),
      targetUserId: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('reaction'),
    data: z.object({
      conversationId: z.string(),
      messageId: z.string(),
      userId: z.string(),
      emoji: z.enum(['❤️', '😂', '👍', '🙏', '😮', '😢']),
    }),
  }),
  z.object({
    type: z.literal('listened'),
    data: z.object({
      conversationId: z.string(),
      messageId: z.string(),
      userId: z.string(),
    }),
  }),
  z.object({
    type: z.literal('group_updated'),
    data: z.object({
      conversationId: z.string(),
      avatarKey: z.string().uuid().nullable(),
      avatarUrl: z.string().url().nullable(),
      avatarVersion: z.number().int().nonnegative(),
      actorId: z.string(),
      actorName: z.string(),
      action: z.enum(['changed', 'removed']),
      systemMessage: z.string(),
      createdAt: z.string(),
    }),
  }),
  z.object({
    type: z.literal('blocks_updated'),
    data: z.object({
      userId: z.string().min(1),
      blockedUserId: z.string().min(1),
      action: z.enum(['blocked', 'unblocked']),
    }),
  }),
  z.object({
    type: z.literal('story_feed_changed'),
    data: z.object({}),
  }),
  z.object({
    type: z.enum(['conversation_state_changed', 'conversation_restored']),
    data: z.object({
      conversationId: z.string().min(1).max(100),
      archived: z.boolean(),
      pinned: z.boolean(),
      pinnedAt: z.string().nullable().default(null),
      mutedUntil: z.number().int().nonnegative().safe().nullable(),
      deletedAt: z.string().nullable(),
      clearedBeforeSeq: z.number().int().nonnegative().safe(),
    }),
  }),
]);

const inboxEventEnvelopeSchema = inboxEventSchema.and(z.object({
  eventId: z.string().min(1).max(200).optional(),
  sequence: z.number().int().positive().safe().optional(),
  protocolVersion: z.literal(2).optional(),
}));
const inboxEventBatchSchema = z.object({
  events: z.array(inboxEventEnvelopeSchema).min(1).max(500).refine(
    (events) => events.every((event) =>
      event.type === 'conversation_state_changed' || event.type === 'conversation_restored',
    ),
  ),
});
type InboxEvent = z.infer<typeof inboxEventEnvelopeSchema>;

function isSocketAttachment(value: unknown): value is SocketAttachment {
  return (
    typeof value === 'object' &&
    value !== null &&
    'userId' in value &&
    typeof value.userId === 'string' &&
    'tokenVersion' in value &&
    typeof value.tokenVersion === 'number' &&
    'deviceId' in value &&
    typeof value.deviceId === 'string' &&
    'protocolVersion' in value &&
    (value.protocolVersion === 1 || value.protocolVersion === 2) &&
    'handshakeComplete' in value &&
    typeof value.handshakeComplete === 'boolean'
  );
}

function getTokenFromProtocols(request: Request): string | null {
  const protocols = (request.headers.get('Sec-WebSocket-Protocol') ?? '')
    .split(',')
    .map((protocol) => protocol.trim());
  if (!protocols.includes('mboa')) return null;
  const tokenProtocol = protocols.find((protocol) => protocol.startsWith('mboa.jwt.'));
  return tokenProtocol ? tokenProtocol.slice('mboa.jwt.'.length) : null;
}

function isDurableEvent(event: InboxEvent): boolean {
  return !['presence', 'typing'].includes(event.type) &&
    !(event.type === 'message_deleted' && event.data.scope === 'me');
}

export class ConversationHub {
  private flushPromise?: Promise<void>;
  private senderMessageFlushPromise?: Promise<void>;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Bindings,
  ) {
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS realtime_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        event_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS delivery_receipt_rate_limits (
        user_id TEXT PRIMARY KEY,
        window_started_at INTEGER NOT NULL,
        request_count INTEGER NOT NULL
      )
    `);
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS pending_delivery_pushes (
        message_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        message_type TEXT NOT NULL,
        body TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      )
    `);
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS pending_delivery_push_recipients (
        message_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        PRIMARY KEY (message_id, user_id),
        FOREIGN KEY (message_id) REFERENCES pending_delivery_pushes(message_id) ON DELETE CASCADE
      )
    `);
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS realtime_cache (
        cache_key TEXT PRIMARY KEY,
        cache_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS message_sequence_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        last_seq INTEGER NOT NULL,
        direct_peer_id TEXT,
        direct_peer_blocked INTEGER
      )
    `);
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS pending_messages (
        client_message_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        message_id TEXT NOT NULL UNIQUE,
        sender_id TEXT NOT NULL,
        body TEXT NOT NULL,
        seq INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        blocked_peer_id TEXT,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'persisted')),
        attempts INTEGER NOT NULL DEFAULT 0
      )
    `);
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS sender_message_outbox (
        sender_order INTEGER PRIMARY KEY AUTOINCREMENT,
        client_message_id TEXT NOT NULL UNIQUE,
        conversation_id TEXT NOT NULL,
        message_id TEXT NOT NULL UNIQUE,
        sender_id TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'queued', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0
      )
    `);
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS receipt_messages (
        message_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        sender_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    this.state.storage.sql.exec(
      'CREATE INDEX IF NOT EXISTS receipt_messages_by_sender_seq ON receipt_messages (sender_id, seq)',
    );
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS receipt_cursors (
        user_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        delivered_seq INTEGER NOT NULL DEFAULT 0,
        read_seq INTEGER NOT NULL DEFAULT 0,
        read_at TEXT,
        persisted_delivered_seq INTEGER NOT NULL DEFAULT 0,
        persisted_read_seq INTEGER NOT NULL DEFAULT 0
      )
    `);
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS receipt_aggregate_cursors (
        sender_id TEXT PRIMARY KEY,
        delivered_seq INTEGER NOT NULL DEFAULT 0,
        read_seq INTEGER NOT NULL DEFAULT 0
      )
    `);
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname.endsWith('/warm-message-sequence')) {
      const input = z.object({
        conversationId: z.string().min(1).max(100),
        lastMessageSeq: z.number().int().nonnegative().safe(),
        userId: z.string().min(1).max(100),
        messages: z.array(z.object({
          id: z.string().min(1).max(100),
          seq: z.number().int().positive().safe(),
          senderId: z.string().min(1).max(100),
          createdAt: z.string().min(1).max(40),
        })).max(100).default([]),
      }).safeParse(await request.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      }));
      if (!input.success || url.pathname !== `/api/conversations/${encodeURIComponent(input.data.conversationId)}/warm-message-sequence`) {
        return new Response('Invalid conversation sequence warm-up.', { status: 400 });
      }
      const participants = await this.getConversationRecipients(input.data.conversationId);
      if (participants.length === 0 || !participants.includes(input.data.userId)) {
        return new Response('Conversation not found.', { status: 404 });
      }
      await this.ensureConversationBlockCache(input.data.conversationId);
      const conversation = await this.env.DB.prepare(
        `SELECT peer.user_id
         FROM conversations AS current
         LEFT JOIN participants AS peer
           ON peer.conversation_id = current.id AND peer.user_id != ?
         WHERE current.id = ? AND current.type = 'direct'
         LIMIT 1`,
      ).bind(input.data.userId, input.data.conversationId).first<{ user_id: string | null }>();
      const directPeerId = conversation?.user_id ?? null;
      let directPeerBlocked: number | null = null;
      if (directPeerId) {
        directPeerBlocked = Number(await this.isBlockedPair(input.data.userId, directPeerId));
      }
      this.state.storage.sql.exec(
        `INSERT INTO message_sequence_state (singleton, last_seq, direct_peer_id, direct_peer_blocked)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(singleton) DO UPDATE SET
           last_seq = MAX(message_sequence_state.last_seq, excluded.last_seq),
           direct_peer_id = excluded.direct_peer_id,
           direct_peer_blocked = excluded.direct_peer_blocked`,
        input.data.lastMessageSeq,
        directPeerId,
        directPeerBlocked,
      );
      this.cacheReceiptMessages(input.data.messages);
      return new Response(null, { status: 204 });
    }
    if (request.method === 'POST' && url.pathname.endsWith('/record-receipt')) {
      const input = z.object({
        conversationId: z.string().min(1).max(100),
        userId: z.string().min(1).max(100),
        throughMessageId: z.string().min(1).max(100),
        throughSeq: z.number().int().positive().safe().optional(),
        status: z.enum(['delivered', 'read']),
      }).safeParse(await request.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      }));
      if (!input.success || url.pathname !== `/api/conversations/${encodeURIComponent(input.data.conversationId)}/record-receipt`) {
        return new Response('Invalid message receipt.', { status: 400 });
      }
      const recorded = await this.recordReceiptCursor(input.data);
      return Response.json({ recorded });
    }
    if (request.method === 'POST' && url.pathname.endsWith('/record-signed-receipt')) {
      const input = z.object({
        version: z.literal(1),
        conversationId: z.string().min(1).max(100),
        messageId: z.string().min(1).max(100),
        recipientId: z.string().min(1).max(100),
        sequence: z.number().int().positive().safe(),
        issuedAt: z.number().int().positive().safe(),
        issuedAtMs: z.number().int().positive().safe(),
        expiresAt: z.number().int().positive().safe(),
        channel: z.enum(['android_data', 'ios_extension', 'ios_silent']),
      }).safeParse(await request.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      }));
      if (
        !input.success ||
        url.pathname !== `/api/conversations/${encodeURIComponent(input.data.conversationId)}/record-signed-receipt`
      ) {
        return new Response('Invalid signed message receipt.', { status: 400 });
      }
      if (!this.consumeDeliveryReceiptRateLimit(input.data.recipientId)) {
        return new Response('Receipt rate limit exceeded.', { status: 429 });
      }
      const recorded = await this.recordReceiptCursor({
        conversationId: input.data.conversationId,
        userId: input.data.recipientId,
        throughMessageId: input.data.messageId,
        throughSeq: input.data.sequence,
        status: 'delivered',
        source: input.data.channel,
        issuedAtMs: input.data.issuedAtMs,
      });
      return Response.json({ recorded });
    }
    if (request.method === 'POST' && url.pathname.endsWith('/queue-delivery-push')) {
      const input = z.object({
        conversationId: z.string().min(1).max(100),
        messageId: z.string().min(1).max(100),
        senderId: z.string().min(1).max(100),
        sequence: z.number().int().positive().safe(),
        type: z.string().min(1).max(40),
        text: z.string().max(4000),
      }).safeParse(await request.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      }));
      if (
        !input.success ||
        url.pathname !== `/api/conversations/${encodeURIComponent(input.data.conversationId)}/queue-delivery-push`
      ) {
        return new Response('Invalid delivery push request.', { status: 400 });
      }
      this.queueDeliveryPush(input.data);
      return new Response(null, { status: 202 });
    }
    if (request.method === 'POST' && url.pathname.endsWith('/cache-receipt-messages')) {
      const input = z.object({
        conversationId: z.string().min(1).max(100),
        messages: z.array(z.object({
          id: z.string().min(1).max(100),
          seq: z.number().int().positive().safe(),
          senderId: z.string().min(1).max(100),
          createdAt: z.string().min(1).max(40),
        })).max(100),
      }).safeParse(await request.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      }));
      if (!input.success || url.pathname !== `/api/conversations/${encodeURIComponent(input.data.conversationId)}/cache-receipt-messages`) {
        return new Response('Invalid receipt message cache.', { status: 400 });
      }
      this.cacheReceiptMessages(input.data.messages);
      return new Response(null, { status: 204 });
    }
    if (request.method === 'POST' && url.pathname.endsWith('/reserve-message-sequence')) {
      const input = z.object({ conversationId: z.string().min(1).max(100) })
        .safeParse(await request.json().catch((error: unknown) => {
          if (error instanceof SyntaxError) return null;
          throw error;
        }));
      if (!input.success || url.pathname !== `/api/conversations/${encodeURIComponent(input.data.conversationId)}/reserve-message-sequence`) {
        return new Response('Invalid message sequence request.', { status: 400 });
      }
      try {
        return Response.json({ sequence: await this.reserveMessageSequence(input.data.conversationId) });
      } catch (error) {
        if (error instanceof RealtimeMessageError) {
          return Response.json({ code: error.code, message: error.message }, { status: error.status });
        }
        throw error;
      }
    }
    if (request.method === 'POST' && url.pathname.endsWith('/queue-message')) {
      const input = z.object({
        conversationId: z.string().min(1).max(100),
        senderId: z.string().min(1).max(100),
        clientMessageId: z.string().uuid(),
        messageId: z.string().uuid().optional(),
        createdAt: z.string().datetime().optional(),
        text: z.string().trim().min(1).max(4000),
      }).safeParse(await request.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      }));
      if (!input.success || url.pathname !== `/api/conversations/${encodeURIComponent(input.data.conversationId)}/queue-message`) {
        return new Response('Invalid queued message request.', { status: 400 });
      }
      try {
        const receivedAt = Date.now();
        const writeStartedAt = performance.now();
        const result = await this.queueTextMessage(input.data);
        this.state.waitUntil(this.alarm().catch((error: unknown) => {
          console.error('The durable message flush could not start.', error);
        }));
        const acknowledgedAt = Date.now();
        const timings = {
          validationMs: 0,
          writeMs: performance.now() - writeStartedAt,
          recordReadMs: 0,
        };
        console.info('message_send_timing', {
          clientMessageId: input.data.clientMessageId,
          conversationId: input.data.conversationId,
          serverReceivedAt: receivedAt,
          acknowledgedAt,
          ...timings,
        });
        return Response.json({
          clientMessageId: input.data.clientMessageId,
          message: result.message,
          serverReceivedAt: receivedAt,
          acknowledgedAt,
          timings,
          blocked: result.blocked,
        });
      } catch (error) {
        if (error instanceof RealtimeMessageError) {
          return Response.json({ code: error.code, message: error.message }, { status: error.status });
        }
        throw error;
      }
    }
    if (request.method === 'POST' && url.pathname.endsWith('/send-message')) {
      const input = z.object({
        conversationId: z.string().min(1).max(100),
        senderId: z.string().min(1).max(100),
        clientMessageId: z.string().uuid(),
        text: z.string().trim().min(1).max(4000),
      }).safeParse(await request.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      }));
      if (!input.success) return new Response('Invalid message request.', { status: 400 });
      if (url.pathname !== `/api/conversations/${encodeURIComponent(input.data.conversationId)}/send-message`) {
        return new Response('Conversation route mismatch.', { status: 400 });
      }
      const serverReceivedAt = Date.now();
      try {
        const persisted = await this.persistTextMessage(
          input.data.senderId,
          input.data.conversationId,
          input.data.clientMessageId,
          input.data.text,
        );
        if (!persisted.blocked) {
          this.state.waitUntil(this.deliverPersistedTextMessage(
            persisted,
            input.data.conversationId,
          ).catch((error: unknown) => {
            console.error('The message was saved, but delivery is pending.', error);
          }));
        }
        const acknowledgedAt = Date.now();
        console.info('message_send_timing', {
          clientMessageId: input.data.clientMessageId,
          conversationId: input.data.conversationId,
          serverReceivedAt,
          acknowledgedAt,
          validationMs: persisted.timings.validationMs,
          writeMs: persisted.timings.writeMs,
          recordReadMs: persisted.timings.recordReadMs,
        });
        return Response.json({
          message: persisted.message,
          serverReceivedAt,
          acknowledgedAt,
          timings: persisted.timings,
        });
      } catch (error) {
        if (error instanceof RealtimeMessageError) {
          return Response.json({ code: error.code, message: error.message }, { status: error.status });
        }
        console.error('Failed to persist a conversation message.', error);
        return Response.json({
          code: 'MESSAGE_NOT_SAVED',
          message: 'Le message n’a pas pu être envoyé. Réessaie.',
        }, { status: 503 });
      }
    }
    if (request.method === 'GET' && url.pathname.endsWith('/conversations/presence')) {
      const online = this.state.getWebSockets().some((socket) => {
        const attachment = socket.deserializeAttachment();
        return socket.readyState === WebSocket.OPEN
          && isSocketAttachment(attachment)
          && !attachment.conversationId;
      });
      const lastSeenAt = await this.getLastSeenAt();
      return Response.json({ online, lastSeenAt });
    }
    if (request.method === 'POST' && url.pathname.endsWith('/conversations/cache/invalidate-contacts')) {
      this.state.storage.sql.exec('DELETE FROM realtime_cache WHERE cache_key = ?', 'contacts');
      return new Response(null, { status: 204 });
    }
    if (request.method === 'POST' && url.pathname.endsWith('/conversations/cache/invalidate-recipients')) {
      this.state.storage.sql.exec(
        'DELETE FROM realtime_cache WHERE cache_key IN (?, ?)',
        'recipients',
        'conversation-blocks',
      );
      return new Response(null, { status: 204 });
    }
    if (request.method === 'POST' && url.pathname.endsWith('/conversations/cache/invalidate-blocks')) {
      this.state.storage.sql.exec(
        "DELETE FROM realtime_cache WHERE cache_key LIKE 'block:%' OR cache_key = 'conversation-blocks'",
      );
      return new Response(null, { status: 204 });
    }
    if (request.method === 'POST' && url.pathname.endsWith('/conversations/revoke-user')) {
      const input = z.object({
        userId: z.string().min(1).max(100),
        code: z.union([z.literal(4001), z.literal(4004)]).default(4001),
        reason: z.string().min(1).max(120).default('Session expired'),
      })
        .safeParse(await request.json().catch((error: unknown) => {
          if (error instanceof SyntaxError) return null;
          throw error;
        }));
      if (!input.success) return new Response('Invalid user revocation request.', { status: 400 });
      let closedSockets = 0;
      for (const socket of this.state.getWebSockets(`user:${input.data.userId}`)) {
        const attachment = socket.deserializeAttachment();
        if (
          socket.readyState === WebSocket.OPEN &&
          typeof attachment === 'object' &&
          attachment !== null &&
          'userId' in attachment &&
          attachment.userId === input.data.userId
        ) {
          this.closeSocket(
            socket,
            input.data.code,
            input.data.reason,
            input.data.code === 4004 ? 'account-deleted' : 'session-revoked',
          );
          closedSockets += 1;
        }
      }
      if (input.data.code === 4004) {
        const userId = input.data.userId;
        this.state.storage.sql.exec('DELETE FROM receipt_cursors WHERE user_id = ?', userId);
        this.state.storage.sql.exec('DELETE FROM delivery_receipt_rate_limits WHERE user_id = ?', userId);
        this.state.storage.sql.exec('DELETE FROM receipt_aggregate_cursors WHERE sender_id = ?', userId);
        this.state.storage.sql.exec('DELETE FROM receipt_messages WHERE sender_id = ?', userId);
        this.state.storage.sql.exec('DELETE FROM pending_messages WHERE sender_id = ?', userId);
        this.state.storage.sql.exec('DELETE FROM sender_message_outbox WHERE sender_id = ?', userId);
        this.state.storage.sql.exec(
          'DELETE FROM pending_delivery_push_recipients WHERE user_id = ?',
          userId,
        );
        this.state.storage.sql.exec(
          `DELETE FROM pending_delivery_pushes
           WHERE sender_id = ? OR NOT EXISTS (
             SELECT 1 FROM pending_delivery_push_recipients
             WHERE pending_delivery_push_recipients.message_id = pending_delivery_pushes.message_id
           )`,
          userId,
        );
      }
      return Response.json({ closedSockets });
    }
    if (request.method === 'POST' && url.pathname.endsWith('/conversations/revoke-member')) {
      const input = z.object({
        conversationId: z.string().min(1).max(100),
        userId: z.string().min(1).max(100),
      }).safeParse(await request.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      }));
      if (!input.success) return new Response('Invalid member revocation request.', { status: 400 });
      let closedSockets = 0;
      for (const socket of this.state.getWebSockets(`conversation:${input.data.conversationId}`)) {
        const attachment = socket.deserializeAttachment();
        if (
          socket.readyState === WebSocket.OPEN &&
          typeof attachment === 'object' &&
          attachment !== null &&
          'userId' in attachment &&
          attachment.userId === input.data.userId &&
          'conversationId' in attachment &&
          attachment.conversationId === input.data.conversationId
        ) {
          this.closeSocket(socket, 4003, 'Conversation access revoked', 'membership-revoked');
          closedSockets += 1;
        }
      }
      return Response.json({ closedSockets });
    }
    if (request.method === 'POST' && url.pathname.endsWith('/conversations/events')) {
      const payload: unknown = await request.json();
      const eventBatch = inboxEventBatchSchema.safeParse(payload);
      if (eventBatch.success) {
        const wasForwardedToInbox = request.headers.get('X-Mboa-Inbox-Forwarded') === '1';
        const contactsFiltered = request.headers.get('X-Mboa-Contacts-Filtered') === '1';
        for (const event of eventBatch.data.events) {
          await this.broadcastEvent(event, undefined, !wasForwardedToInbox, contactsFiltered);
        }
        return new Response(null, { status: 204 });
      }
      const event = inboxEventEnvelopeSchema.safeParse(payload);
      if (!event.success) return new Response('Invalid inbox event.', { status: 400 });
      const wasForwardedToInbox = request.headers.get('X-Mboa-Inbox-Forwarded') === '1';
      const contactsFiltered = request.headers.get('X-Mboa-Contacts-Filtered') === '1';
      const eventId = request.headers.get('X-Mboa-Event-ID');
      const acceptedEvent = eventId ? { ...event.data, eventId } : event.data;
      if (event.data.type === 'group_updated') {
        const deliveredTo = await this.broadcastEvent(
          acceptedEvent,
          undefined,
          !wasForwardedToInbox,
          contactsFiltered,
        );
        return Response.json({ onlineUserIds: [...deliveredTo] });
      }
      const deliveredTo = await this.broadcastEvent(
        acceptedEvent,
        undefined,
        !wasForwardedToInbox,
        contactsFiltered,
      );
      if (event.data.type === 'message') {
        return Response.json({ onlineUserIds: [...deliveredTo] });
      }
      return new Response(null, { status: 204 });
    }
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required.', { status: 426 });
    }

    const pathParts = url.pathname.split('/').filter(Boolean);
    const conversationsIndex = pathParts.findIndex((part) => part === 'conversations');
    const conversationId =
      conversationsIndex >= 0 && pathParts[conversationsIndex + 2] === 'socket'
        ? pathParts[conversationsIndex + 1]
        : undefined;
    const isInboxSocket =
      conversationsIndex >= 0 && pathParts[conversationsIndex + 1] === 'socket';
    const protocols = (request.headers.get('Sec-WebSocket-Protocol') ?? '')
      .split(',')
      .map((protocol) => protocol.trim());
    if (!conversationId && !isInboxSocket) {
      return new Response('A valid session and conversation are required.', { status: 401 });
    }

    const isV2 = request.headers.get('X-Mboa-Protocol-Version') === '2'
      && protocols.includes('mboa.v2');
    const deviceId = isV2 ? request.headers.get('X-Mboa-Device-ID') : null;
    const authenticatedUserId = request.headers.get('X-Mboa-Authenticated-User');
    const rawTokenVersion = request.headers.get('X-Mboa-Token-Version');
    const authenticatedTokenVersion = rawTokenVersion && /^\d+$/.test(rawTokenVersion)
      ? Number(rawTokenVersion)
      : null;
    if (
      isV2 &&
      (
        !deviceId ||
        !/^[0-9a-f-]{36}$/i.test(deviceId) ||
        !authenticatedUserId ||
        authenticatedTokenVersion === null
      )
    ) {
      return new Response('A valid WebSocket ticket is required.', { status: 401 });
    }
    const token = isV2 ? null : getTokenFromProtocols(request);
    const session = token
      ? await verifyUserSessionClaims(token, this.env.JWT_SECRET, this.env.DB)
      : null;
    const userId = authenticatedUserId ?? session?.userId ?? null;
    const tokenVersion = authenticatedTokenVersion ?? session?.tokenVersion ?? null;
    if (!protocols.includes('mboa') && !isV2 || !userId) {
      return new Response('Session expired.', { status: 401 });
    }
    if (tokenVersion === null) return new Response('Session expired.', { status: 401 });
    const currentUser = await this.env.DB.prepare(
      'SELECT token_version FROM users WHERE id = ? LIMIT 1',
    ).bind(userId).first<{ token_version: number }>();
    if (!currentUser || currentUser.token_version !== tokenVersion) {
      return new Response('Session expired.', { status: 401 });
    }

    if (conversationId) {
      const participant = await this.env.DB.prepare(
        'SELECT 1 FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1',
      )
        .bind(conversationId, userId)
        .first();
      if (!participant) return new Response('Conversation not found.', { status: 404 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const wasUserOnline = !conversationId && this.state.getWebSockets(`user:${userId}`).some((socket) => {
      const existing = socket.deserializeAttachment();
      return socket.readyState === WebSocket.OPEN
        && isSocketAttachment(existing)
        && existing.userId === userId
        && !existing.conversationId;
    });
    const activeDeviceSockets = this.state.getWebSockets(`device:${deviceId ?? ''}`);
    for (const existingSocket of activeDeviceSockets) {
      const existing = existingSocket.deserializeAttachment();
      if (
        existingSocket.readyState === WebSocket.OPEN &&
        isSocketAttachment(existing) &&
        existing.userId === userId &&
        existing.conversationId === conversationId
      ) {
        this.closeSocket(existingSocket, 4002, 'Replaced by a newer device connection', 'same-device-replaced');
      }
    }
    const now = Date.now();
    const attachment: SocketAttachment = {
      userId,
      tokenVersion,
      deviceId: deviceId ?? crypto.randomUUID(),
      connectionId: crypto.randomUUID(),
      connectedAt: now,
      protocolVersion: isV2 ? 2 : 1,
      handshakeComplete: !isV2,
      lastAcknowledgedSequence: 0,
      rateWindowStartedAt: now,
      rateMessageCount: 0,
      ...(conversationId ? { conversationId } : {}),
    };
    server.serializeAttachment(attachment);
    this.state.acceptWebSocket(server, [
      `user:${userId}`,
      `device:${attachment.deviceId}`,
      ...(conversationId ? [`conversation:${conversationId}`] : []),
    ]);
    if (!conversationId) {
      if (!wasUserOnline) await this.broadcastPresence(userId, true);
      if (!isV2) {
        await this.refreshPresenceFromContacts(userId);
        const rawCursor = url.searchParams.get('since');
        if (rawCursor && /^\d+$/.test(rawCursor)) {
          const cursor = Number(rawCursor);
          if (Number.isSafeInteger(cursor)) await this.resumeInboxFromSyncCursor(server, userId, cursor);
        }
      }
    }
    else {
      if (!isV2) {
        await this.broadcastEvent({
          type: 'presence',
          data: { userId, online: true, conversationId },
        });
        await this.resumeMessages(server, conversationId, userId, url.searchParams.get('since'));
      }
    }

    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { 'Sec-WebSocket-Protocol': isV2 ? 'mboa.v2' : 'mboa' },
    });
  }

  async alarm(): Promise<void> {
    await this.flushSenderMessageOutbox();
    if (this.flushPromise) {
      await this.flushPromise;
    } else {
      this.flushPromise = this.flushPendingMessages();
      try {
        await this.flushPromise;
      } finally {
        this.flushPromise = undefined;
      }
    }
    await this.flushPendingDeliveryPushes();
  }

  private async queueSenderMessage(input: {
    conversationId: string;
    senderId: string;
    clientMessageId: string;
    text: string;
  }): Promise<{
    message: Omit<PersistedTextMessage['message'], 'seq'> & { seq?: number };
    writeMs: number;
  }> {
    const existing = this.state.storage.sql.exec<{
      conversation_id: string;
      message_id: string;
      sender_id: string;
      body: string;
      created_at: string;
      state: 'pending' | 'queued' | 'failed';
    }>(
      `SELECT conversation_id, message_id, sender_id, body, created_at, state
       FROM sender_message_outbox WHERE client_message_id = ?`,
      input.clientMessageId,
    ).toArray()[0];

    if (existing) {
      if (
        existing.conversation_id !== input.conversationId ||
        existing.sender_id !== input.senderId ||
        existing.body !== input.text
      ) {
        throw new RealtimeMessageError(
          'IDEMPOTENCY_CONFLICT',
          409,
          'Cet identifiant de message a déjà été utilisé.',
        );
      }
      if (existing.state === 'pending') {
        await this.state.storage.setAlarm(Date.now() + 1000);
      }
      return {
        message: {
          id: existing.message_id,
          conversationId: existing.conversation_id,
          senderId: existing.sender_id,
          text: existing.body,
          createdAt: existing.created_at,
          status: 'sent',
          replyTo: null,
          clientMessageId: input.clientMessageId,
        },
        writeMs: 0,
      };
    }

    const startedAt = performance.now();
    const messageId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    this.state.storage.sql.exec(
      `INSERT INTO sender_message_outbox (
         client_message_id, conversation_id, message_id, sender_id, body, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
      input.clientMessageId,
      input.conversationId,
      messageId,
      input.senderId,
      input.text,
      createdAt,
    );
    await this.state.storage.setAlarm(Date.now() + 1000);
    return {
      message: {
        id: messageId,
        conversationId: input.conversationId,
        senderId: input.senderId,
        text: input.text,
        createdAt,
        status: 'sent',
        replyTo: null,
        clientMessageId: input.clientMessageId,
      },
      writeMs: performance.now() - startedAt,
    };
  }

  private async flushSenderMessageOutbox(): Promise<void> {
    if (this.senderMessageFlushPromise) return this.senderMessageFlushPromise;
    this.senderMessageFlushPromise = this.flushSenderMessageOutboxOnce();
    try {
      await this.senderMessageFlushPromise;
    } finally {
      this.senderMessageFlushPromise = undefined;
    }
  }

  private async flushSenderMessageOutboxOnce(): Promise<void> {
    const pending = this.state.storage.sql.exec<{
      sender_order: number;
      client_message_id: string;
      conversation_id: string;
      message_id: string;
      sender_id: string;
      body: string;
      created_at: string;
      attempts: number;
    }>(
      `SELECT sender_order, client_message_id, conversation_id, message_id, sender_id, body, created_at, attempts
       FROM sender_message_outbox WHERE state = 'pending'
       ORDER BY sender_order LIMIT 50`,
    ).toArray();
    if (!pending.length) return;

    const namespace = this.env.CONVERSATIONS;
    if (!namespace) throw new Error('The conversation Durable Object binding is unavailable.');
    for (const queued of pending) {
      try {
        const response = await namespace.get(
          namespace.idFromName(queued.conversation_id),
          { locationHint: 'afr' },
        ).fetch(new Request(
          `https://conversation-hub/api/conversations/${encodeURIComponent(queued.conversation_id)}/queue-message`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              conversationId: queued.conversation_id,
              senderId: queued.sender_id,
              clientMessageId: queued.client_message_id,
              messageId: queued.message_id,
              createdAt: queued.created_at,
              text: queued.body,
            }),
          },
        ));
        if (response.ok) {
          const result = z.object({ blocked: z.boolean() }).safeParse(
            await response.json().catch(() => null),
          );
          if (!result.success) {
            throw new Error('The conversation Durable Object returned an invalid queued-message result.');
          }
          if (result.data.blocked) {
            await this.broadcastEvent({
              type: 'message_status',
              eventId: `message-status:${queued.client_message_id}`,
              data: {
                conversationId: queued.conversation_id,
                messageId: queued.message_id,
                clientMessageId: queued.client_message_id,
                status: 'failed',
              },
            });
          }
          this.state.storage.sql.exec(
            `UPDATE sender_message_outbox SET state = 'queued'
             WHERE client_message_id = ?`,
            queued.client_message_id,
          );
          continue;
        }
        const permanentRejection = response.status >= 400
          && response.status < 500
          && ![408, 425, 429].includes(response.status);
        if (permanentRejection) {
          await this.broadcastEvent({
            type: 'message_status',
            eventId: `message-status:${queued.client_message_id}`,
            data: {
              conversationId: queued.conversation_id,
              messageId: queued.message_id,
              clientMessageId: queued.client_message_id,
              status: 'failed',
            },
          });
          this.state.storage.sql.exec(
            `UPDATE sender_message_outbox SET state = 'failed'
             WHERE client_message_id = ?`,
            queued.client_message_id,
          );
          continue;
        }
        throw new Error(`The conversation Durable Object rejected the queued message (${response.status}).`);
      } catch (error) {
        this.state.storage.sql.exec(
          `UPDATE sender_message_outbox SET attempts = attempts + 1
           WHERE client_message_id = ?`,
          queued.client_message_id,
        );
        await this.state.storage.setAlarm(
          Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(queued.attempts, 6)),
        );
        console.error('An acknowledged sender message is awaiting conversation processing.', {
          clientMessageId: queued.client_message_id,
          error,
        });
        return;
      }
    }

    const remaining = this.state.storage.sql.exec<{ count: number }>(
      `SELECT COUNT(*) AS count FROM sender_message_outbox WHERE state = 'pending'`,
    ).toArray()[0]?.count ?? 0;
    if (remaining > 0) await this.state.storage.setAlarm(Date.now() + 1000);
    this.state.storage.sql.exec(
      `DELETE FROM sender_message_outbox
       WHERE state != 'pending' AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')`,
    );
  }

  private async flushPendingMessages(): Promise<void> {
    const pending = this.state.storage.sql.exec<{
      client_message_id: string;
      conversation_id: string;
      message_id: string;
      sender_id: string;
      body: string;
      seq: number;
      created_at: string;
      blocked_peer_id: string | null;
      attempts: number;
    }>(
      `SELECT client_message_id, conversation_id, message_id, sender_id, body, seq, created_at,
              blocked_peer_id, attempts
       FROM pending_messages
       WHERE state = 'pending'
       ORDER BY seq
       LIMIT 50`,
    ).toArray();
    if (pending.length) {
      for (const queued of pending) {
        try {
          const persistenceStartedAt = performance.now();
          const persisted = await this.persistQueuedTextMessage(queued);
          const persistenceMs = performance.now() - persistenceStartedAt;
          let deliveryMs = 0;
          if (!persisted.blocked) {
            const deliveryStartedAt = performance.now();
            await this.deliverPersistedTextMessage(persisted, queued.conversation_id);
            deliveryMs = performance.now() - deliveryStartedAt;
          }
          this.state.storage.sql.exec(
            `UPDATE pending_messages SET state = 'persisted'
             WHERE client_message_id = ?`,
            queued.client_message_id,
          );
          console.info('message_background_timing', {
            clientMessageId: queued.client_message_id,
            conversationId: queued.conversation_id,
            policyAndD1Ms: persistenceMs,
            deliveryMs,
            blocked: persisted.blocked,
          });
        } catch (error) {
          this.state.storage.sql.exec(
            `UPDATE pending_messages SET attempts = attempts + 1
             WHERE client_message_id = ?`,
            queued.client_message_id,
          );
          await this.state.storage.setAlarm(Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(queued.attempts, 6)));
          console.error('A durable message is awaiting D1 persistence.', {
            clientMessageId: queued.client_message_id,
            error,
          });
          return;
        }
      }

      const remaining = this.state.storage.sql.exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM pending_messages WHERE state = 'pending'`,
      ).toArray()[0]?.count ?? 0;
      if (remaining > 0) await this.state.storage.setAlarm(Date.now() + 1000);
      this.state.storage.sql.exec(
        `DELETE FROM pending_messages
         WHERE state = 'persisted' AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')`,
      );
    }
    await this.flushReceiptCursors();
  }

  private async flushReceiptCursors(): Promise<void> {
    const pending = this.state.storage.sql.exec<{
      user_id: string;
      conversation_id: string;
      delivered_seq: number;
      read_seq: number;
      read_at: string | null;
      persisted_delivered_seq: number;
      persisted_read_seq: number;
    }>(
      `SELECT user_id, conversation_id, delivered_seq, read_seq, read_at,
              persisted_delivered_seq, persisted_read_seq
       FROM receipt_cursors
       WHERE delivered_seq > persisted_delivered_seq OR read_seq > persisted_read_seq`,
    ).toArray();
    if (pending.length) {
      try {
        const results = await this.env.DB.batch(pending.map((cursor) =>
          this.env.DB.prepare(
            `UPDATE participants
           SET last_delivered_seq = MAX(last_delivered_seq, ?),
               last_read_seq = MAX(last_read_seq, ?),
               last_read_at = MAX(COALESCE(last_read_at, ''), COALESCE(?, ''))
           WHERE conversation_id = ? AND user_id = ?`,
          ).bind(
            cursor.delivered_seq,
            cursor.read_seq,
            cursor.read_at,
            cursor.conversation_id,
            cursor.user_id,
          )));
        if (results.some((result) => !result.success)) {
          throw new Error('D1 could not persist receipt cursors.');
        }
        for (const cursor of pending) {
        this.state.storage.sql.exec(
          `UPDATE receipt_cursors
           SET persisted_delivered_seq = MAX(persisted_delivered_seq, ?),
               persisted_read_seq = MAX(persisted_read_seq, ?)
           WHERE user_id = ?`,
          cursor.delivered_seq,
          cursor.read_seq,
          cursor.user_id,
        );
        }
      } catch (error) {
        await this.state.storage.setAlarm(Date.now() + 5000);
        console.error('A receipt cursor is awaiting D1 persistence.', {
          conversationId: pending[0]?.conversation_id,
          error,
        });
        return;
      }
    }

    const pendingMessages = this.state.storage.sql.exec<{ count: number }>(
      `SELECT COUNT(*) AS count FROM pending_messages WHERE state = 'pending'`,
    ).toArray()[0]?.count ?? 0;
    const pendingCursors = this.state.storage.sql.exec<{ count: number }>(
      `SELECT COUNT(*) AS count FROM receipt_cursors
       WHERE delivered_seq > persisted_delivered_seq OR read_seq > persisted_read_seq`,
    ).toArray()[0]?.count ?? 0;
    if (pendingMessages > 0 || pendingCursors > 0) {
      await this.state.storage.setAlarm(Date.now() + 1000);
    } else {
      await this.state.storage.deleteAlarm();
    }
  }

  private async recordReceiptCursor(input: {
    conversationId: string;
    userId: string;
    throughMessageId: string;
    throughSeq?: number;
    status: 'delivered' | 'read';
    source?: 'websocket' | 'resync' | 'android_data' | 'ios_extension' | 'ios_silent';
    issuedAtMs?: number;
  }): Promise<boolean> {
    const recipients = this.getCachedConversationRecipients();
    const message = this.state.storage.sql.exec<{
      seq: number;
      sender_id: string;
      created_at: string;
    }>(
      `SELECT seq, sender_id, created_at FROM receipt_messages WHERE message_id = ?`,
      input.throughMessageId,
    ).toArray()[0];
    if (
      !recipients ||
      !recipients.includes(input.userId) ||
      !message ||
      message.sender_id === input.userId ||
      (input.throughSeq !== undefined && message.seq !== input.throughSeq)
    ) return false;

    const senderBlocked = this.getCachedBlockStatus(input.userId, message.sender_id);
    if (senderBlocked !== false) return false;

    const previous = this.state.storage.sql.exec<{
      delivered_seq: number;
      read_seq: number;
    }>(
      'SELECT delivered_seq, read_seq FROM receipt_cursors WHERE user_id = ?',
      input.userId,
    ).toArray()[0] ?? { delivered_seq: 0, read_seq: 0 };
    const deliveredSeq = message.seq;
    const readSeq = input.status === 'read' ? message.seq : 0;
    this.state.storage.sql.exec(
      `INSERT INTO receipt_cursors (user_id, conversation_id, delivered_seq, read_seq, read_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         delivered_seq = MAX(receipt_cursors.delivered_seq, excluded.delivered_seq),
         read_seq = MAX(receipt_cursors.read_seq, excluded.read_seq),
         read_at = CASE WHEN excluded.read_seq > receipt_cursors.read_seq
           THEN excluded.read_at ELSE receipt_cursors.read_at END`,
      input.userId,
      input.conversationId,
      deliveredSeq,
      readSeq,
      input.status === 'read' ? message.created_at : null,
    );
    if (deliveredSeq > previous.delivered_seq || readSeq > previous.read_seq) {
      console.info('message_delivery_receipt', {
        channel: input.source ?? 'websocket',
        pushToReceiptMs: input.issuedAtMs === undefined
          ? undefined
          : Math.max(0, Date.now() - input.issuedAtMs),
      });
    }
    await this.state.storage.setAlarm(Date.now() + 1000);
    await this.broadcastReceiptAggregates(recipients, input.userId, input.conversationId);
    return true;
  }

  private consumeDeliveryReceiptRateLimit(userId: string): boolean {
    const now = Date.now();
    const windowMs = 60_000;
    const limit = 120;
    const current = this.state.storage.sql.exec<{
      window_started_at: number;
      request_count: number;
    }>(
      'SELECT window_started_at, request_count FROM delivery_receipt_rate_limits WHERE user_id = ?',
      userId,
    ).toArray()[0];
    if (!current || now - current.window_started_at >= windowMs) {
      this.state.storage.sql.exec(
        `INSERT INTO delivery_receipt_rate_limits (user_id, window_started_at, request_count)
         VALUES (?, ?, 1)
         ON CONFLICT(user_id) DO UPDATE SET window_started_at = excluded.window_started_at, request_count = 1`,
        userId,
        now,
      );
      return true;
    }
    if (current.request_count >= limit) return false;
    this.state.storage.sql.exec(
      'UPDATE delivery_receipt_rate_limits SET request_count = request_count + 1 WHERE user_id = ?',
      userId,
    );
    return true;
  }

  private cacheReceiptMessages(messages: Array<{
    id: string;
    seq: number;
    senderId: string;
    createdAt: string;
  }>): void {
    for (const message of messages) {
      this.state.storage.sql.exec(
        `INSERT OR REPLACE INTO receipt_messages (message_id, seq, sender_id, created_at)
         VALUES (?, ?, ?, ?)`,
        message.id,
        message.seq,
        message.senderId,
        message.createdAt,
      );
    }
  }

  private async broadcastReceiptAggregates(
    recipients: string[],
    acknowledgingUserId: string,
    conversationId: string,
  ): Promise<void> {
    const cursors = new Map(this.state.storage.sql.exec<{
      user_id: string;
      delivered_seq: number;
      read_seq: number;
    }>(
      'SELECT user_id, delivered_seq, read_seq FROM receipt_cursors',
    ).toArray().map((cursor) => [cursor.user_id, cursor]));
    for (const senderId of recipients) {
      const eligibleRecipients = recipients.filter((userId) => userId !== senderId);
      if (!eligibleRecipients.length) continue;
      if (eligibleRecipients.some((userId) => this.getCachedBlockStatus(userId, senderId) !== false)) {
        continue;
      }
      const deliveredThrough = Math.min(...eligibleRecipients.map((userId) =>
        cursors.get(userId)?.delivered_seq ?? 0));
      const readThrough = Math.min(...eligibleRecipients.map((userId) =>
        cursors.get(userId)?.read_seq ?? 0));
      const prior = this.state.storage.sql.exec<{
        delivered_seq: number;
        read_seq: number;
      }>(
        `SELECT delivered_seq, read_seq FROM receipt_aggregate_cursors WHERE sender_id = ?`,
        senderId,
      ).toArray()[0] ?? { delivered_seq: 0, read_seq: 0 };
      const deliveredMessage = deliveredThrough > prior.delivered_seq
        ? this.state.storage.sql.exec<{ message_id: string; seq: number }>(
          `SELECT message_id, seq FROM receipt_messages
           WHERE sender_id = ? AND seq <= ? ORDER BY seq DESC LIMIT 1`,
          senderId,
          deliveredThrough,
        ).toArray()[0]
        : undefined;
      const readMessage = readThrough > prior.read_seq
        ? this.state.storage.sql.exec<{ message_id: string; seq: number }>(
          `SELECT message_id, seq FROM receipt_messages
           WHERE sender_id = ? AND seq <= ? ORDER BY seq DESC LIMIT 1`,
          senderId,
          readThrough,
        ).toArray()[0]
        : undefined;
      const nextDelivered = Math.max(prior.delivered_seq, deliveredMessage?.seq ?? 0, readMessage?.seq ?? 0);
      const nextRead = Math.max(prior.read_seq, readMessage?.seq ?? 0);
      if (nextDelivered === prior.delivered_seq && nextRead === prior.read_seq) continue;
      if (nextDelivered > prior.delivered_seq && deliveredMessage) {
        await this.broadcastEvent({
          type: 'receipt',
          data: {
            conversationId,
            userId: acknowledgingUserId,
            throughMessageId: deliveredMessage.message_id,
            status: 'delivered',
            deliveredSeq: nextDelivered,
            readSeq: nextRead,
          },
        });
      }
      if (nextRead > prior.read_seq && readMessage) {
        await this.broadcastEvent({
          type: 'receipt',
          data: {
            conversationId,
            userId: acknowledgingUserId,
            throughMessageId: readMessage.message_id,
            status: 'read',
            deliveredSeq: nextDelivered,
            readSeq: nextRead,
          },
        });
      }
      this.state.storage.sql.exec(
        `INSERT INTO receipt_aggregate_cursors (sender_id, delivered_seq, read_seq)
         VALUES (?, ?, ?)
         ON CONFLICT(sender_id) DO UPDATE SET
           delivered_seq = MAX(receipt_aggregate_cursors.delivered_seq, excluded.delivered_seq),
           read_seq = MAX(receipt_aggregate_cursors.read_seq, excluded.read_seq)`,
        senderId,
        nextDelivered,
        nextRead,
      );
    }
  }

  private getCachedConversationRecipients(): string[] | null {
    const entry = this.state.storage.sql.exec<{ cache_json: string; expires_at: number }>(
      'SELECT cache_json, expires_at FROM realtime_cache WHERE cache_key = ?',
      'recipients',
    ).toArray()[0];
    if (!entry || entry.expires_at <= Date.now()) return null;
    const parsed = z.array(z.string().min(1)).safeParse(JSON.parse(entry.cache_json));
    if (!parsed.success) throw new Error('The cached conversation recipient list is invalid.');
    return parsed.data;
  }

  private getCachedBlockStatus(firstUserId: string, secondUserId: string): boolean | undefined {
    if (firstUserId === secondUserId) return false;
    const pair = [firstUserId, secondUserId].sort();
    const conversationBlocks = this.state.storage.sql.exec<{
      cache_json: string;
      expires_at: number;
    }>(
      'SELECT cache_json, expires_at FROM realtime_cache WHERE cache_key = ?',
      'conversation-blocks',
    ).toArray()[0];
    if (!conversationBlocks || conversationBlocks.expires_at <= Date.now()) return undefined;
    const parsed = z.array(z.array(z.string().min(1)).length(2)).safeParse(
      JSON.parse(conversationBlocks.cache_json),
    );
    if (!parsed.success) throw new Error('The cached conversation block list is invalid.');
    return parsed.data.some(([blockerId, blockedId]) =>
      blockerId === pair[0] && blockedId === pair[1]);
  }

  private async queueTextMessage(input: {
    conversationId: string;
    senderId: string;
    clientMessageId: string;
    messageId?: string;
    createdAt?: string;
    text: string;
  }): Promise<PersistedTextMessage> {
    const recipients = await this.getConversationRecipients(input.conversationId);
    if (!recipients.includes(input.senderId)) {
      throw new RealtimeMessageError(
        'NOT_A_PARTICIPANT',
        403,
        'Tu ne fais plus partie de cette discussion.',
      );
    }

    let sequenceState = this.state.storage.sql.exec<{
      last_seq: number;
      direct_peer_id: string | null;
      direct_peer_blocked: number | null;
    }>(
      `SELECT last_seq, direct_peer_id, direct_peer_blocked
       FROM message_sequence_state WHERE singleton = 1`,
    ).toArray()[0];
    if (!sequenceState) {
      sequenceState = await this.initializeMessageSequenceState(
        input.conversationId,
        input.senderId,
        recipients,
      );
    }
    let blockedPeerId: string | null = null;
    if (sequenceState.direct_peer_id) {
      const peerId = recipients.find((recipientId) => recipientId !== input.senderId);
      if (!peerId) {
        throw new RealtimeMessageError(
          'CONVERSATION_NOT_FOUND',
          404,
          'Cette discussion est introuvable.',
        );
      }
      if (await this.isBlockedPair(input.senderId, peerId)) blockedPeerId = peerId;
    }

    const existing = this.state.storage.sql.exec<{
    conversation_id: string;
      message_id: string;
      sender_id: string;
      body: string;
      seq: number;
      created_at: string;
      blocked_peer_id: string | null;
      state: 'pending' | 'persisted';
    }>(
      `SELECT conversation_id, message_id, sender_id, body, seq, created_at, blocked_peer_id, state
       FROM pending_messages WHERE client_message_id = ?`,
      input.clientMessageId,
    ).toArray()[0];
    if (existing) {
      if (
        existing.conversation_id !== input.conversationId ||
        existing.sender_id !== input.senderId ||
        existing.body !== input.text
      ) {
        throw new RealtimeMessageError(
          'IDEMPOTENCY_CONFLICT',
          409,
          'Cet identifiant de message a déjà été utilisé.',
        );
      }
      if (existing.state === 'pending') await this.state.storage.setAlarm(Date.now() + 1000);
      return {
        message: {
          id: existing.message_id,
          conversationId: input.conversationId,
          seq: existing.seq,
          senderId: existing.sender_id,
          text: existing.body,
          createdAt: existing.created_at,
          status: 'sent',
          replyTo: null,
          clientMessageId: input.clientMessageId,
        },
        blocked: Boolean(existing.blocked_peer_id),
        inserted: false,
        restoreCandidates: [],
        timings: { validationMs: 0, writeMs: 0, recordReadMs: 0 },
      };
    }

    const nextSequence = this.state.storage.sql.exec<{ last_seq: number }>(
      `UPDATE message_sequence_state
       SET last_seq = last_seq + 1
       WHERE singleton = 1
       RETURNING last_seq`,
    ).toArray()[0]?.last_seq;
    if (!Number.isSafeInteger(nextSequence)) {
      throw new Error('The durable message sequence could not be reserved.');
    }
    const messageId = input.messageId ?? crypto.randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    this.state.storage.sql.exec(
      `INSERT INTO pending_messages (
         client_message_id, conversation_id, message_id, sender_id, body, seq, created_at, blocked_peer_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      input.clientMessageId,
      input.conversationId,
      messageId,
      input.senderId,
      input.text,
      nextSequence,
      createdAt,
      blockedPeerId,
    );
    await this.state.storage.setAlarm(Date.now() + 1000);
    return {
      message: {
        id: messageId,
        conversationId: input.conversationId,
        seq: nextSequence,
        senderId: input.senderId,
        text: input.text,
        createdAt,
        status: 'sent',
        replyTo: null,
        clientMessageId: input.clientMessageId,
      },
      blocked: Boolean(blockedPeerId),
      inserted: true,
      restoreCandidates: [],
      timings: { validationMs: 0, writeMs: 0, recordReadMs: 0 },
    };
  }

  private async persistQueuedTextMessage(queued: {
    client_message_id: string;
      conversation_id: string;
    message_id: string;
    sender_id: string;
    body: string;
    seq: number;
    created_at: string;
    blocked_peer_id: string | null;
    attempts: number;
  }): Promise<PersistedTextMessage> {
    const blockCheckStartedAt = performance.now();
    let blockedPeerId = queued.blocked_peer_id;
    const messagingState = this.state.storage.sql.exec<{
      direct_peer_id: string | null;
    }>(
      'SELECT direct_peer_id FROM message_sequence_state WHERE singleton = 1',
    ).toArray()[0];
    if (!blockedPeerId && messagingState?.direct_peer_id) {
      const recipients = await this.getConversationRecipients(queued.conversation_id);
      const peerId = recipients.find((recipientId) => recipientId !== queued.sender_id);
      if (peerId && await this.isBlockedPair(queued.sender_id, peerId)) blockedPeerId = peerId;
    }
    const blockCheckMs = performance.now() - blockCheckStartedAt;
    const idempotencyReadStartedAt = performance.now();
    const existing = await this.env.DB.prepare(
      `SELECT id, seq, created_at
       FROM messages
       WHERE conversation_id = ? AND sender_id = ? AND client_message_id = ?
       LIMIT 1`,
    ).bind(queued.conversation_id, queued.sender_id, queued.client_message_id).first<{
      id: string;
      seq: number;
      created_at: string;
    }>();
    let idempotencyReadMs = performance.now() - idempotencyReadStartedAt;
    let record = existing;
    let inserted = false;
    let messageWriteMs = 0;
    if (!record) {
      const messageWriteStartedAt = performance.now();
      record = await this.env.DB.prepare(
        `INSERT INTO messages (
           id, conversation_id, sender_id, body, seq, client_message_id, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id, sender_id, client_message_id) DO NOTHING
         RETURNING id, seq, created_at`,
      ).bind(
        queued.message_id,
        queued.conversation_id,
        queued.sender_id,
        queued.body,
        queued.seq,
        queued.client_message_id,
        queued.created_at,
      ).first<{
        id: string;
        seq: number;
        created_at: string;
      }>();
      messageWriteMs = performance.now() - messageWriteStartedAt;
      inserted = Boolean(record);
      if (!record) {
        const fallbackReadStartedAt = performance.now();
        record = await this.env.DB.prepare(
          `SELECT id, seq, created_at
           FROM messages
           WHERE conversation_id = ? AND sender_id = ? AND client_message_id = ?
           LIMIT 1`,
        ).bind(queued.conversation_id, queued.sender_id, queued.client_message_id).first<{
          id: string;
          seq: number;
          created_at: string;
        }>();
        idempotencyReadMs += performance.now() - fallbackReadStartedAt;
      }
    }
    if (!record) throw new Error('D1 did not return the queued conversation message.');
    const conversationWriteStartedAt = performance.now();
    const update = await this.env.DB.prepare(
      `UPDATE conversations
       SET last_message_seq = MAX(last_message_seq, ?),
           updated_at = MAX(updated_at, ?)
       WHERE id = ?`,
    ).bind(record.seq, record.created_at, queued.conversation_id).run();
    if (!update.success) throw new Error('D1 could not update the queued conversation sequence.');
    const conversationWriteMs = performance.now() - conversationWriteStartedAt;
    let suppressionWriteMs = 0;
    if (blockedPeerId) {
      const suppressionWriteStartedAt = performance.now();
      const suppression = await this.env.DB.prepare(
        `INSERT OR IGNORE INTO message_suppressions (message_id, user_id)
         VALUES (?, ?)`,
      ).bind(record.id, blockedPeerId).run();
      if (!suppression.success) throw new Error('D1 could not suppress a blocked queued message.');
      suppressionWriteMs = performance.now() - suppressionWriteStartedAt;
    }

    let restoreCandidates: Array<{ user_id: string; was_deleted: number }> = [];
    let recipientStateReadMs = 0;
    if (!blockedPeerId) {
      const recipientStateReadStartedAt = performance.now();
      const candidates = await this.env.DB.prepare(
        `SELECT participants.user_id,
                (participants.deleted_at IS NOT NULL OR participants.hidden_at IS NOT NULL) AS was_deleted
         FROM participants
         JOIN users ON users.id = participants.user_id
         WHERE participants.conversation_id = ?
           AND participants.user_id != ?
           AND (
             participants.deleted_at IS NOT NULL
             OR participants.hidden_at IS NOT NULL
             OR (participants.archived = 1 AND users.keep_archived = 0)
           )`,
      ).bind(queued.conversation_id, queued.sender_id).all<{
        user_id: string;
        was_deleted: number;
      }>();
      if (!candidates.success) throw new Error('D1 could not load queued message recipients.');
      restoreCandidates = candidates.results;
      recipientStateReadMs = performance.now() - recipientStateReadStartedAt;
    }
    console.info('message_d1_timing', {
      clientMessageId: queued.client_message_id,
      conversationId: queued.conversation_id,
      blockCheckMs,
      idempotencyReadMs,
      messageWriteMs,
      conversationWriteMs,
      suppressionWriteMs,
      recipientStateReadMs,
    });
    return {
      message: {
        id: record.id,
        conversationId: queued.conversation_id,
        seq: record.seq,
        senderId: queued.sender_id,
        text: queued.body,
        createdAt: record.created_at,
        status: 'sent',
        replyTo: null,
        clientMessageId: queued.client_message_id,
      },
      blocked: Boolean(blockedPeerId),
      inserted,
      restoreCandidates,
      timings: { validationMs: 0, writeMs: 0, recordReadMs: 0 },
    };
  }

  private async initializeMessageSequenceState(
    conversationId: string,
    senderId: string,
    recipients: string[],
  ): Promise<{
    last_seq: number;
    direct_peer_id: string | null;
    direct_peer_blocked: number | null;
  }> {
    const conversation = await this.env.DB.prepare(
      'SELECT type, last_message_seq FROM conversations WHERE id = ? LIMIT 1',
    ).bind(conversationId).first<{
      type: 'direct' | 'group';
      last_message_seq: number;
    }>();
    if (!conversation) {
      throw new RealtimeMessageError('CONVERSATION_NOT_FOUND', 404, 'Cette discussion est introuvable.');
    }

    const directPeerId = conversation.type === 'direct'
      ? recipients.find((recipientId) => recipientId !== senderId) ?? null
      : null;
    if (conversation.type === 'direct' && !directPeerId) {
      throw new RealtimeMessageError('CONVERSATION_NOT_FOUND', 404, 'Cette discussion est introuvable.');
    }
    const directPeerBlocked = directPeerId
      ? Number(await this.isBlockedPair(senderId, directPeerId))
      : null;
    this.state.storage.sql.exec(
      `INSERT OR IGNORE INTO message_sequence_state (
         singleton, last_seq, direct_peer_id, direct_peer_blocked
       ) VALUES (1, ?, ?, ?)`,
      conversation.last_message_seq,
      directPeerId,
      directPeerBlocked,
    );
    const sequenceState = this.state.storage.sql.exec<{
      last_seq: number;
      direct_peer_id: string | null;
      direct_peer_blocked: number | null;
    }>(
      `SELECT last_seq, direct_peer_id, direct_peer_blocked
       FROM message_sequence_state WHERE singleton = 1`,
    ).toArray()[0];
    if (!sequenceState) throw new Error('The message sequence state could not be initialized.');
    return sequenceState;
  }

  private async reserveMessageSequence(conversationId: string): Promise<number> {
    let sequenceState = this.state.storage.sql.exec<{ last_seq: number }>(
      'SELECT last_seq FROM message_sequence_state WHERE singleton = 1',
    ).toArray()[0];
    if (!sequenceState) {
      const current = await this.env.DB.prepare(
        'SELECT last_message_seq FROM conversations WHERE id = ? LIMIT 1',
      ).bind(conversationId).first<{ last_message_seq: number }>();
      if (!current) {
        throw new RealtimeMessageError('CONVERSATION_NOT_FOUND', 404, 'Cette discussion est introuvable.');
      }
      this.state.storage.sql.exec(
        `INSERT OR IGNORE INTO message_sequence_state (
           singleton, last_seq, direct_peer_id, direct_peer_blocked
         ) VALUES (1, ?, NULL, NULL)`,
        current.last_message_seq,
      );
    }
    sequenceState = this.state.storage.sql.exec<{ last_seq: number }>(
      'SELECT last_seq FROM message_sequence_state WHERE singleton = 1',
    ).toArray()[0];
    if (!sequenceState) throw new Error('The durable message sequence state is unavailable.');
    const sequence = this.state.storage.sql.exec<{ last_seq: number }>(
      `UPDATE message_sequence_state
       SET last_seq = last_seq + 1
       WHERE singleton = 1
       RETURNING last_seq`,
    ).toArray()[0]?.last_seq;
    if (!Number.isSafeInteger(sequence)) throw new Error('The durable message sequence could not be reserved.');
    return sequence;
  }

  private async persistTextMessage(
    senderId: string,
    conversationId: string,
    clientMessageId: string,
    text: string,
  ): Promise<PersistedTextMessage> {
    const validationStartedAt = performance.now();
    const participant = await this.env.DB.prepare(
      'SELECT 1 AS allowed FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1',
    ).bind(conversationId, senderId).first<{ allowed: number }>();
    if (!participant) {
      throw new RealtimeMessageError(
        'NOT_A_PARTICIPANT',
        403,
        'Tu ne fais plus partie de cette discussion.',
      );
    }

    let blockedDirectPeerId: string | undefined;
    const directPeer = await this.env.DB.prepare(
      `SELECT peer.user_id
       FROM conversations AS conversation
       JOIN participants AS mine
         ON mine.conversation_id = conversation.id AND mine.user_id = ?
       JOIN participants AS peer
         ON peer.conversation_id = conversation.id AND peer.user_id != mine.user_id
       JOIN users AS peer_user
         ON peer_user.id = peer.user_id AND peer_user.deleted_at IS NULL
       WHERE conversation.id = ? AND conversation.type = 'direct'
       LIMIT 1`,
    ).bind(senderId, conversationId).first<{ user_id: string }>();
    if (directPeer && await this.isBlockedPair(senderId, directPeer.user_id)) {
      blockedDirectPeerId = directPeer.user_id;
    }

    const existing = await this.env.DB.prepare(
      `SELECT id, seq, created_at
       FROM messages
       WHERE conversation_id = ? AND sender_id = ? AND client_message_id = ?
       LIMIT 1`,
    ).bind(conversationId, senderId, clientMessageId).first<{
      id: string;
      seq: number;
      created_at: string;
    }>();
    let restoreCandidates: Array<{ user_id: string; was_deleted: number }> = [];
    if (!existing && !blockedDirectPeerId) {
      const candidates = await this.env.DB.prepare(
        `SELECT participants.user_id,
                (participants.deleted_at IS NOT NULL OR participants.hidden_at IS NOT NULL) AS was_deleted
         FROM participants
         JOIN users ON users.id = participants.user_id
         WHERE participants.conversation_id = ?
           AND participants.user_id != ?
           AND (
             participants.deleted_at IS NOT NULL
             OR participants.hidden_at IS NOT NULL
             OR (participants.archived = 1 AND users.keep_archived = 0)
           )`,
      ).bind(conversationId, senderId).all<{
        user_id: string;
        was_deleted: number;
      }>();
      if (!candidates.success) {
        throw new Error('D1 returned an unsuccessful recipient state query.');
      }
      restoreCandidates = candidates.results;
    }
    const validationMs = performance.now() - validationStartedAt;

    let messageRecord = existing;
    let inserted = false;
    let writeMs = 0;
    let recordReadMs = 0;
    if (!messageRecord) {
      const messageId = crypto.randomUUID();
      const sequence = await this.reserveMessageSequence(conversationId);
      const writeStartedAt = performance.now();
      const insertedRecord = await this.env.DB.prepare(
        `INSERT INTO messages (
           id, conversation_id, sender_id, body, seq, client_message_id
         )
         SELECT ?, ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM participants WHERE conversation_id = ? AND user_id = ?
         )
         ON CONFLICT(conversation_id, sender_id, client_message_id) DO NOTHING
         RETURNING id, seq, created_at`,
      ).bind(
        messageId,
        conversationId,
        senderId,
        text,
        sequence,
        clientMessageId,
        conversationId,
        senderId,
      ).first<{
        id: string;
        seq: number;
        created_at: string;
      }>();
      inserted = Boolean(insertedRecord);
      if (insertedRecord) {
        messageRecord = insertedRecord;
        const updated = await this.env.DB.prepare(
          `UPDATE conversations
           SET last_message_seq = MAX(last_message_seq, ?),
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?`,
        ).bind(messageRecord.seq, conversationId).run();
        if (!updated.success) throw new Error('D1 could not update the conversation sequence.');
        if (blockedDirectPeerId) {
          const suppressed = await this.env.DB.prepare(
            `INSERT OR IGNORE INTO message_suppressions (message_id, user_id)
             VALUES (?, ?)`,
          ).bind(messageId, blockedDirectPeerId).run();
          if (!suppressed.success) throw new Error('D1 could not suppress a blocked message.');
        }
      } else {
        const recordReadStartedAt = performance.now();
        messageRecord = await this.env.DB.prepare(
          `SELECT id, seq, created_at
           FROM messages
           WHERE conversation_id = ? AND sender_id = ? AND client_message_id = ?
           LIMIT 1`,
        ).bind(conversationId, senderId, clientMessageId).first<{
          id: string;
          seq: number;
          created_at: string;
        }>();
        if (!messageRecord) {
          throw new RealtimeMessageError(
            'NOT_A_PARTICIPANT',
            403,
            'Tu ne fais plus partie de cette discussion.',
          );
        }
        recordReadMs += performance.now() - recordReadStartedAt;
      }
      writeMs = performance.now() - writeStartedAt;
    }
    if (!messageRecord) throw new Error('D1 did not return the persisted conversation message.');

    return {
      message: {
        id: messageRecord.id,
        conversationId,
        seq: messageRecord.seq,
        senderId,
        text,
        createdAt: messageRecord.created_at,
        status: 'sent',
        replyTo: null,
        clientMessageId,
      },
      blocked: Boolean(blockedDirectPeerId),
      inserted,
      restoreCandidates,
      timings: {
        validationMs,
        writeMs,
        recordReadMs,
      },
    };
  }

  private async deliverPersistedTextMessage(
    persisted: PersistedTextMessage,
    conversationId: string,
  ): Promise<void> {
    for (const candidate of persisted.restoreCandidates) {
      try {
        await this.publishConversationStateToUser(
          candidate.user_id,
          conversationId,
          candidate.was_deleted ? 'conversation_restored' : 'conversation_state_changed',
        );
      } catch (error) {
        console.error('A recipient conversation state event could not be delivered.', {
          conversationId,
          userId: candidate.user_id,
          error,
        });
      }
    }
    const { message } = persisted;
    await this.broadcastEvent({
      type: 'message',
      eventId: `message:${message.id}`,
      data: {
        ...message,
        clientMessageId: message.clientMessageId,
      },
    });
    if (persisted.inserted) {
      this.queueDeliveryPush({
        conversationId,
        messageId: message.id,
        senderId: message.senderId,
        sequence: message.seq,
        type: 'text',
        text: message.text,
      });
    }
  }

  private queueDeliveryPush(input: {
    conversationId: string;
    messageId: string;
    senderId: string;
    sequence: number;
    type: string;
    text: string;
  }): void {
    const dueAt = Date.now() + 2500;
    this.state.storage.sql.exec(
      `INSERT OR IGNORE INTO pending_delivery_pushes (
         message_id, conversation_id, sender_id, sequence, message_type, body, due_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      input.messageId,
      input.conversationId,
      input.senderId,
      input.sequence,
      input.type,
      input.text,
      dueAt,
    );
    this.state.waitUntil(this.state.storage.setAlarm(dueAt));
  }

  private async flushPendingDeliveryPushes(): Promise<void> {
    const due = this.state.storage.sql.exec<{
      message_id: string;
      conversation_id: string;
      sender_id: string;
      sequence: number;
      message_type: string;
      body: string;
      attempts: number;
    }>(
      `SELECT message_id, conversation_id, sender_id, sequence, message_type, body, attempts
       FROM pending_delivery_pushes WHERE due_at <= ? ORDER BY due_at LIMIT 50`,
      Date.now(),
    ).toArray();

    for (const push of due) {
      try {
        const recipients = new Set(await this.getConversationRecipients(push.conversation_id));
        let queuedRecipients = this.state.storage.sql.exec<{ user_id: string }>(
          'SELECT user_id FROM pending_delivery_push_recipients WHERE message_id = ?',
          push.message_id,
        ).toArray().map(({ user_id }) => user_id);
        if (!queuedRecipients.length) {
          queuedRecipients = [...recipients].filter((userId) => userId !== push.sender_id);
          for (const userId of queuedRecipients) {
            this.state.storage.sql.exec(
              `INSERT OR IGNORE INTO pending_delivery_push_recipients (message_id, user_id)
               VALUES (?, ?)`,
              push.message_id,
              userId,
            );
          }
        }
        const delivered = new Set(this.state.storage.sql.exec<{ user_id: string }>(
          `SELECT user_id FROM receipt_cursors
           WHERE conversation_id = ? AND delivered_seq >= ?`,
          push.conversation_id,
          push.sequence,
        ).toArray().map(({ user_id }) => user_id));
        const pendingRecipients = queuedRecipients.filter((userId) =>
          recipients.has(userId) && !delivered.has(userId));
        const removedRecipients = queuedRecipients.filter((userId) =>
          !recipients.has(userId) || delivered.has(userId));
        for (const userId of removedRecipients) {
          this.state.storage.sql.exec(
            'DELETE FROM pending_delivery_push_recipients WHERE message_id = ? AND user_id = ?',
            push.message_id,
            userId,
          );
        }
        if (pendingRecipients.length) {
          const result = await sendMessagePushNotifications(this.env, {
            conversationId: push.conversation_id,
            messageId: push.message_id,
            senderId: push.sender_id,
            sequence: push.sequence,
            type: push.message_type,
            text: push.body,
            recipientIds: pendingRecipients,
          });
          for (const userId of result.acceptedRecipientIds) {
            this.state.storage.sql.exec(
              'DELETE FROM pending_delivery_push_recipients WHERE message_id = ? AND user_id = ?',
              push.message_id,
              userId,
            );
          }
          if (result.failedRecipientIds.length) {
            throw new Error('Expo did not accept all message delivery pushes.');
          }
        }
        const remaining = this.state.storage.sql.exec<{ count: number }>(
          'SELECT COUNT(*) AS count FROM pending_delivery_push_recipients WHERE message_id = ?',
          push.message_id,
        ).toArray()[0]?.count ?? 0;
        if (remaining === 0) {
          this.state.storage.sql.exec(
            'DELETE FROM pending_delivery_pushes WHERE message_id = ?',
            push.message_id,
          );
        } else {
          throw new Error('Some message delivery pushes still require retry.');
        }
      } catch (error) {
        const attempts = push.attempts + 1;
        const retryAt = Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6));
        this.state.storage.sql.exec(
          `UPDATE pending_delivery_pushes
           SET attempts = ?, due_at = ? WHERE message_id = ?`,
          attempts,
          retryAt,
          push.message_id,
        );
        console.error('A delivery push is awaiting retry.', {
          conversationId: push.conversation_id,
          attempt: attempts,
          error,
        });
      }
    }

    const pending = this.state.storage.sql.exec<{ due_at: number }>(
      'SELECT MIN(due_at) AS due_at FROM pending_delivery_pushes',
    ).toArray()[0]?.due_at;
    if (pending !== undefined && pending !== null) {
      const otherWork = this.state.storage.sql.exec<{ count: number }>(
        `SELECT
           (SELECT COUNT(*) FROM pending_messages WHERE state = 'pending') +
           (SELECT COUNT(*) FROM sender_message_outbox WHERE state = 'pending') +
           (SELECT COUNT(*) FROM receipt_cursors
            WHERE delivered_seq > persisted_delivered_seq OR read_seq > persisted_read_seq)
           AS count`,
      ).toArray()[0]?.count ?? 0;
      await this.state.storage.setAlarm(otherWork > 0
        ? Date.now() + 1000
        : Math.max(Date.now() + 1000, pending));
    }
  }

  async webSocketMessage(socket: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    try {
      await this.handleWebSocketMessage(socket, rawMessage);
    } catch (error) {
      console.error('A realtime application event could not be processed.', error);
      try {
        this.sendError(socket, 'EVENT_PROCESSING_FAILED', 'Cet événement n’a pas pu être traité. Réessaie.');
      } catch (sendError) {
        console.error('A realtime processing error could not be returned to its client.', sendError);
      }
    }
  }

  private async handleWebSocketMessage(socket: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    if (typeof rawMessage !== 'string' || new TextEncoder().encode(rawMessage).byteLength > 8192) {
      this.sendError(socket, 'INVALID_MESSAGE', 'Le message est invalide ou trop volumineux.');
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawMessage);
    } catch (error) {
      if (error instanceof SyntaxError) {
        this.sendError(socket, 'INVALID_JSON', 'Le message doit être un JSON valide.');
        return;
      }
      throw error;
    }

    const parsedMessage = clientSocketMessageSchema.safeParse(payload);
    const attachment = socket.deserializeAttachment();
    if (!parsedMessage.success || !isSocketAttachment(attachment)) {
      this.sendError(socket, 'INVALID_MESSAGE', 'Vérifie le contenu du message.');
      return;
    }
    if (attachment.protocolVersion === 2 && !attachment.handshakeComplete) {
      if (
        parsedMessage.data.type !== 'hello' ||
        parsedMessage.data.deviceId !== attachment.deviceId
      ) {
        this.closeSocket(socket, 1002, 'Protocol handshake required', 'invalid-handshake');
        return;
      }
      attachment.handshakeComplete = true;
      attachment.clientConnectionId = parsedMessage.data.connectionId;
      socket.serializeAttachment(attachment);
      socket.send(JSON.stringify({
        type: 'clock',
        data: { serverTime: Date.now() },
      }));
      if (!attachment.conversationId) await this.refreshPresenceFromContacts(attachment.userId);
      this.replayRealtimeEvents(socket, parsedMessage.data.lastCursor);
      return;
    }
    if (attachment.protocolVersion === 1 && parsedMessage.data.type === 'hello') {
      this.sendError(socket, 'PROTOCOL_MISMATCH', 'Cette version du protocole n’est pas activée.');
      return;
    }
    if (attachment.protocolVersion === 2 && parsedMessage.data.type === 'ack') {
      const matched = this.state.storage.sql.exec<{ sequence: number }>(
        'SELECT sequence FROM realtime_events WHERE event_id = ? AND sequence = ?',
        parsedMessage.data.eventId,
        parsedMessage.data.sequence,
      ).toArray()[0];
      if (matched) {
        attachment.lastAcknowledgedSequence = Math.max(
          attachment.lastAcknowledgedSequence,
          matched.sequence,
        );
        socket.serializeAttachment(attachment);
      }
      return;
    }
    if (parsedMessage.data.type === 'ping') {
      if (attachment.protocolVersion === 2) {
        socket.send(JSON.stringify({ type: 'pong', data: { protocolVersion: 2 } }));
      }
      return;
    }
    if (parsedMessage.data.type === 'typing') {
      const conversationId = attachment.conversationId ?? (
        attachment.protocolVersion === 2 ? parsedMessage.data.conversationId : undefined
      );
      if (!conversationId) {
        this.sendError(socket, 'INVALID_TYPING', 'Une discussion est nécessaire pour signaler la saisie.');
        return;
      }
      if (this.isRateLimited(socket, attachment)) return;
      if (attachment.protocolVersion === 2 && !attachment.conversationId) {
        const participant = await this.env.DB.prepare(
          'SELECT 1 FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1',
        ).bind(conversationId, attachment.userId).first();
        if (!participant) {
          this.sendError(socket, 'NOT_A_PARTICIPANT', 'Tu ne fais pas partie de cette discussion.');
          return;
        }
      }
      const typingEvent: InboxEvent = {
        type: 'typing',
        data: {
          userId: attachment.userId,
          isTyping: parsedMessage.data.isTyping,
          conversationId,
        },
      };
      if (attachment.protocolVersion === 2 && !attachment.conversationId) {
        await this.forwardTypingToConversation(conversationId, typingEvent);
      } else {
        await this.broadcastEvent(typingEvent, attachment.userId);
      }
      return;
    }
    if (parsedMessage.data.type === 'receipt') {
      if (attachment.protocolVersion === 2 && !attachment.conversationId) {
        const recorded = await this.forwardReceiptToConversation(attachment.userId, parsedMessage.data);
        socket.send(JSON.stringify({
          type: 'receipt_ack',
          data: {
            conversationId: parsedMessage.data.conversationId,
            throughSeq: parsedMessage.data.throughSeq,
            status: parsedMessage.data.status,
            recorded,
          },
        }));
      } else if (attachment.conversationId === parsedMessage.data.conversationId) {
        const recorded = await this.recordReceiptCursor({
          ...parsedMessage.data,
          userId: attachment.userId,
          source: parsedMessage.data.source ?? 'websocket',
        });
        socket.send(JSON.stringify({
          type: 'receipt_ack',
          data: {
            conversationId: parsedMessage.data.conversationId,
            throughSeq: parsedMessage.data.throughSeq,
            status: parsedMessage.data.status,
            recorded,
          },
        }));
      } else {
        this.sendError(socket, 'INVALID_RECEIPT', 'Le reçu de message est invalide.');
      }
      return;
    }
    if (parsedMessage.data.type === 'send_message' && !attachment.conversationId) {
      if (this.isRateLimited(socket, attachment, parsedMessage.data.clientMessageId)) return;
      const receivedAt = Date.now();
      try {
        const queued = await this.queueSenderMessage({
          ...parsedMessage.data,
          senderId: attachment.userId,
        });
        const acknowledgedAt = Date.now();
        console.info('message_send_timing', {
          clientMessageId: parsedMessage.data.clientMessageId,
          conversationId: parsedMessage.data.conversationId,
          serverReceivedAt: receivedAt,
          acknowledgedAt,
          writeMs: queued.writeMs,
          path: 'sender-do-durable-outbox',
        });
        socket.send(JSON.stringify({
          type: 'message_ack',
          data: {
            clientMessageId: parsedMessage.data.clientMessageId,
            message: queued.message,
            serverReceivedAt: receivedAt,
            acknowledgedAt,
            timings: {
              validationMs: 0,
              writeMs: queued.writeMs,
              recordReadMs: 0,
            },
          },
        }));
        this.state.waitUntil(this.flushSenderMessageOutbox().catch((error: unknown) => {
          console.error('The acknowledged message could not start background processing.', error);
        }));
      } catch (error) {
        if (error instanceof RealtimeMessageError) {
          this.sendError(socket, error.code, error.message, parsedMessage.data.clientMessageId);
          return;
        }
        console.error('The sender message could not be durably acknowledged.', error);
        this.sendError(
          socket,
          'MESSAGE_NOT_SAVED',
          'Le message n’a pas pu être envoyé. Réessaie.',
          parsedMessage.data.clientMessageId,
        );
      }
      return;
    }
    if (parsedMessage.data.type !== 'message' || !attachment.conversationId) {
      this.sendError(socket, 'INVALID_MESSAGE', 'Vérifie le contenu du message.');
      return;
    }
    if (this.isRateLimited(
      socket,
      attachment,
      parsedMessage.data.type === 'message' ? parsedMessage.data.clientMessageId : undefined,
    )) return;
    try {
      const persisted = await this.persistTextMessage(
        attachment.userId,
        attachment.conversationId,
        parsedMessage.data.clientMessageId ?? crypto.randomUUID(),
        parsedMessage.data.text,
      );
      if (!persisted.blocked) await this.deliverPersistedTextMessage(persisted, attachment.conversationId);
    } catch (error) {
      if (error instanceof RealtimeMessageError) {
        this.sendError(socket, error.code, error.message, parsedMessage.data.clientMessageId);
      } else {
        console.error('The conversation message could not be processed.', error);
        this.sendError(
          socket,
          'MESSAGE_NOT_SAVED',
          'Le message n’a pas pu être envoyé. Réessaie.',
          parsedMessage.data.type === 'message' ? parsedMessage.data.clientMessageId : undefined,
        );
      }
    }
  }

  webSocketError(socket: WebSocket, error: unknown): void {
    const attachment = socket.deserializeAttachment();
    console.error('Conversation WebSocket transport error.', {
      connectionId: isSocketAttachment(attachment) ? attachment.connectionId : undefined,
      error,
    });
    this.closeSocket(socket, 1011, 'WebSocket transport error', 'transport-error');
  }

  async webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    const attachment = socket.deserializeAttachment();
    const activeConnections = isSocketAttachment(attachment) && !attachment.conversationId
      ? this.state.getWebSockets(`user:${attachment.userId}`).filter((connectedSocket) => {
          const connected = connectedSocket.deserializeAttachment();
          return connectedSocket !== socket
            && connectedSocket.readyState === WebSocket.OPEN
            && isSocketAttachment(connected)
            && connected.userId === attachment.userId
            && !connected.conversationId;
        }).length
      : undefined;
    if (![1000, 1001, 4001, 4002, 4003, 4004].includes(code)) {
      console.warn('An unexpected conversation WebSocket closure occurred.', {
        connectionId: isSocketAttachment(attachment) ? attachment.connectionId : undefined,
        clientConnectionId: isSocketAttachment(attachment) ? attachment.clientConnectionId : undefined,
        code,
        reason,
        wasClean: _wasClean,
        initiatedBy: isSocketAttachment(attachment)
          ? attachment.closeInitiator ?? (_wasClean ? 'peer' : 'transport')
          : 'unknown',
        lifetimeMs: isSocketAttachment(attachment) ? Date.now() - attachment.connectedAt : undefined,
        activeConnections,
      });
    }
    const canAcknowledgeClose = code !== 1006;
    if (canAcknowledgeClose) {
      try {
        if (code >= 1000 && code < 5000 && ![1004, 1005, 1015].includes(code)) {
          socket.close(code, reason);
        } else {
          socket.close();
        }
      } catch (error) {
        console.warn('Could not acknowledge a conversation WebSocket close.', error);
      }
    }
    if (!isSocketAttachment(attachment)) return;
    if (attachment.conversationId) {
      const stillOnline = this.state.getWebSockets(`conversation:${attachment.conversationId}`).some((connectedSocket) => {
        const connected = connectedSocket.deserializeAttachment();
        return (
          connectedSocket.readyState === WebSocket.OPEN &&
          isSocketAttachment(connected) &&
          connected.conversationId === attachment.conversationId &&
          connected.userId === attachment.userId
        );
      });
      if (!stillOnline) {
        await this.broadcastEvent({
          type: 'presence',
          data: {
            userId: attachment.userId,
            online: false,
            conversationId: attachment.conversationId,
          },
        });
      }
      return;
    }
    const hasOpenInbox = this.state.getWebSockets(`user:${attachment.userId}`).some((connectedSocket) => {
      const connected = connectedSocket.deserializeAttachment();
      return (
        connectedSocket.readyState === WebSocket.OPEN &&
        isSocketAttachment(connected) &&
        connected.userId === attachment.userId &&
        !connected.conversationId
      );
    });
    if (!hasOpenInbox) await this.broadcastPresence(attachment.userId, false);
  }

  private async broadcastEvent(
    event: InboxEvent,
    excludeUserId?: string,
    forwardInbox = true,
    trustedInboxForward = false,
  ): Promise<Set<string>> {
    const eventId = event.eventId ?? this.getEventId(event);
    const cleanEvent: InboxEvent = {
      type: event.type,
      data: event.data,
      eventId,
    } as InboxEvent;
    if (cleanEvent.type === 'message' && forwardInbox) {
      await this.ensureConversationBlockCache(cleanEvent.data.conversationId);
    }
    if (cleanEvent.type === 'message') {
      this.state.storage.sql.exec(
        `INSERT OR REPLACE INTO receipt_messages (message_id, seq, sender_id, created_at)
         VALUES (?, ?, ?, ?)`,
        cleanEvent.data.id,
        cleanEvent.data.seq,
        cleanEvent.data.senderId,
        cleanEvent.data.createdAt,
      );
    } else if (cleanEvent.type === 'message_deleted' && cleanEvent.data.scope === 'all') {
      const deletedIds = cleanEvent.data.messageIds ?? [cleanEvent.data.messageId];
      for (const messageId of deletedIds) {
        this.state.storage.sql.exec(
          'DELETE FROM receipt_messages WHERE message_id = ?',
          messageId,
        );
      }
    }
    const sequencedEvent = isDurableEvent(cleanEvent)
      ? this.persistRealtimeEvent(cleanEvent)
      : cleanEvent;
    const deliveredTo = new Set<string>();
    for (const socket of this.state.getWebSockets()) {
      const attachment = socket.deserializeAttachment();
      if (
        (cleanEvent.type === 'presence' || cleanEvent.type === 'typing' || cleanEvent.type === 'receipt') &&
        !trustedInboxForward &&
        attachment &&
        typeof attachment === 'object' &&
        'userId' in attachment &&
        typeof attachment.userId === 'string' &&
        attachment.userId !== cleanEvent.data.userId &&
        await this.isBlockedPair(attachment.userId, cleanEvent.data.userId)
      ) continue;
      if (
        socket.readyState === WebSocket.OPEN &&
        isSocketAttachment(attachment) &&
        attachment.handshakeComplete &&
        (
          !attachment.conversationId ||
          !('conversationId' in cleanEvent.data) ||
          cleanEvent.data.conversationId === attachment.conversationId
        ) &&
        attachment.userId !== excludeUserId &&
        !(cleanEvent.type === 'blocks_updated' && cleanEvent.data.userId !== attachment.userId) &&
        !(cleanEvent.type === 'message_deleted' &&
          cleanEvent.data.scope === 'me' &&
          cleanEvent.data.targetUserId !== attachment.userId)
      ) {
        try {
          socket.send(JSON.stringify(
            attachment.protocolVersion === 2
              ? { ...sequencedEvent, protocolVersion: 2 }
              : { type: cleanEvent.type, data: cleanEvent.data },
          ));
          if (cleanEvent.type === 'group_updated') deliveredTo.add(attachment.userId);
          if (
            cleanEvent.type === 'message' &&
            attachment.userId !== cleanEvent.data.senderId
          ) {
            deliveredTo.add(attachment.userId);
          }
        } catch (error) {
          console.warn('A connected conversation could not receive an event.', error);
        }
      }
    }
    if (
      forwardInbox &&
      'conversationId' in cleanEvent.data &&
      cleanEvent.data.conversationId
    ) {
      const inboxDeliveredTo = await this.broadcastToContacts(
        this.getEventOriginUserId(cleanEvent),
        cleanEvent,
        cleanEvent.data.conversationId,
      );
      if (cleanEvent.type === 'group_updated' || cleanEvent.type === 'message') {
        for (const userId of inboxDeliveredTo) deliveredTo.add(userId);
      }
    }
    return deliveredTo;
  }

  private getEventId(event: InboxEvent): string {
    if (event.type === 'message') return `message:${event.data.id}`;
    if (event.type === 'message_status') return `message-status:${event.data.clientMessageId}`;
    if (event.type === 'group_updated') {
      return `group-avatar:${event.data.conversationId}:${event.data.avatarVersion}`;
    }
    if (event.type === 'message_deleted') {
      if ((event.data.messageIds?.length ?? 0) > 1) {
        return `message-deleted:${event.data.conversationId}:${crypto.randomUUID()}`;
      }
      return `message-deleted:${event.data.conversationId}:${event.data.messageId}`;
    }
    if (event.type === 'receipt') {
      return `receipt:${event.data.conversationId}:${event.data.throughMessageId}:${event.data.status}`;
    }
    return crypto.randomUUID();
  }

  private async publishConversationStateToUser(
    userId: string,
    conversationId: string,
    type: 'conversation_state_changed' | 'conversation_restored',
  ): Promise<void> {
    const state = await this.env.DB.prepare(
      `SELECT archived, pinned, pinned_at, muted_until, deleted_at, cleared_before_seq
       FROM participants
       WHERE conversation_id = ? AND user_id = ?
       LIMIT 1`,
    ).bind(conversationId, userId).first<{
      archived: number;
      pinned: number;
      pinned_at: string | null;
      muted_until: number | null;
      deleted_at: string | null;
      cleared_before_seq: number;
    }>();
    if (!state) return;

    const conversations = this.env.CONVERSATIONS;
    if (!conversations) throw new Error('The conversation Durable Object binding is unavailable.');
    const id = conversations.idFromName(`user:${userId}`);
    const response = await conversations.get(id, { locationHint: 'afr' }).fetch(
      new Request('https://conversation-hub/api/conversations/events', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Mboa-Inbox-Forwarded': '1',
        },
        body: JSON.stringify({
          type,
          eventId: `${type}:${conversationId}:${crypto.randomUUID()}`,
          data: {
            conversationId,
            archived: Boolean(state.archived),
            pinned: Boolean(state.pinned),
            pinnedAt: state.pinned_at,
            mutedUntil: state.muted_until,
            deletedAt: state.deleted_at,
            clearedBeforeSeq: state.cleared_before_seq,
          },
        }),
      }),
    );
    if (!response.ok) {
      throw new Error(`Conversation hub rejected state event (${response.status}).`);
    }
  }

  private persistRealtimeEvent(event: InboxEvent): InboxEvent & { eventId: string; sequence: number } {
    const eventId = event.eventId ?? this.getEventId(event);
    const eventJson = JSON.stringify({ type: event.type, data: event.data, eventId });
    const inserted = this.state.storage.sql.exec<{ sequence: number }>(
      `INSERT INTO realtime_events (event_id, event_json, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(event_id) DO NOTHING
       RETURNING sequence`,
      eventId,
      eventJson,
      Date.now(),
    ).toArray()[0];
    const existing = inserted ?? this.state.storage.sql.exec<{ sequence: number }>(
      'SELECT sequence FROM realtime_events WHERE event_id = ?',
      eventId,
    ).toArray()[0];
    if (!existing || !Number.isSafeInteger(existing.sequence)) {
      throw new Error('Durable Object storage did not return the real-time event sequence.');
    }
    if (existing.sequence % 100 === 0) {
      this.state.storage.sql.exec(
        'DELETE FROM realtime_events WHERE sequence <= ?',
        existing.sequence - 10_000,
      );
    }
    return { type: event.type, data: event.data, eventId, sequence: existing.sequence } as InboxEvent & {
      eventId: string;
      sequence: number;
    };
  }

  private replayRealtimeEvents(socket: WebSocket, lastCursor: number): void {
    const bounds = this.state.storage.sql.exec<{
      firstSequence: number | null;
      lastSequence: number;
    }>(
      `SELECT MIN(sequence) AS firstSequence, COALESCE(MAX(sequence), 0) AS lastSequence
       FROM realtime_events`,
    ).toArray()[0];
    const firstSequence = bounds?.firstSequence ?? null;
    const lastSequence = bounds?.lastSequence ?? 0;
    if (
      lastCursor > lastSequence ||
      (firstSequence !== null && lastCursor < firstSequence - 1)
    ) {
      socket.send(JSON.stringify({
        type: 'resync_required',
        data: { protocolVersion: 2, lastSequence, serverTime: Date.now() },
      }));
      return;
    }

    let cursor = lastCursor;
    while (cursor < lastSequence) {
      const rows = this.state.storage.sql.exec<{ sequence: number; event_json: string }>(
        `SELECT sequence, event_json FROM realtime_events
         WHERE sequence > ? ORDER BY sequence LIMIT 200`,
        cursor,
      ).toArray();
      if (rows.length === 0) {
        socket.send(JSON.stringify({
          type: 'resync_required',
          data: { protocolVersion: 2, lastSequence, serverTime: Date.now() },
        }));
        return;
      }
      for (const row of rows) {
        let event: unknown;
        try {
          event = JSON.parse(row.event_json);
        } catch (error) {
          if (error instanceof SyntaxError) throw new Error('Stored real-time event JSON is invalid.');
          throw error;
        }
        const parsedEvent = inboxEventEnvelopeSchema.safeParse(event);
        if (!parsedEvent.success) throw new Error('Stored real-time event does not match its schema.');
        socket.send(JSON.stringify({
          ...parsedEvent.data,
          sequence: row.sequence,
          protocolVersion: 2,
        }));
        cursor = row.sequence;
      }
    }
    socket.send(JSON.stringify({
      type: 'ready',
      data: { protocolVersion: 2, lastSequence, serverTime: Date.now() },
    }));
  }

  private isRateLimited(
    socket: WebSocket,
    attachment: SocketAttachment,
    clientMessageId?: string,
  ): boolean {
    const now = Date.now();
    if (now - attachment.rateWindowStartedAt >= 60_000) {
      attachment.rateWindowStartedAt = now;
      attachment.rateMessageCount = 0;
    }
    if (attachment.rateMessageCount >= 60) {
      socket.serializeAttachment(attachment);
      this.sendError(
        socket,
        'RATE_LIMITED',
        'Trop de messages en peu de temps. Réessaie dans une minute.',
        clientMessageId,
      );
      return true;
    }
    attachment.rateMessageCount += 1;
    socket.serializeAttachment(attachment);
    return false;
  }

  private closeSocket(
    socket: WebSocket,
    code: number,
    reason: string,
    initiatedBy: string,
  ): void {
    if (socket.readyState >= WebSocket.CLOSING) return;
    const attachment = socket.deserializeAttachment();
    if (isSocketAttachment(attachment)) {
      attachment.closeInitiator = initiatedBy;
      socket.serializeAttachment(attachment);
    }
    try {
      socket.close(code, reason);
    } catch (error) {
      console.warn('A conversation WebSocket could not be closed.', {
        connectionId: isSocketAttachment(attachment) ? attachment.connectionId : undefined,
        initiatedBy,
        error,
      });
    }
  }

  private async forwardTypingToConversation(
    conversationId: string,
    event: InboxEvent,
  ): Promise<void> {
    const namespace = (this.env as Bindings & { CONVERSATIONS?: DurableObjectNamespace })
      .CONVERSATIONS;
    if (!namespace) throw new Error('The conversation Durable Object namespace is unavailable.');
    const response = await namespace.get(
      namespace.idFromName(conversationId),
      { locationHint: 'afr' },
    ).fetch(
      new Request('https://conversation-hub/api/conversations/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
      }),
    );
    if (!response.ok) throw new Error(`Conversation hub rejected typing (${response.status}).`);
  }

  private async forwardReceiptToConversation(
    userId: string,
    receipt: Extract<z.infer<typeof clientSocketMessageSchema>, { type: 'receipt' }>,
  ): Promise<boolean> {
    const namespace = (this.env as Bindings & { CONVERSATIONS?: DurableObjectNamespace })
      .CONVERSATIONS;
    if (!namespace) throw new Error('The conversation Durable Object namespace is unavailable.');
    const response = await namespace.get(
      namespace.idFromName(receipt.conversationId),
      { locationHint: 'afr' },
    ).fetch(
      new Request(
        `https://conversation-hub/api/conversations/${encodeURIComponent(receipt.conversationId)}/record-receipt`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...receipt,
            userId,
            source: receipt.source ?? 'websocket',
          }),
        },
      ),
    );
    if (!response.ok) throw new Error(`Conversation hub rejected receipt (${response.status}).`);
    const result: unknown = await response.json();
    const parsed = z.object({ recorded: z.boolean() }).safeParse(result);
    if (!parsed.success) throw new Error('The conversation receipt response is invalid.');
    return parsed.data.recorded;
  }

  private async getConversationRecipients(conversationId: string): Promise<string[]> {
    const cached = this.state.storage.sql.exec<{ cache_json: string; expires_at: number }>(
      'SELECT cache_json, expires_at FROM realtime_cache WHERE cache_key = ?',
      'recipients',
    ).toArray()[0];
    if (cached && cached.expires_at > Date.now()) {
      const parsed = z.array(z.string().min(1)).safeParse(JSON.parse(cached.cache_json));
      if (parsed.success) return parsed.data;
      throw new Error('The cached conversation recipient list is invalid.');
    }

    const result = await this.env.DB.prepare(
      'SELECT user_id FROM participants WHERE conversation_id = ? ORDER BY user_id',
    ).bind(conversationId).all<{ user_id: string }>();
    if (!result.success) throw new Error('D1 could not load conversation recipients.');
    const recipients = result.results.map(({ user_id }) => user_id);
    this.state.storage.sql.exec(
      `INSERT INTO realtime_cache (cache_key, cache_json, expires_at)
       VALUES (?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         cache_json = excluded.cache_json,
         expires_at = excluded.expires_at`,
      'recipients',
      JSON.stringify(recipients),
      Date.now() + 24 * 60 * 60 * 1000,
    );
    return recipients;
  }

  private async getDirectContacts(userId: string): Promise<string[]> {
    const cached = this.state.storage.sql.exec<{ cache_json: string; expires_at: number }>(
      'SELECT cache_json, expires_at FROM realtime_cache WHERE cache_key = ?',
      'contacts',
    ).toArray()[0];
    if (cached && cached.expires_at > Date.now()) {
      const parsed = z.array(z.string().min(1)).safeParse(JSON.parse(cached.cache_json));
      if (parsed.success) return parsed.data;
      throw new Error('The cached direct contact list is invalid.');
    }

    const result = await this.env.DB.prepare(
      `SELECT DISTINCT peer.user_id
       FROM participants AS mine
       JOIN conversations AS conversation
         ON conversation.id = mine.conversation_id AND conversation.type = 'direct'
       JOIN participants AS peer
         ON peer.conversation_id = conversation.id AND peer.user_id != mine.user_id
       WHERE mine.user_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM blocks
           WHERE (blocker_id = ? AND blocked_id = peer.user_id)
              OR (blocker_id = peer.user_id AND blocked_id = ?)
         )
       ORDER BY peer.user_id`,
    ).bind(userId, userId, userId).all<{ user_id: string }>();
    if (!result.success) throw new Error('D1 could not load direct contacts.');
    const contacts = result.results.map(({ user_id }) => user_id);
    this.state.storage.sql.exec(
      `INSERT INTO realtime_cache (cache_key, cache_json, expires_at)
       VALUES (?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         cache_json = excluded.cache_json,
         expires_at = excluded.expires_at`,
      'contacts',
      JSON.stringify(contacts),
      Date.now() + 24 * 60 * 60 * 1000,
    );
    return contacts;
  }

  private async ensureConversationBlockCache(conversationId: string): Promise<void> {
    const cached = this.state.storage.sql.exec<{ expires_at: number }>(
      'SELECT expires_at FROM realtime_cache WHERE cache_key = ?',
      'conversation-blocks',
    ).toArray()[0];
    if (cached && cached.expires_at > Date.now()) return;
    const blockedPairs = await this.env.DB.prepare(
      `SELECT blocker_id, blocked_id
       FROM blocks
       WHERE EXISTS (
         SELECT 1 FROM participants
         WHERE conversation_id = ? AND user_id = blocks.blocker_id
       )
         AND EXISTS (
           SELECT 1 FROM participants
           WHERE conversation_id = ? AND user_id = blocks.blocked_id
         )`,
    ).bind(conversationId, conversationId).all<{
      blocker_id: string;
      blocked_id: string;
    }>();
    if (!blockedPairs.success) throw new Error('D1 could not warm conversation block relationships.');
    this.state.storage.sql.exec(
      `INSERT INTO realtime_cache (cache_key, cache_json, expires_at)
       VALUES ('conversation-blocks', ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         cache_json = excluded.cache_json,
         expires_at = excluded.expires_at`,
      JSON.stringify(blockedPairs.results.map(({ blocker_id, blocked_id }) =>
        [blocker_id, blocked_id].sort())),
      Number.MAX_SAFE_INTEGER,
    );
  }

  private async isBlockedPair(firstUserId: string, secondUserId: string): Promise<boolean> {
    if (firstUserId === secondUserId) return false;
    const pair = [firstUserId, secondUserId].sort();
    const conversationBlocks = this.state.storage.sql.exec<{
      cache_json: string;
      expires_at: number;
    }>(
      'SELECT cache_json, expires_at FROM realtime_cache WHERE cache_key = ?',
      'conversation-blocks',
    ).toArray()[0];
    if (conversationBlocks && conversationBlocks.expires_at > Date.now()) {
      const parsed = z.array(z.array(z.string().min(1)).length(2)).safeParse(
        JSON.parse(conversationBlocks.cache_json),
      );
      if (!parsed.success) throw new Error('The cached conversation block list is invalid.');
      return parsed.data.some(([blockerId, blockedId]) =>
        blockerId === pair[0] && blockedId === pair[1]);
    }
    const cacheKey = `block:${JSON.stringify(pair)}`;
    const cached = this.state.storage.sql.exec<{ cache_json: string; expires_at: number }>(
      'SELECT cache_json, expires_at FROM realtime_cache WHERE cache_key = ?',
      cacheKey,
    ).toArray()[0];
    if (cached && cached.expires_at > Date.now()) {
      const parsed = z.boolean().safeParse(JSON.parse(cached.cache_json));
      if (parsed.success) return parsed.data;
      throw new Error('The cached block relationship is invalid.');
    }

    const blocked = await hasBlockRelationFromDatabase(this.env, firstUserId, secondUserId);
    this.state.storage.sql.exec('DELETE FROM realtime_cache WHERE expires_at <= ?', Date.now());
    this.state.storage.sql.exec(
      `INSERT INTO realtime_cache (cache_key, cache_json, expires_at)
       VALUES (?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         cache_json = excluded.cache_json,
         expires_at = excluded.expires_at`,
      cacheKey,
      JSON.stringify(blocked),
      Date.now() + 24 * 60 * 60 * 1000,
    );
    return blocked;
  }

  private getEventOriginUserId(event: InboxEvent): string {
    if ('senderId' in event.data) return event.data.senderId;
    if ('actorId' in event.data) return event.data.actorId;
    if ('userId' in event.data) return event.data.userId;
    return '';
  }

  private async broadcastToContacts(
    userId: string,
    event: InboxEvent,
    conversationId?: string,
  ): Promise<Set<string>> {
    const recipients = conversationId
      ? await this.getConversationRecipients(conversationId)
      : await this.getDirectContacts(userId);
    const inboxResults = await Promise.all(recipients.map((recipientId) =>
      this.sendInboxEvent(recipientId, event, !conversationId || event.type === 'receipt')));
    const deliveredTo = new Set<string>();
    for (const inboxResult of inboxResults) {
      for (const connectedUserId of inboxResult) deliveredTo.add(connectedUserId);
    }
    return deliveredTo;
  }

  private async refreshPresenceFromContacts(userId: string): Promise<void> {
    let contacts: string[];
    try {
      contacts = await this.getDirectContacts(userId);
    } catch (error) {
      console.error('Could not load contacts to refresh their presence.', { userId, error });
      return;
    }
    const namespace = this.env.CONVERSATIONS;
    if (!namespace) {
      console.error('The conversation Durable Object namespace is unavailable for presence refresh.');
      return;
    }
    const statuses = await Promise.all(contacts.map(async (contactId) => {
      try {
        const id = namespace.idFromName(`user:${contactId}`);
        const response = await namespace.get(id, { locationHint: 'afr' }).fetch(
          new Request('https://conversation-hub/api/conversations/presence'),
        );
        if (!response.ok) throw new Error(`Could not load contact presence (${response.status}).`);
        const status = z.object({
          online: z.boolean(),
          lastSeenAt: z.string().nullable(),
        }).safeParse(await response.json());
        if (!status.success) throw new Error('The contact presence response is invalid.');
        return { userId: contactId, ...status.data };
      } catch (error) {
        console.error('Could not refresh a contact presence state.', { userId, contactId, error });
        return null;
      }
    }));
    for (const status of statuses) {
      if (!status) continue;
      await this.broadcastEvent({
        type: 'presence',
        data: status,
      }, undefined, false, true);
    }
  }

  private async getLastSeenAt(): Promise<string | null> {
    const timestamp = await this.state.storage.get<number>('lastSeenAt');
    return typeof timestamp === 'number' && Number.isFinite(timestamp)
      ? new Date(timestamp).toISOString()
      : null;
  }

  private async resumeMessages(
    socket: WebSocket,
    conversationId: string,
    userId: string,
    lastMessageId: string | null,
  ): Promise<void> {
    if (lastMessageId && /^\d+$/.test(lastMessageId)) {
      const syncCursor = Number(lastMessageId);
      if (!Number.isSafeInteger(syncCursor)) return;
      await this.resumeFromSyncCursor(socket, conversationId, userId, syncCursor);
      return;
    }
    try {
      const cursor = lastMessageId
        ? await this.env.DB.prepare(
            `SELECT messages.created_at
             FROM messages
             JOIN participants AS mine
               ON mine.conversation_id = messages.conversation_id AND mine.user_id = ?
             WHERE messages.id = ? AND messages.conversation_id = ?
               AND messages.seq > mine.cleared_before_seq
             LIMIT 1`,
          )
            .bind(userId, lastMessageId, conversationId)
            .first<{ created_at: string }>()
        : null;
      if (lastMessageId && !cursor) return;
      const result = await (
        cursor
          ? this.env.DB.prepare(
              `SELECT m.id, m.conversation_id, m.seq, m.sender_id, m.body, m.created_at,
                      m.deleted_for_all, m.deleted_by,
                      m.message_type, ${messageMediaJsonSql},
                      m.client_message_id, m.reply_to_id,
                      story.id AS story_id, m.shared_post_id, story.type AS story_type, story.body AS story_body,
                      story.caption AS story_caption, story.background_color AS story_background_color,
                      reply.body AS reply_body, reply.sender_id AS reply_sender_id,
                      reply.deleted_for_all AS reply_deleted_for_all,
                      CASE
                        WHEN EXISTS (
                          SELECT 1 FROM participants AS peer
                          WHERE peer.conversation_id = m.conversation_id
                            AND peer.user_id != m.sender_id
                            AND peer.cleared_before_seq < m.seq
                        )
                        AND NOT EXISTS (
                          SELECT 1 FROM participants AS reader
                          WHERE reader.conversation_id = m.conversation_id
                            AND reader.user_id != m.sender_id
                            AND reader.cleared_before_seq < m.seq
                            AND (
                              reader.last_read_seq < m.seq
                              OR EXISTS (
                                SELECT 1 FROM blocks AS block
                                WHERE (block.blocker_id = m.sender_id AND block.blocked_id = reader.user_id)
                                   OR (block.blocker_id = reader.user_id AND block.blocked_id = m.sender_id)
                              )
                            )
                        ) THEN 'read'
                        WHEN EXISTS (
                          SELECT 1 FROM participants AS peer
                          WHERE peer.conversation_id = m.conversation_id
                            AND peer.user_id != m.sender_id
                            AND peer.cleared_before_seq < m.seq
                        )
                        AND NOT EXISTS (
                          SELECT 1 FROM participants AS reader
                          WHERE reader.conversation_id = m.conversation_id
                            AND reader.user_id != m.sender_id
                            AND reader.cleared_before_seq < m.seq
                            AND (
                              reader.last_delivered_seq < m.seq
                              OR EXISTS (
                                SELECT 1 FROM blocks AS block
                                WHERE (block.blocker_id = m.sender_id AND block.blocked_id = reader.user_id)
                                   OR (block.blocker_id = reader.user_id AND block.blocked_id = m.sender_id)
                              )
                            )
                        ) THEN 'delivered'
                        ELSE 'sent'
                      END AS delivery_status,
                      EXISTS (
                        SELECT 1 FROM message_listens AS listens
                        WHERE listens.message_id = m.id AND listens.user_id != m.sender_id
                      ) AS listened
               FROM messages AS m
               JOIN participants AS mine
                 ON mine.conversation_id = m.conversation_id AND mine.user_id = ?
               LEFT JOIN messages AS reply
                 ON reply.id = m.reply_to_id AND reply.conversation_id = m.conversation_id
               LEFT JOIN stories AS story ON story.id = m.story_id
               WHERE m.conversation_id = ?
                 AND m.seq > mine.cleared_before_seq
                 AND NOT EXISTS (
                   SELECT 1 FROM message_suppressions AS suppression
                   WHERE suppression.message_id = m.id AND suppression.user_id = ?
                 )
                 AND (m.created_at, m.id) > (?, ?)
               ORDER BY m.created_at, m.id
               LIMIT 100`,
            ).bind(userId, conversationId, userId, cursor.created_at, lastMessageId)
          : this.env.DB.prepare(
              `SELECT m.id, m.conversation_id, m.seq, m.sender_id, m.body, m.created_at,
                      m.deleted_for_all, m.deleted_by,
                      m.message_type, ${messageMediaJsonSql},
                      m.client_message_id, m.reply_to_id,
                      story.id AS story_id, m.shared_post_id, story.type AS story_type, story.body AS story_body,
                      story.caption AS story_caption, story.background_color AS story_background_color,
                      reply.body AS reply_body, reply.sender_id AS reply_sender_id,
                      reply.deleted_for_all AS reply_deleted_for_all,
                      CASE
                        WHEN EXISTS (
                          SELECT 1 FROM participants AS peer
                          WHERE peer.conversation_id = m.conversation_id
                            AND peer.user_id != m.sender_id
                            AND peer.cleared_before_seq < m.seq
                        )
                        AND NOT EXISTS (
                          SELECT 1 FROM participants AS reader
                          WHERE reader.conversation_id = m.conversation_id
                            AND reader.user_id != m.sender_id
                            AND reader.cleared_before_seq < m.seq
                            AND (
                              reader.last_read_seq < m.seq
                              OR EXISTS (
                                SELECT 1 FROM blocks AS block
                                WHERE (block.blocker_id = m.sender_id AND block.blocked_id = reader.user_id)
                                   OR (block.blocker_id = reader.user_id AND block.blocked_id = m.sender_id)
                              )
                            )
                        ) THEN 'read'
                        WHEN EXISTS (
                          SELECT 1 FROM participants AS peer
                          WHERE peer.conversation_id = m.conversation_id
                            AND peer.user_id != m.sender_id
                            AND peer.cleared_before_seq < m.seq
                        )
                        AND NOT EXISTS (
                          SELECT 1 FROM participants AS reader
                          WHERE reader.conversation_id = m.conversation_id
                            AND reader.user_id != m.sender_id
                            AND reader.cleared_before_seq < m.seq
                            AND (
                              reader.last_delivered_seq < m.seq
                              OR EXISTS (
                                SELECT 1 FROM blocks AS block
                                WHERE (block.blocker_id = m.sender_id AND block.blocked_id = reader.user_id)
                                   OR (block.blocker_id = reader.user_id AND block.blocked_id = m.sender_id)
                              )
                            )
                        ) THEN 'delivered'
                        ELSE 'sent'
                      END AS delivery_status,
                      EXISTS (
                        SELECT 1 FROM message_listens AS listens
                        WHERE listens.message_id = m.id AND listens.user_id != m.sender_id
                      ) AS listened
               FROM messages AS m
               JOIN participants AS mine
                 ON mine.conversation_id = m.conversation_id AND mine.user_id = ?
               LEFT JOIN messages AS reply
                 ON reply.id = m.reply_to_id AND reply.conversation_id = m.conversation_id
               LEFT JOIN stories AS story ON story.id = m.story_id
               WHERE m.conversation_id = ?
                 AND m.seq > mine.cleared_before_seq
                 AND NOT EXISTS (
                   SELECT 1 FROM message_suppressions AS suppression
                   WHERE suppression.message_id = m.id AND suppression.user_id = ?
                 )
               ORDER BY m.created_at DESC, m.id DESC
               LIMIT 100`,
            ).bind(userId, conversationId, userId)
      ).all<{
          id: string;
          conversation_id: string;
          seq: number;
          sender_id: string;
          body: string;
          deleted_for_all: number;
          deleted_by: string | null;
          created_at: string;
          message_type: 'text' | 'audio' | 'image' | 'video' | 'document' | 'album';
          media_json: string;
          client_message_id: string | null;
          reply_to_id: string | null;
          story_id: string | null;
          shared_post_id: string | null;
          story_type: 'photo' | 'video' | 'text' | null;
          story_body: string | null;
          story_caption: string | null;
          story_background_color: string | null;
          reply_body: string | null;
          reply_sender_id: string | null;
          reply_deleted_for_all: number | null;
          delivery_status: 'sent' | 'delivered' | 'read';
          listened: number;
        }>();
      if (!result.success) throw new Error('D1 could not resume conversation messages.');
      for (const message of result.results) {
        if (socket.readyState !== WebSocket.OPEN) return;
        let media: unknown;
        try {
          media = parseStoredMessageMedia(message.media_json);
        } catch (error) {
          if (error instanceof SyntaxError) throw new Error('D1 returned invalid media data during WebSocket resumption.');
          throw error;
        }
        socket.send(JSON.stringify({
          type: 'message',
          data: {
            id: message.id,
            conversationId: message.conversation_id,
            seq: message.seq,
            senderId: message.sender_id,
            text: message.deleted_for_all ? '' : message.body,
            ...(message.deleted_for_all ? { deletedForAll: true } : {}),
            ...(message.deleted_for_all && message.deleted_by
              ? { deletedByUserId: message.deleted_by }
              : {}),
            type: message.message_type,
            media,
            createdAt: message.created_at,
            clientMessageId: message.client_message_id,
            status: message.delivery_status,
            listened: Boolean(message.listened),
            replyTo: message.reply_to_id
              ? {
                  id: message.reply_to_id,
                  text: message.reply_deleted_for_all ? '' : message.reply_body ?? '',
                  senderId: message.reply_sender_id ?? '',
                  ...(message.reply_deleted_for_all ? { deletedForAll: true } : {}),
                }
              : null,
            storyPreview: message.story_id
              ? {
                  id: message.story_id,
                  type: message.story_type ?? 'text',
                  text: message.story_body,
                  caption: message.story_caption,
                  backgroundColor: message.story_background_color,
                }
              : null,
            sharedPostId: message.shared_post_id,
          },
        }));
      }
    } catch (error) {
      console.error('Could not resume conversation messages.', error);
      this.sendError(socket, 'RESUME_FAILED', 'Impossible de reprendre les messages manqués.');
    }
  }

  private async resumeFromSyncCursor(
    socket: WebSocket,
    conversationId: string,
    userId: string,
    cursor: number,
  ): Promise<void> {
    try {
      const changes = await this.env.DB.prepare(
        `SELECT id, entity_id, operation
         FROM sync_events
         WHERE user_id = ? AND conversation_id = ? AND entity_type = 'message' AND id > ?
         ORDER BY id
         LIMIT 100`,
      ).bind(userId, conversationId, cursor).all<{
        id: number;
        entity_id: string;
        operation: 'upsert' | 'delete';
      }>();
      if (!changes.success) throw new Error('D1 could not resume conversation events.');
      for (const change of changes.results) {
        if (change.operation === 'delete') {
          socket.send(JSON.stringify({
            type: 'message_deleted',
            data: {
              conversationId,
              messageId: change.entity_id,
              userId,
              scope: 'me',
              targetUserId: userId,
            },
          }));
          continue;
        }

        const message = await this.env.DB.prepare(
          `SELECT m.id, m.conversation_id, m.seq, m.sender_id, m.body, m.created_at,
                  m.deleted_for_all, m.deleted_by,
                  m.client_message_id, m.reply_to_id,
                  reply.body AS reply_body, reply.sender_id AS reply_sender_id,
                  reply.deleted_for_all AS reply_deleted_for_all,
                  story.id AS story_id, m.shared_post_id, story.type AS story_type, story.body AS story_body,
                  story.caption AS story_caption, story.background_color AS story_background_color,
                  (SELECT COALESCE(
                    json_group_array(json_object('emoji', r.emoji, 'userId', r.user_id)),
                    '[]'
                  ) FROM message_reactions AS r WHERE r.message_id = m.id) AS reactions
           FROM messages AS m
           JOIN participants AS mine
             ON mine.conversation_id = m.conversation_id AND mine.user_id = ?
           LEFT JOIN messages AS reply
             ON reply.id = m.reply_to_id AND reply.conversation_id = m.conversation_id
           LEFT JOIN stories AS story ON story.id = m.story_id
           WHERE m.id = ? AND m.conversation_id = ?
             AND m.seq > mine.cleared_before_seq
             AND NOT EXISTS (
               SELECT 1 FROM message_suppressions AS suppression
               WHERE suppression.message_id = m.id AND suppression.user_id = ?
             )
           LIMIT 1`,
        ).bind(userId, change.entity_id, conversationId, userId).first<{
          id: string;
          conversation_id: string;
          seq: number;
          sender_id: string;
          body: string;
          deleted_for_all: number;
          deleted_by: string | null;
          created_at: string;
          client_message_id: string | null;
          reply_to_id: string | null;
          reply_body: string | null;
          reply_sender_id: string | null;
          reply_deleted_for_all: number | null;
          story_id: string | null;
          shared_post_id: string | null;
          story_type: 'photo' | 'video' | 'text' | null;
          story_body: string | null;
          story_caption: string | null;
          story_background_color: string | null;
          reactions: string;
        }>();
        if (!message) continue;
        if (message.deleted_for_all) {
          socket.send(JSON.stringify({
            type: 'message_deleted',
            data: {
              conversationId,
              messageId: message.id,
              messageIds: [message.id],
              userId: message.deleted_by ?? userId,
              scope: 'all',
            },
          }));
          continue;
        }
        let reactions: unknown;
        try {
          reactions = JSON.parse(message.reactions);
        } catch (error) {
          if (error instanceof SyntaxError) throw new Error('D1 returned invalid reaction JSON.');
          throw error;
        }
        const parsedReactions = z.array(z.object({
          emoji: z.enum(['❤️', '😂', '👍', '🙏', '😮', '😢']),
          userId: z.string(),
        })).safeParse(reactions);
        if (!parsedReactions.success) throw new Error('D1 returned invalid reaction data.');
        socket.send(JSON.stringify({
          type: 'message',
          data: {
            id: message.id,
            conversationId: message.conversation_id,
            seq: message.seq,
            senderId: message.sender_id,
            text: message.body,
            createdAt: message.created_at,
            clientMessageId: message.client_message_id ?? undefined,
            replyTo: message.reply_to_id ? {
              id: message.reply_to_id,
              text: message.reply_body ?? '',
              senderId: message.reply_sender_id ?? '',
            } : null,
            storyPreview: message.story_id ? {
              id: message.story_id,
              type: message.story_type ?? 'text',
              text: message.story_body,
              caption: message.story_caption,
              backgroundColor: message.story_background_color,
            } : null,
            sharedPostId: message.shared_post_id,
            reactions: parsedReactions.data,
            status: 'sent',
          },
        }));
      }
    } catch (error) {
      console.error('Failed to resume conversation events from the offline sync cursor.', error);
    }
  }

  private async resumeInboxFromSyncCursor(
    socket: WebSocket,
    userId: string,
    cursor: number,
  ): Promise<void> {
    try {
      const result = await this.env.DB.prepare(
        `SELECT DISTINCT conversation_id
         FROM sync_events
         WHERE user_id = ? AND entity_type = 'message' AND id > ?
           AND conversation_id IS NOT NULL
         ORDER BY conversation_id
         LIMIT 100`,
      ).bind(userId, cursor).all<{ conversation_id: string }>();
      if (!result.success) throw new Error('D1 could not resume inbox events.');
      await Promise.all(result.results.map(({ conversation_id }) =>
        this.resumeFromSyncCursor(socket, conversation_id, userId, cursor)));
    } catch (error) {
      console.error('Failed to resume inbox events from the offline sync cursor.', error);
    }
  }

  private async sendInboxEvent(
    userId: string,
    event: InboxEvent,
    contactsFiltered = false,
  ): Promise<Set<string>> {
    const deliveredTo = new Set<string>();
    const namespace = (this.env as Bindings & { CONVERSATIONS?: DurableObjectNamespace })
      .CONVERSATIONS;
    if (!namespace) throw new Error('The conversation Durable Object namespace is unavailable.');
    const id = namespace.idFromName(`user:${userId}`);
    const response = await namespace.get(id, { locationHint: 'afr' }).fetch(
      new Request('https://conversation-hub/api/conversations/events', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Mboa-Inbox-Forwarded': '1',
          ...(contactsFiltered ? { 'X-Mboa-Contacts-Filtered': '1' } : {}),
        },
        body: JSON.stringify(event),
      }),
    );
    if (!response.ok) throw new Error(`Inbox hub rejected event (${response.status}).`);
    if (event.type === 'group_updated' || event.type === 'message') {
      const result = await response.json() as { onlineUserIds?: unknown };
      if (Array.isArray(result.onlineUserIds)) {
        for (const connectedUserId of result.onlineUserIds) {
          if (typeof connectedUserId === 'string') deliveredTo.add(connectedUserId);
        }
      }
    }
    return deliveredTo;
  }

  private async broadcastPresence(userId: string, online: boolean): Promise<void> {
    const lastSeenAt = online ? await this.getLastSeenAt() : new Date().toISOString();
    if (!online) await this.state.storage.put('lastSeenAt', Date.now());
    try {
      await this.broadcastToContacts(userId, {
        type: 'presence',
        data: { userId, online, lastSeenAt },
      });
    } catch (error) {
      console.error('Presence state changed but could not be broadcast to contacts.', { userId, online, error });
    }
  }

  private sendError(
    socket: WebSocket,
    code: string,
    message: string,
    clientMessageId?: string,
  ): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({
      type: 'error',
      data: { code, message, ...(clientMessageId ? { clientMessageId } : {}) },
    }));
  }
}
