import type { ExecutionContext } from '@cloudflare/workers-types';
import type { WorkerBindings } from '../env';
import { ApiError } from '../errors';
import { purgeOrphanedMedia } from '../routes/media';

export type MessageDeletionScope = 'me' | 'all';
export type MessageDeletionRefusal = {
  id: string;
  reason:
    | 'MESSAGE_NOT_FOUND'
    | 'MESSAGE_DELETE_FORBIDDEN'
    | 'DELETE_WINDOW_EXPIRED'
    | 'STATE_CHANGED'
    | 'BULK_ABORTED';
};

type MessageDeletionRecord = {
  id: string;
  conversation_id: string;
  sender_id: string;
  created_at: string;
  deleted_for_all: number;
  deleted_by: string | null;
  suppressed_for_me: number;
  conversation_type: 'direct' | 'group';
  role: 'member' | 'admin';
};

const defaultDeleteWindowMs = 2 * 60 * 60 * 1000;
const deleteRateWindowMs = 60 * 1000;
const deleteRateLimit = 20;

function getDeleteWindowMs(env: WorkerBindings): number {
  if (env.MESSAGE_DELETE_WINDOW_MS === undefined) return defaultDeleteWindowMs;
  const value = Number(env.MESSAGE_DELETE_WINDOW_MS);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('MESSAGE_DELETE_WINDOW_MS must be a non-negative safe integer.');
  }
  return value;
}

export async function consumeMessageDeletionRateLimit(env: WorkerBindings, userId: string): Promise<void> {
  const now = Date.now();
  const result = await env.DB.prepare(
    `INSERT INTO message_delete_rate_limits (user_id, window_started_at, request_count)
     VALUES (?, ?, 1)
     ON CONFLICT(user_id) DO UPDATE SET
       window_started_at = CASE
         WHEN message_delete_rate_limits.window_started_at <= ? THEN excluded.window_started_at
         ELSE message_delete_rate_limits.window_started_at
       END,
       request_count = CASE
         WHEN message_delete_rate_limits.window_started_at <= ? THEN 1
         ELSE message_delete_rate_limits.request_count + 1
       END
     WHERE message_delete_rate_limits.window_started_at <= ?
        OR message_delete_rate_limits.request_count < ?`,
  ).bind(
    userId,
    now,
    now - deleteRateWindowMs,
    now - deleteRateWindowMs,
    now - deleteRateWindowMs,
    deleteRateLimit,
  ).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier la limite de suppression.');
  if (result.meta.changes !== 1) {
    throw new ApiError(429, 'DELETE_RATE_LIMITED', 'Trop de suppressions. Réessaie dans une minute.');
  }
}

async function broadcastMessageDeleted(
  env: WorkerBindings,
  messages: MessageDeletionRecord[],
  userId: string,
  scope: MessageDeletionScope,
): Promise<void> {
  const grouped = new Map<string, MessageDeletionRecord[]>();
  for (const message of messages) {
    const group = grouped.get(message.conversation_id) ?? [];
    group.push(message);
    grouped.set(message.conversation_id, group);
  }
  for (const [conversationId, group] of grouped) {
    const messageIds = group.map((message) => message.id);
    const namespaceId = env.CONVERSATIONS.idFromName(conversationId);
    const response = await env.CONVERSATIONS.get(namespaceId).fetch(
      new Request('https://conversation-hub/api/conversations/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'message_deleted',
          data: {
            conversationId,
            messageId: messageIds[0],
            messageIds,
            userId,
            scope,
            ...(scope === 'me' ? { targetUserId: userId } : {}),
          },
        }),
      }),
    );
    if (!response.ok) throw new Error(`Conversation hub rejected deletion event (${response.status}).`);
  }
}

