import { Hono } from 'hono';
import type { AuthVariables, WorkerBindings } from '../env';
import { parseStoredMessageMedia } from '../lib/media-response';
import { requireAuthentication } from './auth';

type SyncRecord = {
  id: number;
  entity_type: 'conversation' | 'message' | 'user';
  entity_id: string;
  conversation_id: string | null;
  operation: 'upsert' | 'delete';
};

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

const syncRoutes = new Hono<{
  Bindings: WorkerBindings;
  Variables: AuthVariables;
}>();

syncRoutes.get('/', requireAuthentication, async (context) => {
  const userId = context.get('authUserId');
  const rawSince = context.req.query('since') ?? '0';
  const since = Number(rawSince);
  const rawLimit = context.req.query('limit') ?? '100';
  const limit = Number(rawLimit);
  if (!Number.isSafeInteger(since) || since < 0) {
    return context.json({ error: { code: 'INVALID_CURSOR', message: 'Le curseur de synchronisation est invalide.' } }, 400);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    return context.json({ error: { code: 'INVALID_LIMIT', message: 'La limite doit être comprise entre 1 et 200.' } }, 400);
  }

  const result = await context.env.DB.prepare(
    `SELECT id, entity_type, entity_id, conversation_id, operation
     FROM sync_events
     WHERE user_id = ? AND id > ?
     ORDER BY id
     LIMIT ?`,
  ).bind(userId, since, limit).all<SyncRecord>();
  if (!result.success) {
    return context.json({ error: { code: 'DATABASE_ERROR', message: 'Impossible de synchroniser les données.' } }, 500);
  }

  const events: {
    cursor: number;
    entity: SyncRecord['entity_type'];
    action: SyncRecord['operation'];
    data: unknown;
  }[] = [];

  for (const record of result.results) {
    if (record.operation === 'delete') {
      events.push({
        cursor: record.id,
        entity: record.entity_type,
        action: 'delete',
        data: record.entity_type === 'message'
          ? { id: record.entity_id, conversationId: record.conversation_id ?? '' }
          : { id: record.entity_id },
      });
      continue;
    }

    if (record.entity_type === 'message') {
      const message = await context.env.DB.prepare(
        `SELECT m.id, m.conversation_id, m.sender_id, m.body, m.created_at,
                  m.seq,
                  m.deleted_for_all, m.deleted_by,
                m.message_type, ${messageMediaJsonSql},
                m.reply_to_id, reply.body AS reply_body, reply.sender_id AS reply_sender_id,
                reply.deleted_for_all AS reply_deleted_for_all,
                story.id AS story_id, m.shared_post_id, story.type AS story_type, story.body AS story_body,
                story.caption AS story_caption, story.background_color AS story_background_color,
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
                END AS status,
                EXISTS (
                  SELECT 1 FROM message_listens AS listens
                  WHERE listens.message_id = m.id AND listens.user_id != m.sender_id
                ) AS listened,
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
           AND EXISTS (
             SELECT 1 FROM participants WHERE conversation_id = m.conversation_id AND user_id = ?
           )
         LIMIT 1`,
      ).bind(userId, record.entity_id, record.conversation_id, userId, userId).first<{
        id: string;
        conversation_id: string;
        seq: number;
        sender_id: string;
        body: string;
        deleted_for_all: number;
        deleted_by: string | null;
        created_at: string;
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
        status: 'sent' | 'delivered' | 'read';
        listened: number;
        reactions: string;
        message_type: 'text' | 'audio' | 'image' | 'video' | 'document' | 'album';
        media_json: string;
      }>();
      if (!message) continue;
      let reactions: unknown;
      let media: unknown;
      try {
        reactions = JSON.parse(message.reactions);
        media = parseStoredMessageMedia(message.media_json);
      } catch (error) {
        if (error instanceof SyntaxError) throw new Error('D1 returned invalid message data during synchronization.');
        throw error;
      }
      events.push({
        cursor: record.id,
        entity: 'message',
        action: 'upsert',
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
          status: message.status,
          listened: Boolean(message.listened),
          replyTo: message.reply_to_id ? {
            id: message.reply_to_id,
            text: message.reply_deleted_for_all ? '' : message.reply_body ?? '',
            senderId: message.reply_sender_id ?? '',
            ...(message.reply_deleted_for_all ? { deletedForAll: true } : {}),
          } : null,
          storyPreview: message.story_id ? {
            id: message.story_id,
            type: message.story_type ?? 'text',
            text: message.story_body,
            caption: message.story_caption,
            backgroundColor: message.story_background_color,
          } : null,
          sharedPostId: message.shared_post_id,
          reactions,
        },
      });
      continue;
    }

    if (record.entity_type === 'user') {
      const user = await context.env.DB.prepare(
        `SELECT id, username, display_name, is_verified, avatar_url, keep_archived, language
         FROM users WHERE id = ? LIMIT 1`,
      ).bind(record.entity_id).first<{
        id: string;
        username: string;
        display_name: string;
        is_verified: number;
        avatar_url: string | null;
        keep_archived: number;
        language: 'fr' | 'en';
      }>();
      if (!user) continue;
      events.push({
        cursor: record.id,
        entity: 'user',
        action: 'upsert',
        data: {
          id: user.id,
          username: user.username,
          displayName: user.display_name,
          isVerified: user.is_verified === 1,
          avatarUrl: user.avatar_url,
          keepArchived: Boolean(user.keep_archived),
          language: user.language,
        },
      });
      continue;
    }

    const conversation = await context.env.DB.prepare(
      `SELECT c.id, c.type, c.last_message_seq,
              CASE WHEN c.type = 'group' THEN COALESCE(c.title, 'Groupe')
                ELSE COALESCE((
                  SELECT u.display_name FROM participants AS peer
                  JOIN users AS u ON u.id = peer.user_id
                  WHERE peer.conversation_id = c.id AND peer.user_id != ?
                  LIMIT 1
                ), 'Discussion') END AS title,
              c.description, c.updated_at, c.avatar_version, c.group_info_permission,
              (SELECT peer.user_id FROM participants AS peer
               WHERE peer.conversation_id = c.id AND peer.user_id != ? LIMIT 1) AS peer_user_id,
              (SELECT u.is_verified FROM participants AS peer
               JOIN users AS u ON u.id = peer.user_id
               WHERE peer.conversation_id = c.id AND peer.user_id != mine.user_id LIMIT 1) AS peer_is_verified,
              (SELECT m.body FROM messages AS m INDEXED BY idx_messages_conversation_created_at_id_state
               WHERE m.conversation_id = c.id
               AND m.seq > mine.cleared_before_seq
               AND NOT EXISTS (
                 SELECT 1 FROM message_suppressions AS suppression
                 WHERE suppression.message_id = m.id AND suppression.user_id = mine.user_id
               )
               ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_message,
              (SELECT m.created_at FROM messages AS m INDEXED BY idx_messages_conversation_created_at_id_state
               WHERE m.conversation_id = c.id
               AND m.seq > mine.cleared_before_seq
               AND NOT EXISTS (
                 SELECT 1 FROM message_suppressions AS suppression
                 WHERE suppression.message_id = m.id AND suppression.user_id = mine.user_id
               )
               ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_message_at,
              (SELECT m.sender_id FROM messages AS m INDEXED BY idx_messages_conversation_created_at_id_state
               WHERE m.conversation_id = c.id
               AND m.seq > mine.cleared_before_seq
               AND NOT EXISTS (
                 SELECT 1 FROM message_suppressions AS suppression
                 WHERE suppression.message_id = m.id AND suppression.user_id = mine.user_id
               )
               ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_message_sender_id,
              mine.role AS my_role,
              (SELECT COUNT(*) FROM participants AS member WHERE member.conversation_id = c.id) AS member_count,
              (SELECT COUNT(*) FROM messages AS unread WHERE unread.conversation_id = c.id
               AND unread.seq > mine.cleared_before_seq
               AND unread.sender_id != mine.user_id
               AND unread.deleted_for_all = 0
               AND NOT EXISTS (
                 SELECT 1 FROM message_suppressions AS suppression
                 WHERE suppression.message_id = unread.id AND suppression.user_id = mine.user_id
               )
               AND unread.created_at > COALESCE(mine.last_read_at, mine.joined_at)) AS unread_count,
              mine.pinned AS is_pinned,
              mine.pinned_at,
              mine.archived AS is_archived,
              mine.deleted_at,
              mine.archived_at,
              mine.cleared_before_seq,
              mine.muted_until,
              (mine.muted_at IS NOT NULL OR mine.muted_until = 0
                OR (mine.muted_until IS NOT NULL AND mine.muted_until > unixepoch())
                OR EXISTS (
                  SELECT 1 FROM mutes AS mute
                  WHERE mute.conversation_id = c.id AND mute.user_id = mine.user_id
                    AND (mute.muted_until IS NULL OR mute.muted_until > unixepoch())
                )) AS is_muted,
              CASE WHEN c.type = 'group' THEN c.avatar_url
                WHEN EXISTS (
                  SELECT 1 FROM participants AS avatar_owner
                  JOIN blocks AS block
                    ON block.blocker_id = avatar_owner.user_id
                   AND block.blocked_id = mine.user_id
                  WHERE avatar_owner.conversation_id = c.id
                    AND avatar_owner.user_id != mine.user_id
                ) THEN NULL
                ELSE (SELECT u.avatar_url FROM participants AS peer
                  JOIN users AS u ON u.id = peer.user_id
                  WHERE peer.conversation_id = c.id AND peer.user_id != mine.user_id LIMIT 1)
              END AS avatar_url
       FROM conversations AS c
       JOIN participants AS mine ON mine.conversation_id = c.id
       WHERE c.id = ? AND mine.user_id = ?
       LIMIT 1`,
    ).bind(userId, userId, record.entity_id, userId).first<{
      id: string;
      type: 'direct' | 'group';
      last_message_seq: number;
      title: string;
      description: string | null;
      updated_at: string;
      peer_user_id: string | null;
      peer_is_verified: number | null;
      last_message: string | null;
      last_message_at: string | null;
      last_message_sender_id: string | null;
      my_role: 'member' | 'admin';
      member_count: number;
      unread_count: number;
      is_pinned: number;
      pinned_at: string | null;
      is_muted: number;
      is_archived: number;
      deleted_at: string | null;
      archived_at: string | null;
      cleared_before_seq: number;
      muted_until: number | null;
      avatar_url: string | null;
      avatar_version: number;
      group_info_permission: 'admins' | 'members';
    }>();
    if (!conversation) continue;
    events.push({
      cursor: record.id,
      entity: 'conversation',
      action: 'upsert',
      data: {
        id: conversation.id,
        type: conversation.type,
        title: conversation.title,
        description: conversation.description,
        updatedAt: conversation.updated_at,
        lastMessageSeq: conversation.last_message_seq,
        peerUserId: conversation.peer_user_id,
        peerIsVerified: Boolean(conversation.peer_is_verified),
        lastMessage: conversation.last_message,
        lastMessageAt: conversation.last_message_at,
        lastMessageSenderId: conversation.last_message_sender_id,
        myRole: conversation.my_role,
        memberCount: conversation.member_count,
        unreadCount: conversation.unread_count,
        isPinned: Boolean(conversation.is_pinned),
        pinnedAt: conversation.pinned_at,
        isMuted: Boolean(conversation.is_muted),
        isArchived: Boolean(conversation.is_archived),
        isDeleted: conversation.deleted_at !== null,
        archivedAt: conversation.archived_at,
        deletedAt: conversation.deleted_at,
        clearedBeforeSeq: conversation.cleared_before_seq,
        mutedUntil: conversation.muted_until,
        avatarUrl: conversation.avatar_url,
        avatarVersion: conversation.type === 'group' ? conversation.avatar_version : 0,
        groupInfoPermission: conversation.type === 'group'
          ? conversation.group_info_permission
          : 'admins',
      },
    });
  }

  const nextCursor = result.results.at(-1)?.id ?? since;
  return context.json({
    data: {
      events,
      nextCursor,
      hasMore: result.results.length === limit,
    },
  });
});

export default syncRoutes;
