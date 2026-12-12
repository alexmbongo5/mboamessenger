import type { WorkerBindings } from '../env';

async function invalidateCache(
  env: WorkerBindings,
  name: string,
  path: 'contacts' | 'recipients' | 'blocks',
): Promise<void> {
  const id = env.CONVERSATIONS.idFromName(name);
  const response = await env.CONVERSATIONS.get(id, { locationHint: 'afr' }).fetch(
    new Request(`https://conversation-hub/api/conversations/cache/invalidate-${path}`, {
      method: 'POST',
    }),
  );
  if (!response.ok) {
    throw new Error(`The realtime ${path} cache could not be invalidated (${response.status}).`);
  }
}

export async function invalidateUserContactCache(
  env: WorkerBindings,
  userId: string,
): Promise<void> {
  await invalidateCache(env, `user:${userId}`, 'contacts');
}

export async function invalidateConversationRecipientCache(
  env: WorkerBindings,
  conversationId: string,
): Promise<void> {
  await invalidateCache(env, conversationId, 'recipients');
}

export async function warmConversationMessageSequence(
  env: WorkerBindings,
  conversationId: string,
  userId: string,
  messages: Array<{ id: string; seq: number; senderId: string; createdAt: string }> = [],
): Promise<void> {
  const conversation = await env.DB.prepare(
    'SELECT last_message_seq FROM conversations WHERE id = ? LIMIT 1',
  ).bind(conversationId).first<{ last_message_seq: number }>();
  if (!conversation) throw new Error('D1 could not find the conversation sequence to warm.');
  const id = env.CONVERSATIONS.idFromName(conversationId);
  const response = await env.CONVERSATIONS.get(id, { locationHint: 'afr' }).fetch(
    new Request(`https://conversation-hub/api/conversations/${encodeURIComponent(conversationId)}/warm-message-sequence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId,
        userId,
        lastMessageSeq: conversation.last_message_seq,
        messages,
      }),
    }),
  );
  if (!response.ok) {
    throw new Error(`The realtime message sequence could not be warmed (${response.status}).`);
  }
}

export async function cacheConversationReceiptMessages(
  env: WorkerBindings,
  conversationId: string,
  messages: Array<{ id: string; seq: number; senderId: string; createdAt: string }>,
): Promise<void> {
  const id = env.CONVERSATIONS.idFromName(conversationId);
  const response = await env.CONVERSATIONS.get(id, { locationHint: 'afr' }).fetch(
    new Request(`https://conversation-hub/api/conversations/${encodeURIComponent(conversationId)}/cache-receipt-messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId, messages }),
    }),
  );
  if (!response.ok) {
    throw new Error(`The receipt message cache could not be updated (${response.status}).`);
  }
}

export async function recordConversationReceipt(
  env: WorkerBindings,
  conversationId: string,
  userId: string,
  throughMessageId: string,
  status: 'delivered' | 'read',
  throughSeq?: number,
): Promise<boolean> {
  const id = env.CONVERSATIONS.idFromName(conversationId);
  const response = await env.CONVERSATIONS.get(id, { locationHint: 'afr' }).fetch(
    new Request(`https://conversation-hub/api/conversations/${encodeURIComponent(conversationId)}/record-receipt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId,
        userId,
        throughMessageId,
        status,
        ...(throughSeq === undefined ? {} : { throughSeq }),
      }),
    }),
  );
  if (!response.ok) {
    throw new Error(`The realtime receipt could not be recorded (${response.status}).`);
  }
  const result: unknown = await response.json();
  if (
    typeof result !== 'object' ||
    result === null ||
    !('recorded' in result) ||
    typeof result.recorded !== 'boolean'
  ) {
    throw new Error('The realtime receipt response is invalid.');
  }
  return result.recorded;
}

export async function scheduleMessageDeliveryPush(
  env: WorkerBindings,
  input: {
    conversationId: string;
    messageId: string;
    senderId: string;
    sequence: number;
    type: string;
    text: string;
  },
): Promise<void> {
  const id = env.CONVERSATIONS.idFromName(input.conversationId);
  const response = await env.CONVERSATIONS.get(id, { locationHint: 'afr' }).fetch(
    new Request(
      `https://conversation-hub/api/conversations/${encodeURIComponent(input.conversationId)}/queue-delivery-push`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    ),
  );
  if (response.status !== 202) {
    throw new Error(`The message delivery push could not be queued (${response.status}).`);
  }
}

export async function reserveConversationMessageSequence(
  env: WorkerBindings,
  conversationId: string,
): Promise<number> {
  const id = env.CONVERSATIONS.idFromName(conversationId);
  const response = await env.CONVERSATIONS.get(id, { locationHint: 'afr' }).fetch(
    new Request(`https://conversation-hub/api/conversations/${encodeURIComponent(conversationId)}/reserve-message-sequence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId }),
    }),
  );
  if (!response.ok) {
    throw new Error(`The realtime message sequence could not be reserved (${response.status}).`);
  }
  const payload: unknown = await response.json();
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('sequence' in payload) ||
    typeof payload.sequence !== 'number' ||
    !Number.isSafeInteger(payload.sequence) ||
    payload.sequence < 1
  ) {
    throw new Error('The realtime message sequence response is invalid.');
  }
  return payload.sequence;
}

export async function invalidateBlockRelationshipCaches(
  env: WorkerBindings,
  firstUserId: string,
  secondUserId: string,
): Promise<void> {
  const sharedConversations = await env.DB.prepare(
    `SELECT DISTINCT mine.conversation_id
     FROM participants AS mine
     JOIN participants AS peer
       ON peer.conversation_id = mine.conversation_id
     WHERE mine.user_id = ? AND peer.user_id = ?`,
  ).bind(firstUserId, secondUserId).all<{ conversation_id: string }>();
  if (!sharedConversations.success) {
    throw new Error('D1 could not find shared conversations for block cache invalidation.');
  }
  const names = new Set([
    `user:${firstUserId}`,
    `user:${secondUserId}`,
    ...sharedConversations.results.map(({ conversation_id }) => conversation_id),
  ]);
  const invalidations = [...names].map((name) => () => invalidateCache(env, name, 'blocks'));
  for (let index = 0; index < invalidations.length; index += 25) {
    await Promise.all(invalidations.slice(index, index + 25).map((invalidate) => invalidate()));
  }
}