export async function deleteMessages(
  env: WorkerBindings,
  executionContext: Pick<ExecutionContext, 'waitUntil'>,
  userId: string,
  messageIds: string[],
  scope: MessageDeletionScope,
  expectedConversationId?: string,
): Promise<{ deleted: string[]; refused: MessageDeletionRefusal[]; scope: MessageDeletionScope }> {
  const uniqueIds = [...new Set(messageIds)];
  if (uniqueIds.length === 0 || uniqueIds.length > 100) {
    throw new ApiError(400, 'INVALID_MESSAGE_IDS', 'Sélectionne entre 1 et 100 messages.');
  }

  const placeholders = uniqueIds.map(() => '?').join(', ');
  const query = await env.DB.prepare(
    `SELECT m.id, m.conversation_id, m.sender_id, m.created_at, m.deleted_for_all, m.deleted_by,
            EXISTS (
              SELECT 1 FROM message_suppressions AS suppression
              WHERE suppression.message_id = m.id AND suppression.user_id = ?
            ) AS suppressed_for_me,
            c.type AS conversation_type, mine.role
     FROM messages AS m
     JOIN conversations AS c ON c.id = m.conversation_id
     JOIN participants AS mine ON mine.conversation_id = m.conversation_id AND mine.user_id = ?
     WHERE m.id IN (${placeholders}) AND (? IS NULL OR m.conversation_id = ?)`,
  ).bind(userId, userId, ...uniqueIds, expectedConversationId ?? null, expectedConversationId ?? null)
    .all<MessageDeletionRecord>();
  if (!query.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier les autorisations de suppression.');

  const messagesById = new Map(query.results.map((message) => [message.id, message]));
  const refused: MessageDeletionRefusal[] = [];
  const eligible: MessageDeletionRecord[] = [];
  const alreadyDeleted: string[] = [];
  const now = Date.now();
  const deleteWindowMs = scope === 'all' ? getDeleteWindowMs(env) : 0;

  for (const messageId of uniqueIds) {
    const message = messagesById.get(messageId);
    if (!message) {
      refused.push({ id: messageId, reason: 'MESSAGE_NOT_FOUND' });
      continue;
    }
    if (scope === 'me') {
      if (message.deleted_for_all || message.suppressed_for_me) alreadyDeleted.push(message.id);
      else eligible.push(message);
      continue;
    }
    if (message.deleted_for_all) {
      alreadyDeleted.push(message.id);
      continue;
    }
    const isSender = message.sender_id === userId;
    const isGroupAdmin = message.conversation_type === 'group' && message.role === 'admin';
    if (!isSender && !isGroupAdmin) {
      refused.push({ id: message.id, reason: 'MESSAGE_DELETE_FORBIDDEN' });
      continue;
    }
    if (isSender) {
      const createdAt = Date.parse(message.created_at);
      if (!Number.isFinite(createdAt) || now - createdAt > deleteWindowMs) {
        refused.push({ id: message.id, reason: 'DELETE_WINDOW_EXPIRED' });
        continue;
      }
    }
    eligible.push(message);
  }

  if (uniqueIds.length > 1 && refused.length) {
    refused.push(...eligible.map((message) => ({ id: message.id, reason: 'BULK_ABORTED' as const })));
    return { deleted: alreadyDeleted, refused, scope };
  }

  if (!eligible.length) return { deleted: alreadyDeleted, refused, scope };
  await consumeMessageDeletionRateLimit(env, userId);

  const idsJson = JSON.stringify(eligible.map((message) => message.id));
  let affected = eligible;
  if (scope === 'me') {
    const result = await env.DB.prepare(
      `INSERT OR IGNORE INTO message_suppressions (message_id, user_id)
       SELECT message.id, ?
       FROM messages AS message
       WHERE message.id IN (SELECT value FROM json_each(?))
         AND message.deleted_for_all = 0
         AND NOT EXISTS (
           SELECT 1 FROM message_suppressions AS suppression
           WHERE suppression.message_id = message.id AND suppression.user_id = ?
         )`,
    ).bind(userId, idsJson, userId).run();
    if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de masquer ces messages.');
    if (result.meta.changes === 0) affected = [];
  } else {
    const deletedAt = new Date().toISOString();
    const cutoff = new Date(now - deleteWindowMs).toISOString();
    const results = await env.DB.batch([
      env.DB.prepare(
        `UPDATE messages
         SET deleted_for_all = 1, deleted_at = ?, deleted_by = ?,
             body = 'Ce message a été supprimé', media_url = NULL,
             message_type = 'text', story_id = NULL, reply_to_id = NULL,
             delivered_at = NULL
         WHERE id IN (SELECT value FROM json_each(?))
           AND deleted_for_all = 0
           AND EXISTS (
             SELECT 1 FROM conversations AS conversation
             JOIN participants AS actor
               ON actor.conversation_id = conversation.id AND actor.user_id = ?
             WHERE conversation.id = messages.conversation_id
               AND (
                 messages.sender_id = ?
                 OR (conversation.type = 'group' AND actor.role = 'admin')
               )
           )
           AND (messages.sender_id != ? OR messages.created_at >= ?)`,
      ).bind(deletedAt, userId, idsJson, userId, userId, userId, cutoff),
      env.DB.prepare(
        `INSERT INTO media_cleanup (media_key, thumb_key)
         SELECT media_key, thumb_key FROM media
         WHERE message_id IN (SELECT value FROM json_each(?))
           AND EXISTS (
             SELECT 1 FROM messages
             WHERE messages.id = media.message_id
               AND messages.deleted_for_all = 1
               AND messages.deleted_at = ?
               AND messages.deleted_by = ?
           )`,
      ).bind(idsJson, deletedAt, userId),
      env.DB.prepare(
        `DELETE FROM media
         WHERE message_id IN (SELECT value FROM json_each(?))
           AND EXISTS (
             SELECT 1 FROM messages
             WHERE messages.id = media.message_id
               AND messages.deleted_for_all = 1
               AND messages.deleted_at = ?
               AND messages.deleted_by = ?
           )`,
      ).bind(idsJson, deletedAt, userId),
      env.DB.prepare(
        `DELETE FROM message_reactions
         WHERE message_id IN (SELECT value FROM json_each(?))
           AND EXISTS (
             SELECT 1 FROM messages
             WHERE messages.id = message_reactions.message_id
               AND messages.deleted_for_all = 1
               AND messages.deleted_at = ?
               AND messages.deleted_by = ?
           )`,
      ).bind(idsJson, deletedAt, userId),
      env.DB.prepare(
        `DELETE FROM message_listens
         WHERE message_id IN (SELECT value FROM json_each(?))
           AND EXISTS (
             SELECT 1 FROM messages
             WHERE messages.id = message_listens.message_id
               AND messages.deleted_for_all = 1
               AND messages.deleted_at = ?
               AND messages.deleted_by = ?
           )`,
      ).bind(idsJson, deletedAt, userId),
    ]);
    if (results.some((result) => !result.success)) {
      throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de supprimer ces messages pour tous.');
    }
    executionContext.waitUntil(purgeOrphanedMedia(env).catch((error: unknown) => {
      console.error('Deleted message media could not be removed from R2.', error);
    }));

    const updated = await env.DB.prepare(
      `SELECT id, conversation_id, sender_id, created_at, deleted_for_all, deleted_by,
              0 AS suppressed_for_me, 'group' AS conversation_type, 'member' AS role
       FROM messages
       WHERE id IN (SELECT value FROM json_each(?))
         AND deleted_for_all = 1 AND deleted_by = ? AND deleted_at = ?`,
    ).bind(idsJson, userId, deletedAt).all<MessageDeletionRecord>();
    if (!updated.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier les suppressions.');
    affected = updated.results;
    const changedIds = new Set(affected.map((message) => message.id));
    for (const message of eligible) {
      if (changedIds.has(message.id)) continue;
      const current = await env.DB.prepare(
        'SELECT deleted_for_all FROM messages WHERE id = ? LIMIT 1',
      ).bind(message.id).first<{ deleted_for_all: number }>();
      if (current?.deleted_for_all) alreadyDeleted.push(message.id);
      else refused.push({ id: message.id, reason: 'STATE_CHANGED' });
    }
  }

  if (affected.length) await broadcastMessageDeleted(env, affected, userId, scope);
  return {
    deleted: [...new Set([...alreadyDeleted, ...affected.map((message) => message.id)])],
    refused,
    scope,
  };
}
