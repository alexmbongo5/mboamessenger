import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables, WorkerBindings } from '../env';
import { ApiError } from '../errors';
import { isAllowedBrowserOrigin } from '../lib/origins';
import { verifyUserSessionClaims } from '../lib/session';
import { parseStoredMessageMedia } from '../lib/media-response';
import {
  invalidateConversationRecipientCache,
  invalidateUserContactCache,
  reserveConversationMessageSequence,
  cacheConversationReceiptMessages,
  recordConversationReceipt,
  scheduleMessageDeliveryPush,
  warmConversationMessageSequence,
} from '../lib/realtime-cache';
import { authenticationMiddleware, requireAuthentication } from './auth';
import { findVisibleStory } from './stories';
import {
  sendGroupAvatarPushNotifications,
} from '../lib/push-notifications';
import { findBlockedUsers, hasBlockRelation } from '../lib/blocks';
import { consumeMessageDeletionRateLimit, deleteMessages } from '../lib/message-deletion';
import {
  advanceClearedBeforeSeq,
  canPinConversation,
  isMuteActive,
  MAX_PINNED_CONVERSATIONS,
} from '../lib/conversation-state';

const phoneSchema = z
  .string()
  .trim()
  .transform((value: string) => value.replace(/[\s()-]/g, ''))
  .transform((value: string) => (value.startsWith('+') ? value : `+${value}`))
  .pipe(z.string().regex(/^\+[1-9]\d{6,14}$/));

const directConversationSchema = z.union([
  z.object({ userId: z.string().trim().min(1).max(100) }),
  z.object({ phoneNumber: phoneSchema }),
]);

const createGroupSchema = z.object({
  title: z.string().trim().min(2, 'Le nom du groupe doit contenir au moins 2 caractères.').max(60),
  phoneNumbers: z.array(phoneSchema).min(2, 'Ajoute au moins deux personnes au groupe.').max(49),
});
const createConversationSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('direct'),
    userId: z.string().min(1).max(100),
    reopen: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('group'),
    title: z.string().trim().min(2).max(60),
    description: z.string().trim().max(500).optional().default(''),
    userIds: z.array(z.string().min(1).max(100)).min(2).max(49),
    client_id: z.string().uuid().optional(),
  }),
]);
const groupProfileSchema = z.object({
  title: z.string().trim().min(2).max(60),
  description: z.string().trim().max(500),
});
const groupInfoPermissionSchema = z.object({
  groupInfoPermission: z.enum(['admins', 'members']),
});
const groupAvatarUploadSchema = z.object({
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
});
const socketTicketSchema = z.object({
  deviceId: z.string().uuid(),
  conversationId: z.string().min(1).max(100).nullable().optional(),
});
const groupAvatarUpdateSchema = z.object({
  avatarKey: z.string().uuid().nullable(),
});

async function hashGroupCreationPayload(
  title: string,
  description: string,
  userIds: string[],
): Promise<string> {
  const canonicalPayload = JSON.stringify({
    title,
    description,
    userIds: [...userIds].sort(),
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalPayload));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const addGroupParticipantSchema = z.union([
  z.object({ userId: z.string().min(1).max(100) }),
  z.object({ phoneNumber: phoneSchema }),
]);

const participantRoleSchema = z.object({
  role: z.enum(['member', 'admin']),
});

const conversationActionSchema = z.object({
  action: z.enum(['pin', 'unpin', 'archive', 'unarchive', 'read', 'unread', 'mute', 'unmute']),
});
const conversationStateSchema = z.object({
  archived: z.boolean().optional(),
  pinned: z.boolean().optional(),
  muted_until: z.number().int().nonnegative().safe().nullable().optional(),
}).refine((state) => Object.keys(state).length > 0, 'Au moins un état doit être modifié.')
  .refine(
    (state) => !(state.archived === true && state.pinned === true),
    'Une discussion archivée ne peut pas être épinglée.',
  );
const bulkConversationStateSchema = z.object({
  conversationIds: z.array(z.string().trim().min(1).max(100)).min(1).max(500)
    .refine((ids) => new Set(ids).size === ids.length, 'Les discussions doivent être uniques.'),
  state: z.object({
    archived: z.boolean().optional(),
    pinned: z.boolean().optional(),
    muted_until: z.number().int().nonnegative().safe().nullable().optional(),
  }).optional(),
  deleted: z.literal(true).optional(),
}).refine(
  (input) => Boolean(input.deleted) !== Boolean(input.state && Object.keys(input.state).length),
  'Indique soit un nouvel état, soit la suppression.',
).refine(
  (input) => input.deleted === true || Boolean(input.state && Object.keys(input.state).length > 0),
  'Au moins un état doit être modifié.',
).refine(
  (input) => !(input.state?.archived === true && input.state.pinned === true),
  'Une discussion archivée ne peut pas être épinglée.',
);
const archivedPreferenceSchema = z.object({
  keepArchived: z.boolean(),
});
const deleteConversationSchema = z.object({
  clearedBeforeSeq: z.number().int().nonnegative().safe().optional(),
});
const groupConversationCursorSchema = z.object({
  lastMessageAt: z.string().nullable(),
  title: z.string(),
  id: z.string().min(1).max(100),
});
const conversationSettingsSchema = z.union([
  conversationActionSchema,
  groupInfoPermissionSchema,
]);
const muteDurationSchema = z.object({
  duration: z.enum(['8h', '1w', 'always', 'off']),
});

const createMessageSchema = z.object({
  clientMessageId: z.string().uuid(),
  text: z.string().trim().max(4000).default(''),
  type: z.enum(['text', 'audio', 'image', 'video', 'document', 'album']).default('text'),
  mediaIds: z.array(z.string().uuid()).max(10).default([]),
  replyToId: z.string().min(1).nullable().optional(),
  storyId: z.string().min(1).max(100).optional(),
  sharedPostId: z.string().min(1).max(128).optional(),
}).superRefine((message, context) => {
  if (message.replyToId && message.storyId) {
    context.addIssue({ code: 'custom', message: 'Un message ne peut pas répondre à une story et à un message à la fois.' });
  }
  if (message.sharedPostId && (message.type !== 'text' || message.mediaIds.length || message.storyId || message.replyToId)) {
    context.addIssue({ code: 'custom', message: 'Un post partagé doit être envoyé seul dans son message.' });
  }
  if (message.type === 'text' && (!message.text || message.mediaIds.length > 0)) {
    context.addIssue({ code: 'custom', message: 'Un message texte doit contenir du texte et ne peut pas joindre de fichier.' });
  }
  if (message.type !== 'text' && (message.mediaIds.length === 0 || (message.type !== 'album' && message.mediaIds.length !== 1))) {
    context.addIssue({ code: 'custom', message: 'Le nombre de fichiers ne correspond pas au type de message.' });
  }
  if (message.type === 'album' && message.mediaIds.length < 2) {
    context.addIssue({ code: 'custom', message: 'Un album doit contenir au moins deux médias.' });
  }
  if (new Set(message.mediaIds).size !== message.mediaIds.length) {
    context.addIssue({ code: 'custom', message: 'Un média ne peut pas apparaître deux fois dans un message.' });
  }
});

const readMessagesSchema = z.object({
  throughMessageId: z.string().min(1),
});
const messageReactionSchema = z.object({
  emoji: z.enum(['❤️', '😂', '👍', '🙏', '😮', '😢']),
});

const messageMediaJsonSql = `(
  SELECT COALESCE(json_group_array(json_object(
    'id', media.id,
    'type', media.type,
    'mimeType', media.mime_type,
    'size', media.size,
    'width', media.width,
    'height', media.height,
    'durationSeconds', media.duration_seconds,
    'waveform', media.waveform,
    'fileName', media.file_name,
    'caption', media.caption,
    'sortOrder', media.sort_order,
    'thumbAvailable', media.thumb_key IS NOT NULL
  )), '[]')
  FROM media WHERE media.message_id = m.id
) AS media_json`;

const MAX_GROUP_PARTICIPANTS = 50;

const conversationRoutes = new Hono<{
  Bindings: WorkerBindings;
  Variables: AuthVariables;
}>();
const requireConversationAuthentication = authenticationMiddleware<WorkerBindings>();

type ConversationRecord = {
  id: string;
  type: 'direct' | 'group';
  title: string;
  updated_at: string;
  last_message_seq: number;
  peer_user_id: string | null;
  peer_is_verified: number;
  last_message: string | null;
  last_message_at: string | null;
  last_message_sender_id: string | null;
  last_message_status: 'sent' | 'delivered' | 'read' | null;
  my_role: 'member' | 'admin';
  member_count: number;
  unread_count: number;
  is_pinned: number;
  pinned_at: string | null;
  is_muted: number;
  is_archived: number;
  is_deleted: number;
  archived_at: string | null;
  deleted_at: string | null;
  cleared_before_seq: number;
  muted_until: number | null;
  peer_avatar_url: string | null;
  description: string | null;
  avatar_version: number;
  group_info_permission: 'admins' | 'members';
};

type ParticipantRecord = {
  user_id: string;
  display_name: string;
  is_verified: number;
  phone_number: string | null;
  role: 'member' | 'admin';
  joined_at: string;
};

type MessageRecord = {
  id: string;
  conversation_id: string;
  seq: number;
  sender_id: string;
  body: string;
  created_at: string;
  reply_to_id: string | null;
  reply_body: string | null;
  reply_sender_id: string | null;
  delivery_status: 'sent' | 'delivered' | 'read';
  listened?: number;
  reactions: string | null;
  message_type?: 'text' | 'audio' | 'image' | 'video' | 'document' | 'album';
  media_json?: string | null;
  story_id?: string | null;
  story_type?: 'photo' | 'video' | 'text' | null;
  story_body?: string | null;
  story_caption?: string | null;
  story_background_color?: string | null;
  shared_post_id?: string | null;
  deleted_for_all?: number;
  deleted_by?: string | null;
  reply_deleted_for_all?: number;
};

const conversationSelect = `
  SELECT
    c.id,
    c.type,
    CASE
      WHEN c.type = 'group' THEN COALESCE(c.title, 'Groupe')
      ELSE COALESCE(
        (
          SELECT u.display_name
          FROM participants AS other_participant
          JOIN users AS u ON u.id = other_participant.user_id
          WHERE other_participant.conversation_id = c.id
            AND other_participant.user_id != ?
          LIMIT 1
        ),
        'Discussion'
      )
    END AS title,
    c.description,
    c.updated_at,
    c.last_message_seq,
    (
      SELECT other_participant.user_id
      FROM participants AS other_participant
      WHERE other_participant.conversation_id = c.id
        AND other_participant.user_id != ?
      LIMIT 1
    ) AS peer_user_id,
    (
      SELECT u.is_verified
      FROM participants AS other_participant
      JOIN users AS u ON u.id = other_participant.user_id
      WHERE other_participant.conversation_id = c.id
        AND other_participant.user_id != ?
      LIMIT 1
    ) AS peer_is_verified,
    (
      SELECT CASE WHEN m.deleted_for_all = 1 THEN 'Ce message a été supprimé' ELSE m.body END
      FROM messages AS m INDEXED BY idx_messages_conversation_created_at_id_state
      WHERE m.conversation_id = c.id
        AND m.seq > mine.cleared_before_seq
        AND NOT EXISTS (
          SELECT 1 FROM message_suppressions AS suppression
          WHERE suppression.message_id = m.id AND suppression.user_id = mine.user_id
        )
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 1
    ) AS last_message,
    (
      SELECT m.created_at
      FROM messages AS m INDEXED BY idx_messages_conversation_created_at_id_state
      WHERE m.conversation_id = c.id
        AND m.seq > mine.cleared_before_seq
        AND NOT EXISTS (
          SELECT 1 FROM message_suppressions AS suppression
          WHERE suppression.message_id = m.id AND suppression.user_id = mine.user_id
        )
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 1
    ) AS last_message_at,
    (
      SELECT m.sender_id
      FROM messages AS m INDEXED BY idx_messages_conversation_created_at_id_state
      WHERE m.conversation_id = c.id
        AND m.seq > mine.cleared_before_seq
        AND NOT EXISTS (
          SELECT 1 FROM message_suppressions AS suppression
          WHERE suppression.message_id = m.id AND suppression.user_id = mine.user_id
        )
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 1
    ) AS last_message_sender_id,
    (
      SELECT CASE
        WHEN m.sender_id != mine.user_id THEN 'sent'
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
      END
      FROM messages AS m INDEXED BY idx_messages_conversation_created_at_id_state
      WHERE m.conversation_id = c.id
        AND m.seq > mine.cleared_before_seq
        AND NOT EXISTS (
          SELECT 1 FROM message_suppressions AS suppression
          WHERE suppression.message_id = m.id AND suppression.user_id = mine.user_id
        )
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 1
    ) AS last_message_status,
    mine.role AS my_role,
    (
      SELECT COUNT(*)
      FROM messages AS unread
      WHERE unread.conversation_id = c.id
        AND unread.seq > mine.cleared_before_seq
        AND unread.deleted_for_all = 0
        AND NOT EXISTS (
          SELECT 1 FROM message_suppressions AS suppression
          WHERE suppression.message_id = unread.id AND suppression.user_id = mine.user_id
        )
        AND unread.sender_id != mine.user_id
        AND unread.created_at > COALESCE(mine.last_read_at, mine.joined_at)
    ) AS unread_count,
    mine.pinned AS is_pinned,
    mine.pinned_at,
    mine.archived AS is_archived,
    mine.deleted_at IS NOT NULL AS is_deleted,
    mine.archived_at,
    mine.deleted_at,
    mine.cleared_before_seq,
    mine.muted_until,
    (
      mine.muted_at IS NOT NULL OR mine.muted_until = 0
      OR (mine.muted_until IS NOT NULL AND mine.muted_until > unixepoch())
      OR EXISTS (
        SELECT 1 FROM mutes AS mute
        WHERE mute.conversation_id = c.id AND mute.user_id = mine.user_id
          AND (mute.muted_until IS NULL OR mute.muted_until > unixepoch())
      )
    ) AS is_muted,
    CASE
      WHEN c.type = 'group' THEN c.avatar_url
      WHEN EXISTS (
        SELECT 1
        FROM participants AS avatar_owner
        JOIN blocks AS block
          ON block.blocker_id = avatar_owner.user_id
         AND block.blocked_id = mine.user_id
        WHERE avatar_owner.conversation_id = c.id
          AND avatar_owner.user_id != mine.user_id
      ) THEN NULL
      ELSE (
        SELECT u.avatar_url
        FROM participants AS other_participant
        JOIN users AS u ON u.id = other_participant.user_id
        WHERE other_participant.conversation_id = c.id
          AND other_participant.user_id != mine.user_id
        LIMIT 1
      )
    END AS peer_avatar_url,
    c.avatar_version,
    c.group_info_permission,
    (
      SELECT COUNT(*)
      FROM participants AS member_count
      WHERE member_count.conversation_id = c.id
    ) AS member_count
  FROM conversations AS c
  JOIN participants AS mine
    ON mine.conversation_id = c.id AND mine.user_id = ?
`;

function toConversation(record: ConversationRecord) {
  return {
    id: record.id,
    type: record.type,
    title: record.title,
    description: record.description ?? null,
    avatarVersion: record.type === 'group' ? record.avatar_version : 0,
    groupInfoPermission: record.type === 'group' ? record.group_info_permission : 'admins',
    updatedAt: record.updated_at,
    lastMessageSeq: record.last_message_seq,
    peerUserId: record.peer_user_id,
    peerIsVerified: Boolean(record.peer_is_verified),
    lastMessage: record.last_message,
    lastMessageAt: record.last_message_at,
    lastMessageSenderId: record.last_message_sender_id,
    lastMessageStatus: record.last_message_status ?? 'sent',
    myRole: record.my_role,
    memberCount: record.member_count,
    unreadCount: record.unread_count,
    isPinned: Boolean(record.is_pinned),
    pinnedAt: record.pinned_at,
    isMuted: Boolean(record.is_muted) || isMuteActive(record.muted_until),
    isArchived: Boolean(record.is_archived),
    isDeleted: Boolean(record.is_deleted),
    archivedAt: record.archived_at,
    deletedAt: record.deleted_at,
    clearedBeforeSeq: record.cleared_before_seq,
    mutedUntil: record.muted_until,
    avatarUrl: record.peer_avatar_url,
  };
}

function toMessage(record: MessageRecord) {
  let rawReactions: unknown;
  try {
    rawReactions = JSON.parse(record.reactions ?? '[]');
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('D1 returned invalid message reaction JSON.');
    throw error;
  }
  const parsedReactions = z.array(z.object({
    emoji: z.enum(['❤️', '😂', '👍', '🙏', '😮', '😢']),
    userId: z.string(),
  })).safeParse(rawReactions);
  if (!parsedReactions.success) throw new Error('D1 returned invalid message reactions.');
  const media = parseStoredMessageMedia(record.media_json ?? '[]');
  const deletedForAll = Boolean(record.deleted_for_all);
  return {
    id: record.id,
    conversationId: record.conversation_id,
    seq: record.seq,
    senderId: record.sender_id,
    text: deletedForAll ? '' : record.body,
    ...(deletedForAll ? { deletedForAll: true } : {}),
    ...(deletedForAll && record.deleted_by ? { deletedByUserId: record.deleted_by } : {}),
    ...(!deletedForAll && ((record.message_type ?? 'text') !== 'text' || media.length > 0)
      ? {
          type: record.message_type ?? 'text',
          media,
          listened: Boolean(record.listened),
        }
      : {}),
    createdAt: record.created_at,
    status: record.delivery_status ?? 'sent',
    replyTo: record.reply_to_id
      ? {
          id: record.reply_to_id,
          text: record.reply_deleted_for_all ? '' : record.reply_body ?? '',
          senderId: record.reply_sender_id ?? '',
          ...(record.reply_deleted_for_all ? { deletedForAll: true } : {}),
        }
      : null,
    reactions: parsedReactions.data,
    storyPreview: record.story_id
      ? {
          id: record.story_id,
          type: record.story_type ?? 'text',
          text: record.story_body ?? null,
          caption: record.story_caption ?? null,
          backgroundColor: record.story_background_color ?? null,
        }
      : null,
    sharedPostId: record.shared_post_id ?? null,
  };
}

async function broadcastConversationEvent(
  namespace: DurableObjectNamespace,
  conversationId: string,
  event: object,
): Promise<void> {
  try {
    const id = namespace.idFromName(conversationId);
    const response = await namespace.get(id).fetch(
      new Request('https://conversation-hub/api/conversations/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
      }),
    );
    if (!response.ok) throw new Error(`Conversation hub rejected event (${response.status}).`);
  } catch (error) {
    console.error('A conversation event could not be broadcast.', error);
  }
}

function getDirectPairKey(firstUserId: string, secondUserId: string): string {
  const [first, second] = [firstUserId, secondUserId].sort();
  return `direct:${Array.from(first).length}:${first}:${Array.from(second).length}:${second}`;
}

async function consumeConversationStateRateLimit(
  env: WorkerBindings,
  userId: string,
): Promise<void> {
  const now = Date.now();
  const result = await env.DB.prepare(
    `INSERT INTO conversation_state_rate_limits (user_id, window_started_at, request_count)
     VALUES (?, ?, 1)
     ON CONFLICT(user_id) DO UPDATE SET
       window_started_at = CASE
         WHEN conversation_state_rate_limits.window_started_at <= ? THEN excluded.window_started_at
         ELSE conversation_state_rate_limits.window_started_at
       END,
       request_count = CASE
         WHEN conversation_state_rate_limits.window_started_at <= ? THEN 1
         ELSE conversation_state_rate_limits.request_count + 1
       END
     WHERE conversation_state_rate_limits.window_started_at <= ?
        OR conversation_state_rate_limits.request_count < 60`,
  ).bind(userId, now, now - 60_000, now - 60_000, now - 60_000).run();
  if (!result.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier la limite de modification des discussions.');
  }
  if (result.meta.changes !== 1) {
    throw new ApiError(429, 'CONVERSATION_RATE_LIMITED', 'Trop de changements de discussion. Réessaie dans une minute.');
  }
}

type ConversationStateRecord = {
  archived: number;
  pinned: number;
  pinned_at: string | null;
  muted_until: number | null;
  deleted_at: string | null;
  cleared_before_seq: number;
};

async function publishConversationState(
  env: WorkerBindings,
  userId: string,
  conversationId: string,
  type: 'conversation_state_changed' | 'conversation_restored',
): Promise<void> {
  const state = await env.DB.prepare(
    `SELECT archived, pinned, pinned_at, muted_until, deleted_at, cleared_before_seq
     FROM participants
     WHERE conversation_id = ? AND user_id = ?
     LIMIT 1`,
  ).bind(conversationId, userId).first<ConversationStateRecord>();
  if (!state) throw new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Cette discussion est introuvable.');
  try {
    const id = env.CONVERSATIONS.idFromName(`user:${userId}`);
    const response = await env.CONVERSATIONS.get(id).fetch(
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
    if (response.ok) return;
    console.error('Conversation state was saved but could not be delivered to the user inbox.', {
      conversationId,
      userId,
      status: response.status,
    });
  } catch (error) {
    console.error('Conversation state was saved but its inbox event could not be sent.', {
      conversationId,
      userId,
      error,
    });
  }
}

async function publishConversationStateBatch(
  env: WorkerBindings,
  userId: string,
  states: Array<{ conversationId: string } & ConversationStateRecord>,
): Promise<void> {
  try {
    const id = env.CONVERSATIONS.idFromName(`user:${userId}`);
    const response = await env.CONVERSATIONS.get(id).fetch(
      new Request('https://conversation-hub/api/conversations/events', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Mboa-Inbox-Forwarded': '1',
        },
        body: JSON.stringify({
          events: states.map((state) => ({
            type: 'conversation_state_changed',
            eventId: `conversation_state_changed:${state.conversationId}:${crypto.randomUUID()}`,
            data: {
              conversationId: state.conversationId,
              archived: Boolean(state.archived),
              pinned: Boolean(state.pinned),
              pinnedAt: state.pinned_at,
              mutedUntil: state.muted_until,
              deletedAt: state.deleted_at,
              clearedBeforeSeq: state.cleared_before_seq,
            },
          })),
        }),
      }),
    );
    if (!response.ok) {
      console.error('Bulk conversation state was saved but could not be delivered to the user inbox.', {
        userId,
        status: response.status,
      });
    }
  } catch (error) {
    console.error('Bulk conversation state was saved but its inbox events could not be sent.', {
      userId,
      error,
    });
  }
}

async function openDirectConversation(
  env: WorkerBindings,
  currentUserId: string,
  otherUserId: string,
  reopenArchived = false,
): Promise<{ conversationId: string; created: boolean; restored: boolean }> {
  const pairKey = getDirectPairKey(currentUserId, otherUserId);
  let conversation = await env.DB.prepare(
    `SELECT id FROM conversations
     WHERE type = 'direct' AND pair_key = ?
     LIMIT 1`,
  ).bind(pairKey).first<{ id: string }>();
  const created = !conversation;
  if (!conversation) {
    const [firstUserId, secondUserId] = [currentUserId, otherUserId].sort();
    const candidateId = `direct_${firstUserId}_${secondUserId}`;
    const inserted = await env.DB.prepare(
      `INSERT INTO conversations (id, type, created_by, pair_key)
       VALUES (?, 'direct', ?, ?)
       ON CONFLICT DO NOTHING`,
    ).bind(candidateId, currentUserId, pairKey).run();
    if (!inserted.success) {
      throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de créer la discussion.');
    }
    conversation = await env.DB.prepare(
      `SELECT id FROM conversations
       WHERE type = 'direct' AND pair_key = ?
       LIMIT 1`,
    ).bind(pairKey).first<{ id: string }>();
  }
  if (!conversation) {
    throw new ApiError(500, 'DATABASE_ERROR', 'La discussion directe est introuvable après création.');
  }

  const currentState = await env.DB.prepare(
    `SELECT archived, deleted_at, hidden_at
     FROM participants WHERE conversation_id = ? AND user_id = ?`,
  ).bind(conversation.id, currentUserId).first<{
    archived: number;
    deleted_at: string | null;
    hidden_at: string | null;
  }>();
  const participants = await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO participants (conversation_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING',
    ).bind(conversation.id, currentUserId),
    env.DB.prepare(
      'INSERT INTO participants (conversation_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING',
    ).bind(conversation.id, otherUserId),
    env.DB.prepare(
      `UPDATE participants
       SET deleted_at = NULL,
           hidden_at = NULL,
           archived = CASE WHEN ? = 1 THEN 0 ELSE archived END,
           archived_at = CASE WHEN ? = 1 THEN NULL ELSE archived_at END
       WHERE conversation_id = ? AND user_id = ?
         AND (
           deleted_at IS NOT NULL
           OR hidden_at IS NOT NULL
           OR (? = 1 AND archived = 1)
         )`,
    ).bind(
      Number(reopenArchived),
      Number(reopenArchived),
      conversation.id,
      currentUserId,
      Number(reopenArchived),
    ),
  ]);
  if (participants.some((result) => !result.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’ouvrir la discussion.');
  }
  if (participants[0].meta.changes > 0 || participants[1].meta.changes > 0) {
    try {
      await Promise.all([
        invalidateUserContactCache(env, currentUserId),
        invalidateUserContactCache(env, otherUserId),
      ]);
    } catch (error) {
      console.error('A direct conversation was saved but contact caches could not be invalidated.', error);
      throw new ApiError(
        500,
        'REALTIME_CACHE_INVALIDATION_FAILED',
        'La discussion est créée, mais la présence des contacts n’a pas pu être actualisée.',
      );
    }
  }

  const restored = Boolean(currentState?.deleted_at || currentState?.hidden_at);
  const unarchived = Boolean(reopenArchived && currentState?.archived);
  if (created || restored || unarchived) {
    await publishConversationState(
      env,
      currentUserId,
      conversation.id,
      restored ? 'conversation_restored' : 'conversation_state_changed',
    );
  }
  return { conversationId: conversation.id, created, restored };
}

async function revokeConversationSockets(
  namespace: DurableObjectNamespace,
  conversationId: string,
  userId: string,
): Promise<void> {
  try {
    const id = namespace.idFromName(conversationId);
    const response = await namespace.get(id).fetch(
      new Request('https://conversation-hub/api/conversations/revoke-member', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId, userId }),
      }),
    );
    if (!response.ok) {
      throw new Error(`Conversation hub rejected member revocation (${response.status}).`);
    }
  } catch (error) {
    console.error('A removed group member could not be disconnected from live sockets.', {
      conversationId,
      userId,
      error,
    });
  }
}

const WEBSOCKET_TICKET_LIFETIME_MS = 60_000;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function hashWebSocketTicket(ticket: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ticket));
  return bytesToHex(new Uint8Array(digest));
}

async function createWebSocketTicket(
  env: WorkerBindings,
  userId: string,
  tokenVersion: number,
  deviceId: string,
  conversationId: string | null,
): Promise<{ ticket: string; expiresAt: number }> {
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const ticket = bytesToHex(randomBytes);
  const expiresAt = Date.now() + WEBSOCKET_TICKET_LIFETIME_MS;
  const inserted = await env.DB.prepare(
    `INSERT INTO websocket_tickets (
       token_hash, user_id, device_id, conversation_id, expires_at, created_at, token_version
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      await hashWebSocketTicket(ticket),
      userId,
      deviceId,
      conversationId,
      expiresAt,
      Date.now(),
      tokenVersion,
    )
    .run();
  if (!inserted.success) throw new Error('D1 could not create a WebSocket ticket.');
  return { ticket, expiresAt };
}

type WebSocketIdentity = {
  userId: string;
  tokenVersion: number;
  deviceId: string;
  protocolVersion: 1 | 2;
};

async function authenticateWebSocket(
  request: Request,
  env: WorkerBindings,
  conversationId: string | null,
): Promise<WebSocketIdentity> {
  const authStartedAt = performance.now();
  const protocols = (request.headers.get('Sec-WebSocket-Protocol') ?? '')
    .split(',')
    .map((protocol) => protocol.trim())
    .filter(Boolean);
  if (!protocols.includes('mboa')) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Une session WebSocket valide est requise.');
  }

  if (protocols.includes('mboa.v2')) {
    const tickets = protocols.filter((protocol) => protocol.startsWith('mboa.ticket.'));
    const ticket = tickets.length === 1 ? tickets[0].slice('mboa.ticket.'.length) : '';
    if (!/^[0-9a-f]{64}$/.test(ticket)) {
      throw new ApiError(401, 'INVALID_SOCKET_TICKET', 'Le ticket WebSocket est invalide ou expiré.');
    }

    const now = Date.now();
    const ticketCheckStartedAt = performance.now();
    const record = await env.DB.prepare(
      `UPDATE websocket_tickets
       SET used_at = ?
       WHERE token_hash = ? AND expires_at > ? AND used_at IS NULL
       RETURNING user_id, device_id, conversation_id, token_version`,
    )
      .bind(now, await hashWebSocketTicket(ticket), now)
      .first<{
        user_id: string;
        device_id: string;
        conversation_id: string | null;
        token_version: number;
      }>();
    const ticketCheckMs = performance.now() - ticketCheckStartedAt;
    if (!record) {
      throw new ApiError(401, 'INVALID_SOCKET_TICKET', 'Le ticket WebSocket est invalide ou expiré.');
    }
    if (record.conversation_id !== conversationId) {
      throw new ApiError(403, 'SOCKET_TICKET_SCOPE', 'Ce ticket ne donne pas accès à cette connexion.');
    }
    const sessionCheckStartedAt = performance.now();
    const user = await env.DB.prepare(
      'SELECT token_version FROM users WHERE id = ? LIMIT 1',
    ).bind(record.user_id).first<{ token_version: number }>();
    const sessionCheckMs = performance.now() - sessionCheckStartedAt;
    if (!user || user.token_version !== record.token_version) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Ta session a expiré. Reconnecte-toi.');
    }
    console.info('websocket_auth_timing', {
      protocolVersion: 2,
      ticketCheckMs,
      sessionCheckMs,
      durationMs: performance.now() - authStartedAt,
    });
    return {
      userId: record.user_id,
      tokenVersion: record.token_version,
      deviceId: record.device_id,
      protocolVersion: 2,
    };
  }

  const tokenProtocol = protocols.find((protocol) => protocol.startsWith('mboa.jwt.'));
  const session = tokenProtocol
    ? await verifyUserSessionClaims(tokenProtocol.slice('mboa.jwt.'.length), env.JWT_SECRET, env.DB)
    : null;
  if (!session) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Ta session a expiré. Reconnecte-toi.');
  }
  console.info('websocket_auth_timing', {
    protocolVersion: 1,
    durationMs: performance.now() - authStartedAt,
  });
  return {
    userId: session.userId,
    tokenVersion: session.tokenVersion,
    deviceId: crypto.randomUUID(),
    protocolVersion: 1,
  };
}

function forwardWebSocketRequest(
  request: Request,
  objectUrl: URL,
  identity: WebSocketIdentity,
): Request {
  const forwarded = new Request(objectUrl, request);
  const headers = new Headers(forwarded.headers);
  headers.delete('X-Mboa-Protocol-Version');
  headers.delete('X-Mboa-Authenticated-User');
  headers.delete('X-Mboa-Device-ID');
  headers.delete('X-Mboa-Token-Version');
  headers.set('Sec-WebSocket-Protocol', identity.protocolVersion === 2 ? 'mboa.v2' : 'mboa');
  headers.set('X-Mboa-Protocol-Version', String(identity.protocolVersion));
  headers.set('X-Mboa-Token-Version', String(identity.tokenVersion));
  headers.set('X-Mboa-Authenticated-User', identity.userId);
  if (identity.protocolVersion === 2) {
    headers.set('X-Mboa-Device-ID', identity.deviceId);
  }
  return new Request(forwarded, { headers });
}

async function requireParticipant(
  env: WorkerBindings,
  conversationId: string,
  userId: string,
): Promise<void> {
  const participant = await env.DB.prepare(
    'SELECT 1 FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1',
  )
    .bind(conversationId, userId)
    .first();
  if (!participant) {
    throw new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Cette discussion est introuvable.');
  }
}

async function readJsonBody<Schema extends z.ZodType>(
  context: { req: { json: () => Promise<unknown> } },
  schema: Schema,
  message: string,
): Promise<z.output<Schema>> {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new ApiError(400, 'INVALID_JSON', 'Le corps de la requête doit être un JSON valide.');
    }
    throw error;
  }

  const result = schema.safeParse(body);
  if (!result.success) {
    throw new ApiError(400, 'INVALID_REQUEST', message);
  }
  return result.data;
}

async function requireGroupAdmin(
  env: WorkerBindings,
  conversationId: string,
  userId: string,
): Promise<void> {
  const conversation = await env.DB.prepare(
    `SELECT c.type, mine.role
     FROM conversations AS c
     JOIN participants AS mine
       ON mine.conversation_id = c.id AND mine.user_id = ?
     WHERE c.id = ?
     LIMIT 1`,
  )
    .bind(userId, conversationId)
    .first<{ type: string; role: string }>();

  if (!conversation) {
    throw new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Cette discussion est introuvable.');
  }
  if (conversation.type !== 'group') {
    throw new ApiError(400, 'NOT_A_GROUP', 'Cette action est réservée aux groupes.');
  }
  if (conversation.role !== 'admin') {
    throw new ApiError(403, 'ADMIN_REQUIRED', 'Seuls les administrateurs peuvent gérer ce groupe.');
  }
}

async function requireGroupParticipant(
  env: WorkerBindings,
  conversationId: string,
  userId: string,
): Promise<void> {
  const conversation = await env.DB.prepare(
    `SELECT c.type
     FROM conversations AS c
     JOIN participants AS mine
       ON mine.conversation_id = c.id AND mine.user_id = ?
     WHERE c.id = ?
     LIMIT 1`,
  )
    .bind(userId, conversationId)
    .first<{ type: string }>();

  if (!conversation) {
    throw new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Cette discussion est introuvable.');
  }
  if (conversation.type !== 'group') {
    throw new ApiError(400, 'NOT_A_GROUP', 'Cette action est réservée aux groupes.');
  }
}

async function getGroupAvatarContext(
  env: WorkerBindings,
  conversationId: string,
  userId: string,
): Promise<{
  role: 'member' | 'admin';
  permission: 'admins' | 'members';
  title: string;
  avatarKey: string | null;
  avatarVersion: number;
}> {
  const group = await env.DB.prepare(
    `SELECT c.type, c.title, c.avatar_key, c.avatar_version, c.group_info_permission,
            mine.role
     FROM conversations AS c
     JOIN participants AS mine
       ON mine.conversation_id = c.id AND mine.user_id = ?
     WHERE c.id = ?
     LIMIT 1`,
  ).bind(userId, conversationId).first<{
    type: string;
    title: string;
    avatar_key: string | null;
    avatar_version: number;
    group_info_permission: 'admins' | 'members';
    role: 'member' | 'admin';
  }>();
  if (!group) {
    throw new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Ce groupe est introuvable.');
  }
  if (group.type !== 'group') {
    throw new ApiError(400, 'NOT_A_GROUP', 'Cette action est réservée aux groupes.');
  }
  if (group.group_info_permission !== 'members' && group.role !== 'admin') {
    throw new ApiError(403, 'ADMIN_REQUIRED', 'Seuls les admins peuvent modifier les informations du groupe.');
  }
  return {
    role: group.role,
    permission: group.group_info_permission === 'members' ? 'members' : 'admins',
    title: group.title,
    avatarKey: group.avatar_key,
    avatarVersion: group.avatar_version,
  };
}

async function hashGroupAvatarToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function readGroupAvatarBody(request: Request): Promise<Uint8Array> {
  const reader = request.body?.getReader();
  if (!reader) throw new ApiError(400, 'EMPTY_AVATAR', 'La photo envoyée est vide.');
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > 5 * 1024 * 1024) {
        await reader.cancel();
        throw new ApiError(413, 'AVATAR_TOO_LARGE', 'La photo doit peser 5 Mo ou moins.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (byteLength === 0) throw new ApiError(400, 'EMPTY_AVATAR', 'La photo envoyée est vide.');
  const body = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function consumeGroupAvatarRateLimit(
  env: WorkerBindings,
  conversationId: string,
  userId: string,
): Promise<void> {
  const now = Date.now();
  const windowStartedAt = now - (now % (60 * 60 * 1000));
  const result = await env.DB.prepare(
    `INSERT INTO group_avatar_rate_limits (
       conversation_id, user_id, window_started_at, request_count
     ) VALUES (?, ?, ?, 1)
     ON CONFLICT(conversation_id, user_id) DO UPDATE SET
       window_started_at = CASE
         WHEN group_avatar_rate_limits.window_started_at <= ? THEN excluded.window_started_at
         ELSE group_avatar_rate_limits.window_started_at
       END,
       request_count = CASE
         WHEN group_avatar_rate_limits.window_started_at <= ? THEN 1
         ELSE group_avatar_rate_limits.request_count + 1
       END
     WHERE group_avatar_rate_limits.window_started_at <= ?
        OR group_avatar_rate_limits.request_count < 5`,
  ).bind(
    conversationId,
    userId,
    windowStartedAt,
    now - 60 * 60 * 1000,
    now - 60 * 60 * 1000,
    now - 60 * 60 * 1000,
  ).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier la limite de modification.');
  if (result.meta.changes !== 1) {
    throw new ApiError(429, 'AVATAR_RATE_LIMITED', 'Trop de modifications de photo. Réessaie dans une heure.');
  }
}

export async function purgeExpiredGroupAvatarUploads(env: WorkerBindings): Promise<void> {
  const now = Date.now();
  const expired = await env.DB.prepare(
    `SELECT token_hash, avatar_key, uploaded_at
     FROM group_avatar_uploads
     WHERE expires_at <= ?`,
  ).bind(now).all<{ token_hash: string; avatar_key: string; uploaded_at: number | null }>();
  if (!expired.success) throw new Error('D1 could not list expired group avatar uploads.');
  await Promise.all(expired.results
    .filter((upload) => upload.uploaded_at !== null)
    .map((upload) => env.STATUS_MEDIA.delete(`group-avatars/${upload.avatar_key}`)));
  if (expired.results.length) {
    const deleted = await env.DB.batch(expired.results.map((upload) =>
      env.DB.prepare(
        'DELETE FROM group_avatar_uploads WHERE token_hash = ? AND expires_at <= ?',
      ).bind(upload.token_hash, now)));
    if (deleted.some((result) => !result.success)) {
      throw new Error('D1 could not remove expired group avatar uploads.');
    }

  }
  const oldLimits = await env.DB.prepare(
    'DELETE FROM group_avatar_rate_limits WHERE window_started_at <= ?',
  ).bind(now - 24 * 60 * 60 * 1000).run();
  if (!oldLimits.success) throw new Error('D1 could not clean up group avatar rate limits.');
}

export async function purgeExpiredWebSocketTickets(env: WorkerBindings): Promise<void> {
  const now = Date.now();
  const result = await env.DB.prepare(
    'DELETE FROM websocket_tickets WHERE expires_at <= ? OR used_at <= ?',
  ).bind(now, now - 24 * 60 * 60 * 1000).run();
  if (!result.success) throw new Error('D1 could not remove expired WebSocket tickets.');
}

conversationRoutes.use('*', async (context, next) => {
  const signedAvatarUpload = context.req.method === 'PUT'
    && /(?:^|\/)[^/]+\/avatar-upload\/[0-9a-f-]{72}$/i.test(context.req.path);
  const websocketUpgrade = context.req.method === 'GET'
    && context.req.header('Upgrade')?.toLowerCase() === 'websocket'
    && /(?:^|\/)socket$/.test(context.req.path);
  if (
    websocketUpgrade &&
    !isAllowedBrowserOrigin(context.req.header('Origin') ?? null, context.env)
  ) {
    throw new ApiError(403, 'ORIGIN_NOT_ALLOWED', 'Cette origine WebSocket n’est pas autorisée.');
  }
  if (signedAvatarUpload || websocketUpgrade) {
    await next();
    return;
  }
  await requireConversationAuthentication(context, next);
});

conversationRoutes.get('/direct/by-user/:userId', async (context) => {
  const currentUserId = context.get('authUserId');
  const otherUserId = context.req.param('userId');
  if (!otherUserId || otherUserId.length > 100 || otherUserId === currentUserId) {
    throw new ApiError(404, 'USER_NOT_FOUND', 'Cet utilisateur est introuvable.');
  }
  const otherUser = await context.env.DB.prepare(
    'SELECT id FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
  ).bind(otherUserId).first<{ id: string }>();
  if (!otherUser || await hasBlockRelation(context.env, currentUserId, otherUserId)) {
    throw new ApiError(404, 'USER_NOT_FOUND', 'Cet utilisateur est introuvable.');
  }

  const pairKey = getDirectPairKey(currentUserId, otherUserId);
  const record = await context.env.DB.prepare(
    `${conversationSelect}
     WHERE c.type = 'direct' AND c.pair_key = ?
     LIMIT 1`,
  ).bind(currentUserId, pairKey).first<ConversationRecord>();
  return context.json({ data: { conversation: record ? toConversation(record) : null } });
});

conversationRoutes.post('/', async (context) => {
  const input = await readJsonBody(
    context,
    createConversationSchema,
    'Vérifie le destinataire ou les informations du groupe.',
  );
  const currentUserId = context.get('authUserId');
  let conversationId: string | undefined;
  let createdConversation = false;

  if (input.type === 'direct') {
    if (input.userId === currentUserId) {
      throw new ApiError(400, 'INVALID_RECIPIENT', 'Tu ne peux pas créer une discussion avec toi-même.');
    }
    const isOfficial = await context.env.DB.prepare(
      `SELECT 1 FROM users WHERE id = ? AND username = 'mboa.messenger' AND role = 'admin' LIMIT 1`,
    ).bind(currentUserId).first();
    if (!isOfficial && await hasBlockRelation(context.env, currentUserId, input.userId)) {
      throw new ApiError(404, 'USER_NOT_FOUND', 'Cet utilisateur est introuvable.');
    }
    const otherUser = await context.env.DB.prepare(
      'SELECT id FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
    ).bind(input.userId).first<{ id: string }>();
    if (!otherUser) throw new ApiError(404, 'USER_NOT_FOUND', 'Cet utilisateur est introuvable.');

    await consumeConversationStateRateLimit(context.env, currentUserId);
    ({ conversationId } = await openDirectConversation(
      context.env,
      currentUserId,
      input.userId,
      input.reopen ?? false,
    ));
  } else {
    if (new Set(input.userIds).size !== input.userIds.length) {
      throw new ApiError(400, 'DUPLICATE_MEMBER', 'Chaque personne ne peut être ajoutée qu’une fois.');
    }
    if (input.userIds.includes(currentUserId)) {
      throw new ApiError(400, 'INVALID_RECIPIENT', 'Tu es déjà membre du groupe.');
    }

    const creationPayloadHash = await hashGroupCreationPayload(input.title, input.description, input.userIds);
    if (input.client_id) {
      const previous = await context.env.DB.prepare(
        `SELECT id, creation_payload_hash
         FROM conversations
         WHERE created_by = ? AND creation_client_id = ?
         LIMIT 1`,
      ).bind(currentUserId, input.client_id).first<{
        id: string;
        creation_payload_hash: string | null;
      }>();
      if (previous) {
        if (previous.creation_payload_hash !== creationPayloadHash) {
          throw new ApiError(
            409,
            'IDEMPOTENCY_KEY_REUSED',
            'Cette demande de création a déjà été utilisée avec d’autres informations.',
          );
        }
        conversationId = previous.id;
      }
    }

    if (!conversationId) {
      const placeholders = input.userIds.map(() => '?').join(', ');
      const members = await context.env.DB.prepare(
        `SELECT id FROM users WHERE id IN (${placeholders})`,
      ).bind(...input.userIds).all<{ id: string }>();
      if (!members.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier les membres.');
      if (members.results.length !== input.userIds.length) {
        throw new ApiError(404, 'GROUP_MEMBER_NOT_FOUND', 'Un ou plusieurs utilisateurs sont introuvables.');
      }
      if ((await findBlockedUsers(context.env, currentUserId, input.userIds)).size > 0) {
        throw new ApiError(404, 'GROUP_MEMBER_NOT_FOUND', 'Un ou plusieurs utilisateurs sont introuvables.');
      }

      conversationId = crypto.randomUUID();
      const statements = [
        context.env.DB.prepare(
          `INSERT INTO conversations (
             id, type, title, description, created_by, creation_client_id, creation_payload_hash
           ) VALUES (?, 'group', ?, ?, ?, ?, ?)`,
        ).bind(
          conversationId,
          input.title,
          input.description,
          currentUserId,
          input.client_id ?? null,
          input.client_id ? creationPayloadHash : null,
        ),
        context.env.DB.prepare(
          "INSERT INTO participants (conversation_id, user_id, role) VALUES (?, ?, 'admin')",
        ).bind(conversationId, currentUserId),
        ...input.userIds.map((userId) => context.env.DB.prepare(
          "INSERT INTO participants (conversation_id, user_id, role) VALUES (?, ?, 'member')",
        ).bind(conversationId, userId)),
      ];
      let batchSucceeded = false;
      try {
        const results = await context.env.DB.batch(statements);
        batchSucceeded = results.every((result) => result.success);
      } catch (error) {
        if (!input.client_id) throw error;
      }
      if (!batchSucceeded && input.client_id) {
        const duplicate = await context.env.DB.prepare(
          `SELECT id, creation_payload_hash
           FROM conversations
           WHERE created_by = ? AND creation_client_id = ?
           LIMIT 1`,
        ).bind(currentUserId, input.client_id).first<{
          id: string;
          creation_payload_hash: string | null;
        }>();
        if (duplicate?.creation_payload_hash === creationPayloadHash) {
          conversationId = duplicate.id;
        } else {
          throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de créer le groupe.');
        }
      } else if (!batchSucceeded) {
        throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de créer le groupe.');
      } else {
        createdConversation = true;
      }
    }

    const createdConversationId = conversationId;
    if (createdConversation && createdConversationId) {
      await Promise.all([currentUserId, ...input.userIds].map((memberId) =>
        publishConversationState(context.env, memberId, createdConversationId, 'conversation_state_changed')));
    }
  }

  if (!conversationId) throw new ApiError(500, 'DATABASE_ERROR', 'La discussion créée est introuvable.');
  const conversation = await context.env.DB.prepare(
    `${conversationSelect}
     WHERE c.id = ? AND mine.user_id = ?
     LIMIT 1`,
  )
    .bind(currentUserId, currentUserId, currentUserId, currentUserId, conversationId, currentUserId)
    .first<ConversationRecord>();
  if (!conversation) throw new ApiError(500, 'DATABASE_ERROR', 'La discussion créée est introuvable.');
  return context.json(
    { data: { conversation: toConversation(conversation) } },
    input.type === 'group' && !createdConversation ? 200 : 201,
  );
});

conversationRoutes.get('/', async (context) => {
  const userId = context.get('authUserId');
  const rawLimit = context.req.query('limit');
  const limit = rawLimit === undefined ? 30 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ApiError(400, 'INVALID_LIMIT', 'La limite doit être comprise entre 1 et 100.');
  }
  const cursor = context.req.query('cursor') ?? null;
  const search = (context.req.query('q') ?? '').trim().slice(0, 100);
  const parsedFilter = z.enum(['main', 'archived', 'all']).safeParse(
    context.req.query('filter') ?? 'main',
  );
  if (!parsedFilter.success) {
    throw new ApiError(400, 'INVALID_FILTER', 'Le filtre de discussions est invalide.');
  }
  const filter = parsedFilter.data;
  const rawType = context.req.query('type');
  if (rawType !== undefined && rawType !== 'groups') {
    throw new ApiError(400, 'INVALID_CONVERSATION_TYPE', 'Le type de discussion est invalide.');
  }
  const groupsOnly = rawType === 'groups';
  let groupCursor: z.infer<typeof groupConversationCursorSchema> | null = null;
  if (groupsOnly && cursor) {
    let decodedCursor: unknown;
    try {
      decodedCursor = JSON.parse(decodeURIComponent(cursor));
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof URIError)) throw error;
      throw new ApiError(400, 'INVALID_CURSOR', 'Le curseur des groupes est invalide.');
    }
    const parsedGroupCursor = groupConversationCursorSchema.safeParse(decodedCursor);
    if (!parsedGroupCursor.success) {
      throw new ApiError(400, 'INVALID_CURSOR', 'Le curseur des groupes est invalide.');
    }
    groupCursor = parsedGroupCursor.data;
  }
  const groupLastMessageAtSql = `(
    SELECT m.created_at
    FROM messages AS m
    WHERE m.conversation_id = c.id
      AND m.seq > mine.cleared_before_seq
      AND NOT EXISTS (
        SELECT 1 FROM message_suppressions AS suppression
        WHERE suppression.message_id = m.id AND suppression.user_id = mine.user_id
      )
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT 1
  )`;
  const result = await context.env.DB.prepare(
    `${conversationSelect}
     WHERE (
         ? = 'all'
         OR (? = 'archived' AND mine.archived = 1)
         OR (? = 'main' AND mine.archived = 0)
         OR (? = 1 AND c.type = 'group')
       )
       AND (
         ? = 1
         OR
         mine.deleted_at IS NULL
         OR EXISTS (
           SELECT 1 FROM messages AS visible_new_message
           WHERE visible_new_message.conversation_id = c.id
             AND visible_new_message.seq > mine.cleared_before_seq
             AND NOT EXISTS (
               SELECT 1 FROM message_suppressions AS suppression
               WHERE suppression.message_id = visible_new_message.id
                 AND suppression.user_id = mine.user_id
             )
         )
       )
       AND (
         ? = ''
         OR LOWER(
           CASE
             WHEN c.type = 'group' THEN COALESCE(c.title, 'Groupe')
             ELSE COALESCE(
               (
                 SELECT u.display_name
                 FROM participants AS other_participant
                 JOIN users AS u ON u.id = other_participant.user_id
                 WHERE other_participant.conversation_id = c.id
                   AND other_participant.user_id != mine.user_id
                 LIMIT 1
               ),
               'Discussion'
             )
           END
         ) LIKE '%' || LOWER(?) || '%'
         OR EXISTS (
           SELECT 1
           FROM messages AS searchable_message
           WHERE searchable_message.conversation_id = c.id
             AND searchable_message.id = (
               SELECT latest_message.id
               FROM messages AS latest_message
               WHERE latest_message.conversation_id = c.id
                 AND latest_message.seq > mine.cleared_before_seq
               ORDER BY latest_message.created_at DESC, latest_message.id DESC
               LIMIT 1
             )
             AND LOWER(searchable_message.body) LIKE '%' || LOWER(?) || '%'
         )
       )
       AND (
         ? = 1
         OR ? IS NULL
         OR EXISTS (
           SELECT 1
           FROM conversations AS cursor_conversation
           JOIN participants AS cursor_participant
             ON cursor_participant.conversation_id = cursor_conversation.id
           WHERE cursor_conversation.id = ?
             AND cursor_participant.user_id = ?
             AND (
               ? = 'all'
               OR ? = 1
               OR cursor_participant.archived = CASE WHEN ? = 'archived' THEN 1 ELSE 0 END
             )
             AND (
               mine.pinned < cursor_participant.pinned
               OR (
                 mine.pinned = cursor_participant.pinned
                 AND (
                   (
                     mine.pinned = 1
                     AND (
                       COALESCE(mine.pinned_at, '') > COALESCE(cursor_participant.pinned_at, '')
                       OR (
                         mine.pinned_at IS cursor_participant.pinned_at
                         AND (c.updated_at, c.id) < (cursor_conversation.updated_at, cursor_conversation.id)
                       )
                     )
                   )
                   OR (
                     mine.pinned = 0
                     AND (c.updated_at, c.id) < (cursor_conversation.updated_at, cursor_conversation.id)
                   )
                 )
               )
             )
         )
       )
       AND (
         ? = 0
         OR ? = 0
         OR COALESCE(${groupLastMessageAtSql}, '') < ?
         OR (
             COALESCE(${groupLastMessageAtSql}, '') = ?
             AND (
               COALESCE(c.title, 'Groupe') COLLATE NOCASE > ? COLLATE NOCASE
               OR (
                 COALESCE(c.title, 'Groupe') COLLATE NOCASE = ? COLLATE NOCASE
                 AND c.id > ?
               )
             )
         )
       )
     ORDER BY
       CASE WHEN ? = 1 THEN ${groupLastMessageAtSql} END DESC,
       CASE WHEN ? = 1 THEN title END COLLATE NOCASE ASC,
       CASE WHEN ? = 1 THEN c.id END ASC,
       CASE WHEN ? = 0 THEN mine.pinned END DESC,
       CASE WHEN ? = 0 THEN mine.pinned_at END ASC,
       CASE WHEN ? = 0 THEN c.updated_at END DESC,
       CASE WHEN ? = 0 THEN c.id END DESC
     LIMIT ?`,
  )
    .bind(
      userId, userId, userId, userId,
      filter, filter, filter, Number(groupsOnly),
      Number(groupsOnly),
      search, search, search,
      Number(groupsOnly), groupsOnly ? null : cursor, groupsOnly ? null : cursor,
      userId, filter, Number(groupsOnly), filter,
      Number(groupsOnly), Number(Boolean(groupCursor)),
      groupCursor?.lastMessageAt ?? '', groupCursor?.lastMessageAt ?? '',
      groupCursor?.title ?? '', groupCursor?.title ?? '', groupCursor?.id ?? '',
      Number(groupsOnly), Number(groupsOnly), Number(groupsOnly),
      Number(groupsOnly), Number(groupsOnly), Number(groupsOnly), Number(groupsOnly),
      limit + 1,
    )
    .all<ConversationRecord>();

  if (!result.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les discussions.');
  }
  const hasMore = result.results.length > limit;
  const page = result.results.slice(0, limit);
  const lastRecord = page.at(-1);
  const nextCursor = hasMore && lastRecord
    ? groupsOnly
      ? encodeURIComponent(JSON.stringify({
          lastMessageAt: lastRecord.last_message_at,
          title: lastRecord.title,
          id: lastRecord.id,
        }))
      : lastRecord.id
    : null;
  return context.json({
    data: {
      conversations: page.map(toConversation),
      nextCursor,
    },
  });
});

conversationRoutes.get('/socket', async (context) => {
  const identity = await authenticateWebSocket(context.req.raw, context.env, null);
  const id = context.env.CONVERSATIONS.idFromName(`user:${identity.userId}`);
  const objectUrl = new URL(context.req.url);
  objectUrl.pathname = '/api/conversations/socket';
  return context.env.CONVERSATIONS.get(id, { locationHint: 'afr' }).fetch(
    forwardWebSocketRequest(context.req.raw, objectUrl, identity),
  );
});

conversationRoutes.get('/preferences', async (context) => {
  const userId = context.get('authUserId');
  const user = await context.env.DB.prepare(
    'SELECT keep_archived FROM users WHERE id = ? LIMIT 1',
  ).bind(userId).first<{ keep_archived: number }>();
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');
  return context.json({ data: { keepArchived: Boolean(user.keep_archived) } });
});

conversationRoutes.patch('/preferences', async (context) => {
  const input = await readJsonBody(
    context,
    archivedPreferenceSchema,
    'La préférence de conservation des discussions archivées est invalide.',
  );
  const userId = context.get('authUserId');
  await consumeConversationStateRateLimit(context.env, userId);
  const result = await context.env.DB.prepare(
    'UPDATE users SET keep_archived = ? WHERE id = ?',
  ).bind(input.keepArchived ? 1 : 0, userId).run();
  if (!result.success || result.meta.changes < 1) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer cette préférence.');
  }
  return context.json({ data: { keepArchived: input.keepArchived } });
});

conversationRoutes.get('/:conversationId', async (context) => {
  const conversationId = context.req.param('conversationId');
  const userId = context.get('authUserId');
  const conversation = await context.env.DB.prepare(
    `${conversationSelect}
     WHERE c.id = ? AND mine.user_id = ?
       AND (
         c.type = 'group'
         OR
         mine.deleted_at IS NULL
         OR EXISTS (
           SELECT 1 FROM messages AS visible_new_message
           WHERE visible_new_message.conversation_id = c.id
             AND visible_new_message.seq > mine.cleared_before_seq
             AND NOT EXISTS (
               SELECT 1 FROM message_suppressions AS suppression
               WHERE suppression.message_id = visible_new_message.id
                 AND suppression.user_id = mine.user_id
             )
         )
       )
     LIMIT 1`,
  )
    .bind(userId, userId, userId, userId, conversationId, userId)
    .first<ConversationRecord>();
  if (!conversation) {
    throw new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Cette discussion est introuvable.');
  }
  return context.json({ data: { conversation: toConversation(conversation) } });
});

conversationRoutes.patch('/:conversationId/state', async (context) => {
  const conversationId = context.req.param('conversationId');
  const userId = context.get('authUserId');
  const input = await readJsonBody(
    context,
    conversationStateSchema,
    'Les nouveaux états de discussion sont invalides.',
  );
  await requireParticipant(context.env, conversationId, userId);
  await consumeConversationStateRateLimit(context.env, userId);

  const archived = input.archived === undefined ? null : Number(input.archived);
  const pinned = input.pinned === undefined ? null : Number(input.pinned);
  const hasMuteUpdate = input.muted_until !== undefined;
  const update = await context.env.DB.prepare(
    `UPDATE participants
     SET archived = CASE WHEN ? IS NULL THEN archived ELSE ? END,
         archived_at = CASE
           WHEN ? IS NULL THEN archived_at
           WHEN ? = 1 THEN COALESCE(archived_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
           ELSE NULL
         END,
         pinned = CASE
           WHEN ? = 1 THEN 0
           WHEN ? IS NULL THEN pinned
           ELSE ?
         END,
         pinned_at = CASE
           WHEN ? = 1 THEN NULL
           WHEN ? IS NULL THEN pinned_at
           WHEN ? = 1 THEN COALESCE(pinned_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
           ELSE NULL
         END,
         muted_until = CASE WHEN ? = 1 THEN ? ELSE muted_until END,
         muted_at = CASE WHEN ? = 1 THEN NULL ELSE muted_at END
     WHERE conversation_id = ? AND user_id = ?
       AND (
         ? != 1
         OR ? = 1
         OR (
           ((? IS NULL AND archived = 0) OR ? = 0)
           AND deleted_at IS NULL
           AND (
             pinned = 1
             OR (
               SELECT COUNT(*) FROM participants AS pinned_participant
               WHERE pinned_participant.user_id = ?
                 AND pinned_participant.pinned = 1
                 AND pinned_participant.archived = 0
                 AND pinned_participant.deleted_at IS NULL
                 AND pinned_participant.conversation_id != ?
             ) < ?
           )
         )
       )`,
  ).bind(
    archived, archived,
    archived, archived,
    archived, pinned, pinned,
    archived, pinned, pinned,
    Number(hasMuteUpdate), input.muted_until === 0 ? 0 : input.muted_until ?? null,
    Number(hasMuteUpdate),
    conversationId, userId,
    Number(input.pinned === true),
    Number(input.archived === true),
    archived, archived,
    userId, conversationId, MAX_PINNED_CONVERSATIONS,
  ).run();
  if (!update.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de modifier cette discussion.');
  }
  const changed = update.meta.changes === 1;
  if (update.meta.changes !== 1) {
    const current = await context.env.DB.prepare(
      `SELECT archived, pinned, muted_until, deleted_at, cleared_before_seq, pinned_at
       FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1`,
    ).bind(conversationId, userId).first<ConversationStateRecord>();
    if (!current) {
      throw new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Cette discussion est introuvable.');
    }
    const requestedPinned = input.archived === true ? false : input.pinned;
    const alreadyApplied = (input.archived === undefined || Boolean(current.archived) === input.archived)
      && (requestedPinned === undefined || Boolean(current.pinned) === requestedPinned)
      && (!hasMuteUpdate || current.muted_until === input.muted_until);
    if (!alreadyApplied && input.pinned === true) {
      const count = await context.env.DB.prepare(
        `SELECT COUNT(*) AS count FROM participants
         WHERE user_id = ? AND pinned = 1 AND archived = 0
           AND deleted_at IS NULL AND conversation_id != ?`,
      ).bind(userId, conversationId).first<{ count: number }>();
      if (!canPinConversation(
        count?.count ?? 0,
        Boolean(current.pinned),
        Boolean(current.archived),
        current.deleted_at !== null,
      )) {
        if (current.archived || current.deleted_at) {
          throw new ApiError(409, 'PIN_REQUIRES_MAIN', 'Désarchive la discussion avant de l’épingler.');
        }
        throw new ApiError(
          409,
          'PIN_LIMIT_REACHED',
          `Tu peux épingler ${MAX_PINNED_CONVERSATIONS} discussions maximum.`,
        );
      }
    }
    if (!alreadyApplied) {
      throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de modifier cette discussion.');
    }
  }
  if (hasMuteUpdate) {
    const muteResult = input.muted_until === null
      ? await context.env.DB.prepare(
          'DELETE FROM mutes WHERE conversation_id = ? AND user_id = ?',
        ).bind(conversationId, userId).run()
      : await context.env.DB.prepare(
          `INSERT INTO mutes (conversation_id, user_id, muted_until)
           VALUES (?, ?, ?)
           ON CONFLICT(conversation_id, user_id) DO UPDATE SET
             muted_until = excluded.muted_until,
             created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        ).bind(
          conversationId,
          userId,
          input.muted_until === 0 ? null : input.muted_until,
        ).run();
    if (!muteResult.success) {
      throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de synchroniser la sourdine.');
    }
  }
  if (changed) {
    await publishConversationState(context.env, userId, conversationId, 'conversation_state_changed');
  }
  const state = await context.env.DB.prepare(
    `SELECT archived, pinned, pinned_at, muted_until, deleted_at, cleared_before_seq
     FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1`,
  ).bind(conversationId, userId).first<ConversationStateRecord>();
  if (!state) throw new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Cette discussion est introuvable.');
  return context.json({
    data: {
      conversationId,
      state: {
        archived: Boolean(state.archived),
        pinned: Boolean(state.pinned),
        pinnedAt: state.pinned_at,
        mutedUntil: state.muted_until,
        deletedAt: state.deleted_at,
        clearedBeforeSeq: state.cleared_before_seq,
      },
    },
  });
});

conversationRoutes.post('/state/bulk', async (context) => {
  const userId = context.get('authUserId');
  const input = await readJsonBody(
    context,
    bulkConversationStateSchema,
    'Les nouveaux états des discussions sont invalides.',
  );
  await consumeConversationStateRateLimit(context.env, userId);

  const ids = input.conversationIds;
  const selectedIdsJson = JSON.stringify(ids);
  const state = input.state;
  const archived = state?.archived === undefined ? null : Number(state.archived);
  const pinned = state?.pinned === undefined ? null : Number(state.pinned);
  const hasMuteUpdate = state?.muted_until !== undefined;
  const isPinning = state?.pinned === true && state.archived !== true;
  const isDeleting = input.deleted === true;
  const statements = [context.env.DB.prepare(
    `UPDATE participants
     SET archived = CASE WHEN ? IS NULL THEN archived ELSE ? END,
         archived_at = CASE
           WHEN ? IS NULL THEN archived_at
           WHEN ? = 1 THEN COALESCE(archived_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
           ELSE NULL
         END,
         pinned = CASE
           WHEN ? = 1 THEN 0
           WHEN ? IS NULL THEN pinned
           ELSE ?
         END,
         pinned_at = CASE
           WHEN ? = 1 THEN NULL
           WHEN ? IS NULL THEN pinned_at
           WHEN ? = 1 THEN COALESCE(pinned_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
           ELSE NULL
         END,
         muted_until = CASE WHEN ? = 1 THEN ? ELSE muted_until END,
         muted_at = CASE WHEN ? = 1 THEN NULL ELSE muted_at END,
         deleted_at = CASE
           WHEN ? = 1 THEN COALESCE(deleted_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
           ELSE deleted_at
         END,
         cleared_before_seq = CASE WHEN ? = 1 THEN MAX(
           cleared_before_seq,
           COALESCE((SELECT last_message_seq FROM conversations
                     WHERE conversations.id = participants.conversation_id), 0)
         ) ELSE cleared_before_seq END,
         hidden_at = CASE WHEN ? = 1 THEN NULL ELSE hidden_at END
     WHERE user_id = ?
       AND conversation_id IN (SELECT value FROM json_each(?))
       AND (
         SELECT COUNT(*) FROM participants AS owned
         WHERE owned.user_id = ? AND owned.conversation_id IN (SELECT value FROM json_each(?))
       ) = ?
       AND (
         ? != 1
         OR (
           NOT EXISTS (
             SELECT 1 FROM participants AS selected
             WHERE selected.user_id = ? AND selected.conversation_id IN (SELECT value FROM json_each(?))
               AND (selected.archived = 1 OR selected.deleted_at IS NOT NULL)
           )
           AND (
             SELECT COUNT(*) FROM participants AS active_pin
             WHERE active_pin.user_id = ? AND active_pin.pinned = 1
               AND active_pin.archived = 0 AND active_pin.deleted_at IS NULL
               AND active_pin.conversation_id NOT IN (SELECT value FROM json_each(?))
           ) + (
             SELECT COUNT(*) FROM participants AS new_pin
             WHERE new_pin.user_id = ? AND new_pin.conversation_id IN (SELECT value FROM json_each(?))
               AND new_pin.pinned = 0
           ) <= ?
         )
       )`,
  ).bind(
    archived, archived, archived, archived,
    Number(isDeleting || state?.archived === true), pinned, pinned,
    Number(isDeleting || state?.archived === true), pinned, pinned,
    Number(hasMuteUpdate), state?.muted_until === 0 ? 0 : state?.muted_until ?? null,
    Number(hasMuteUpdate),
    Number(isDeleting), Number(isDeleting), Number(isDeleting),
    userId, selectedIdsJson,
    userId, selectedIdsJson, ids.length,
    Number(isPinning), userId, selectedIdsJson,
    userId, selectedIdsJson, userId, selectedIdsJson, MAX_PINNED_CONVERSATIONS,
  )];
  if (hasMuteUpdate) {
    const expectedStateChecks = ['user_id = ?', 'conversation_id IN (SELECT value FROM json_each(?))'];
    const expectedStateBindings: unknown[] = [userId, selectedIdsJson];
    if (state?.archived !== undefined) {
      expectedStateChecks.push('archived = ?');
      expectedStateBindings.push(Number(state.archived));
    }
    const expectedPinned = state?.archived === true ? 0 : pinned;
    if (expectedPinned !== null) {
      expectedStateChecks.push('pinned = ?');
      expectedStateBindings.push(expectedPinned);
    }
    expectedStateChecks.push('muted_until IS ?');
    expectedStateBindings.push(state?.muted_until === 0 ? 0 : state?.muted_until ?? null);
    const expectedStatesSql = `SELECT COUNT(*) FROM participants
      WHERE ${expectedStateChecks.join(' AND ')}`;
    statements.push(state?.muted_until === null
      ? context.env.DB.prepare(
          `DELETE FROM mutes
           WHERE user_id = ? AND conversation_id IN (SELECT value FROM json_each(?))
             AND (${expectedStatesSql}) = ?`,
        ).bind(userId, selectedIdsJson, ...expectedStateBindings, ids.length)
      : context.env.DB.prepare(
          `INSERT INTO mutes (conversation_id, user_id, muted_until)
           SELECT selected.conversation_id, ?, ?
           FROM participants AS selected
           WHERE selected.user_id = ?
             AND selected.conversation_id IN (SELECT value FROM json_each(?))
             AND (${expectedStatesSql}) = ?
           ON CONFLICT(conversation_id, user_id) DO UPDATE SET
             muted_until = excluded.muted_until,
             created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        ).bind(
          userId, state?.muted_until === 0 ? null : state?.muted_until,
          userId, selectedIdsJson, ...expectedStateBindings, ids.length,
        ));
  }
  const updates = await context.env.DB.batch(statements);
  if (updates.some((result) => !result.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de modifier ces discussions.');
  }

  const result = await context.env.DB.prepare(
    `SELECT conversation_id, archived, pinned, pinned_at, muted_until,
            deleted_at, cleared_before_seq
     FROM participants
     WHERE user_id = ? AND conversation_id IN (SELECT value FROM json_each(?))`,
  ).bind(userId, selectedIdsJson).all<ConversationStateRecord & { conversation_id: string }>();
  if (!result.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier les états des discussions.');
  }
  if (result.results.length !== ids.length) {
    throw new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Une ou plusieurs discussions sont introuvables.');
  }

  const records = new Map(result.results.map((record) => [record.conversation_id, record]));
  if (isPinning && result.results.some((record) =>
    Boolean(record.archived) || record.deleted_at !== null,
  )) {
    throw new ApiError(409, 'PIN_REQUIRES_MAIN', 'Désarchive les discussions avant de les épingler.');
  }
  if (isPinning) {
    const activePins = await context.env.DB.prepare(
      `SELECT COUNT(*) AS count FROM participants
       WHERE user_id = ? AND pinned = 1 AND archived = 0 AND deleted_at IS NULL
         AND conversation_id NOT IN (SELECT value FROM json_each(?))`,
    ).bind(userId, selectedIdsJson).first<{ count: number }>();
    const newlyPinned = result.results.filter((record) => !record.pinned).length;
    if ((activePins?.count ?? 0) + newlyPinned > MAX_PINNED_CONVERSATIONS) {
      throw new ApiError(
        409,
        'PIN_LIMIT_REACHED',
        `Tu peux épingler ${MAX_PINNED_CONVERSATIONS} discussions maximum.`,
      );
    }
  }

  for (const id of ids) {
    const record = records.get(id);
    if (!record) throw new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Cette discussion est introuvable.');
    const stateMatches = isDeleting
      ? record.deleted_at !== null
      : (archived === null || Boolean(record.archived) === Boolean(archived))
        && (pinned === null || Boolean(record.pinned) === Boolean(pinned))
        && (!hasMuteUpdate || record.muted_until === state?.muted_until);
    if (!stateMatches) {
      throw new ApiError(409, 'CONVERSATION_STATE_CONFLICT', 'Les états des discussions ont changé. Réessaie.');
    }
  }

  await publishConversationStateBatch(
    context.env,
    userId,
    ids.map((id) => ({ conversationId: id, ...records.get(id)! })),
  );
  return context.json({
    data: {
      states: ids.map((id) => {
        const record = records.get(id)!;
        return {
          conversationId: id,
          state: {
            archived: Boolean(record.archived),
            pinned: Boolean(record.pinned),
            pinnedAt: record.pinned_at,
            mutedUntil: record.muted_until,
            deletedAt: record.deleted_at,
            clearedBeforeSeq: record.cleared_before_seq,
          },
        };
      }),
    },
  });
});

conversationRoutes.patch('/:conversationId/settings', async (context) => {
  const conversationId = context.req.param('conversationId');
  const userId = context.get('authUserId');
  const input = await readJsonBody(
    context,
    conversationSettingsSchema,
    'Cette action de discussion est invalide.',
  );
  if ('groupInfoPermission' in input) {
    await requireGroupAdmin(context.env, conversationId, userId);
    const result = await context.env.DB.prepare(
      `UPDATE conversations
       SET group_info_permission = ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND type = 'group'`,
    ).bind(input.groupInfoPermission, conversationId).run();
    if (!result.success) {
      throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de modifier les autorisations du groupe.');
    }
    return context.json({ data: { conversationId, groupInfoPermission: input.groupInfoPermission } });
  }
  const { action } = input;
  const statements: Record<typeof action, string> = {
    pin: `UPDATE participants
          SET pinned_at = COALESCE(pinned_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), pinned = 1
          WHERE conversation_id = ? AND user_id = ? AND archived = 0 AND deleted_at IS NULL
            AND (pinned = 1 OR (
              SELECT COUNT(*) FROM participants AS pinned_participant
              WHERE pinned_participant.user_id = participants.user_id
                AND pinned_participant.pinned = 1 AND pinned_participant.archived = 0
                AND pinned_participant.deleted_at IS NULL
            ) < ${MAX_PINNED_CONVERSATIONS})`,
    unpin: 'UPDATE participants SET pinned_at = NULL, pinned = 0 WHERE conversation_id = ? AND user_id = ? AND pinned = 1',
    archive: "UPDATE participants SET archived_at = COALESCE(archived_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), archived = 1, pinned_at = NULL, pinned = 0 WHERE conversation_id = ? AND user_id = ?",
    unarchive: 'UPDATE participants SET archived_at = NULL, archived = 0 WHERE conversation_id = ? AND user_id = ? AND archived = 1',
    read: "UPDATE participants SET last_read_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE conversation_id = ? AND user_id = ?",
    unread: "UPDATE participants SET last_read_at = '1970-01-01T00:00:00.000Z' WHERE conversation_id = ? AND user_id = ?",
    mute: "UPDATE participants SET muted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), muted_until = 0 WHERE conversation_id = ? AND user_id = ? AND muted_at IS NULL",
    unmute: 'UPDATE participants SET muted_at = NULL, muted_until = NULL WHERE conversation_id = ? AND user_id = ? AND muted_at IS NOT NULL',
  };
  if (['pin', 'unpin', 'archive', 'unarchive', 'mute', 'unmute'].includes(action)) {
    await consumeConversationStateRateLimit(context.env, userId);
  }
  const result = await context.env.DB.prepare(
    `${statements[action]} AND EXISTS (
       SELECT 1 FROM conversations WHERE id = ? AND id = participants.conversation_id
     )`,
  )
    .bind(conversationId, userId, conversationId)
    .run();
  if (!result.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de modifier cette discussion.');
  }
  if (result.meta.changes !== 1) {
    await requireParticipant(context.env, conversationId, userId);
    if (action === 'pin') {
      const state = await context.env.DB.prepare(
        'SELECT archived, deleted_at FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1',
      ).bind(conversationId, userId).first<{ archived: number; deleted_at: string | null }>();
      if (state?.archived || state?.deleted_at) {
        throw new ApiError(409, 'PIN_REQUIRES_MAIN', 'Désarchive la discussion avant de l’épingler.');
      }
      const count = await context.env.DB.prepare(
        `SELECT COUNT(*) AS count FROM participants
         WHERE user_id = ? AND pinned = 1 AND archived = 0 AND deleted_at IS NULL`,
      ).bind(userId).first<{ count: number }>();
      if ((count?.count ?? 0) >= MAX_PINNED_CONVERSATIONS) {
        throw new ApiError(
          409,
          'PIN_LIMIT_REACHED',
          `Tu peux épingler ${MAX_PINNED_CONVERSATIONS} discussions maximum.`,
        );
      }
    }
  }
  if (['pin', 'unpin', 'archive', 'unarchive', 'mute', 'unmute'].includes(action)) {
    await publishConversationState(context.env, userId, conversationId, 'conversation_state_changed');
  }
  return context.json({ data: { conversationId, action } });
});

conversationRoutes.patch('/:conversationId/mute', async (context) => {
  const conversationId = context.req.param('conversationId');
  const userId = context.get('authUserId');
  const input = await readJsonBody(context, muteDurationSchema, 'Choisis une durée de sourdine valide.');
  await requireParticipant(context.env, conversationId, userId);
  await consumeConversationStateRateLimit(context.env, userId);

  if (input.duration === 'off') {
    const result = await context.env.DB.prepare(
      'DELETE FROM mutes WHERE conversation_id = ? AND user_id = ?',
    ).bind(conversationId, userId).run();
    if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de réactiver les notifications.');
    const legacy = await context.env.DB.prepare(
      'UPDATE participants SET muted_at = NULL, muted_until = NULL WHERE conversation_id = ? AND user_id = ?',
    ).bind(conversationId, userId).run();
    if (!legacy.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de réactiver les notifications.');
  } else {
    const mutedUntil = input.duration === '8h'
      ? Math.floor(Date.now() / 1000) + 8 * 60 * 60
      : input.duration === '1w'
        ? Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60
        : 0;
    const result = await context.env.DB.prepare(
      `INSERT INTO mutes (conversation_id, user_id, muted_until)
       VALUES (?, ?, ?)
       ON CONFLICT(conversation_id, user_id) DO UPDATE SET
         muted_until = excluded.muted_until,
         created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    ).bind(conversationId, userId, mutedUntil).run();
    if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de mettre cette discussion en sourdine.');
    const legacy = await context.env.DB.prepare(
      'UPDATE participants SET muted_at = NULL, muted_until = ? WHERE conversation_id = ? AND user_id = ?',
    ).bind(mutedUntil, conversationId, userId).run();
    if (!legacy.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de mettre cette discussion en sourdine.');
  }
  await publishConversationState(context.env, userId, conversationId, 'conversation_state_changed');
  return context.json({ data: { conversationId, duration: input.duration } });
});

conversationRoutes.delete('/:conversationId', async (context) => {
  const conversationId = context.req.param('conversationId');
  const userId = context.get('authUserId');
  let rawBody: unknown = {};
  try {
    rawBody = await context.req.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const parsedBody = deleteConversationSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    throw new ApiError(400, 'INVALID_CONVERSATION_STATE', 'Le seuil de suppression de la discussion est invalide.');
  }
  await requireParticipant(context.env, conversationId, userId);
  await consumeConversationStateRateLimit(context.env, userId);
  const participantState = await context.env.DB.prepare(
    'SELECT cleared_before_seq FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1',
  ).bind(conversationId, userId).first<{ cleared_before_seq: number }>();
  const latestMessage = await context.env.DB.prepare(
    'SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM messages WHERE conversation_id = ?',
  ).bind(conversationId).first<{ latest_seq: number }>();
  if (!participantState || !latestMessage) {
    throw new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Cette discussion est introuvable.');
  }
  const clearedBeforeSeq = advanceClearedBeforeSeq(
    participantState.cleared_before_seq,
    parsedBody.data.clearedBeforeSeq,
    latestMessage.latest_seq,
  );
  const result = await context.env.DB.prepare(
    `UPDATE participants
     SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
         cleared_before_seq = MAX(
           cleared_before_seq,
           ?,
           COALESCE((
             SELECT MAX(messages.seq)
             FROM messages
             WHERE messages.conversation_id = participants.conversation_id
           ), 0)
         ),
         hidden_at = NULL,
         pinned = 0,
         pinned_at = NULL
     WHERE conversation_id = ? AND user_id = ? AND deleted_at IS NULL`,
  )
    .bind(clearedBeforeSeq, conversationId, userId)
    .run();
  if (!result.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de supprimer cette discussion.');
  }
  if (result.meta.changes === 1) {
    await publishConversationState(context.env, userId, conversationId, 'conversation_state_changed');
  }
  const state = await context.env.DB.prepare(
    `SELECT archived, pinned, pinned_at, muted_until, deleted_at, cleared_before_seq
     FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1`,
  ).bind(conversationId, userId).first<ConversationStateRecord>();
  if (!state) throw new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Cette discussion est introuvable.');
  return context.json({
    data: {
      conversationId,
      deleted: true,
      state: {
        archived: Boolean(state.archived),
        pinned: Boolean(state.pinned),
        pinnedAt: state.pinned_at,
        mutedUntil: state.muted_until,
        deletedAt: state.deleted_at,
        clearedBeforeSeq: state.cleared_before_seq,
      },
    },
  });
});

conversationRoutes.post('/:conversationId/clear', async (context) => {
  const conversationId = context.req.param('conversationId');
  const userId = context.get('authUserId');
  await requireParticipant(context.env, conversationId, userId);
  await consumeMessageDeletionRateLimit(context.env, userId);

  const results = await context.env.DB.batch([
    context.env.DB.prepare(
      `INSERT OR IGNORE INTO message_suppressions (message_id, user_id)
       SELECT id, ? FROM messages WHERE conversation_id = ?`,
    ).bind(userId, conversationId),
    context.env.DB.prepare(
      `UPDATE participants SET last_read_at = ?
       WHERE conversation_id = ? AND user_id = ?`,
    ).bind(new Date().toISOString(), conversationId, userId),
  ]);
  if (results.some((result) => !result.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vider cette discussion.');
  }
  return context.json({
    data: {
      conversationId,
      cleared: true,
      suppressedCount: results[0].meta.changes,
    },
  });
});

conversationRoutes.post('/:conversationId/messages', async (context) => {
  const conversationId = context.req.param('conversationId');
  const userId = context.get('authUserId');
  await requireParticipant(context.env, conversationId, userId);
  const directPeer = await context.env.DB.prepare(
    `SELECT peer.user_id
     FROM conversations AS conversation
     JOIN participants AS mine
       ON mine.conversation_id = conversation.id AND mine.user_id = ?
     JOIN participants AS peer
       ON peer.conversation_id = conversation.id AND peer.user_id != mine.user_id
     WHERE conversation.id = ? AND conversation.type = 'direct'
     LIMIT 1`,
  ).bind(userId, conversationId).first<{ user_id: string }>();
  const isOfficial = await context.env.DB.prepare(
    `SELECT 1 FROM users WHERE id = ? AND username = 'mboa.messenger' AND role = 'admin' LIMIT 1`,
  ).bind(userId).first();
  const blockedDirectPeerId = !isOfficial && directPeer &&
    await hasBlockRelation(context.env, userId, directPeer.user_id)
    ? directPeer.user_id
    : null;
  const input = await readJsonBody(
    context,
    createMessageSchema,
    'Saisis un message valide de 1 à 4 000 caractères.',
  );
  if (input.storyId && !await findVisibleStory(context.env, input.storyId, userId)) {
    throw new ApiError(404, 'STORY_NOT_FOUND', 'Cette story est introuvable ou privée.');
  }
  if (input.sharedPostId) {
    const sharedPost = await context.env.DB.prepare(
      `SELECT 1 FROM posts AS p JOIN users AS author ON author.id = p.author_id
       WHERE p.id = ? AND p.deleted_at IS NULL AND author.deleted_at IS NULL
         AND ((author.username = 'mboa.messenger' AND author.role = 'admin') OR NOT EXISTS (
           SELECT 1 FROM blocks AS block
           WHERE (block.blocker_id = ? AND block.blocked_id = p.author_id)
              OR (block.blocked_id = ? AND block.blocker_id = p.author_id)
         )) LIMIT 1`,
    ).bind(input.sharedPostId, userId, userId).first();
    if (!sharedPost) throw new ApiError(404, 'POST_NOT_FOUND', 'Cette publication est introuvable.');
  }
  const existing = await context.env.DB.prepare(
    `SELECT id FROM messages
     WHERE conversation_id = ? AND sender_id = ? AND client_message_id = ? LIMIT 1`,
  ).bind(conversationId, userId, input.clientMessageId).first<{ id: string }>();
  const restoredParticipants = !existing
    ? await context.env.DB.prepare(
        `SELECT participants.user_id, participants.deleted_at, participants.hidden_at,
                participants.archived
         FROM participants
         JOIN users ON users.id = participants.user_id
         WHERE participants.conversation_id = ?
           AND (
             participants.user_id = ?
             OR (? IS NULL AND participants.user_id != ?)
           )
           AND (
             participants.deleted_at IS NOT NULL
             OR participants.hidden_at IS NOT NULL
             OR (participants.archived = 1 AND users.keep_archived = 0)
           )`,
      ).bind(conversationId, userId, blockedDirectPeerId, userId).all<{
        user_id: string;
        deleted_at: string | null;
        hidden_at: string | null;
        archived: number;
      }>()
    : null;
  if (restoredParticipants && !restoredParticipants.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier l’état des discussions destinataires.');
  }
  let mediaRows: Array<{
    id: string;
    type: 'image' | 'video' | 'audio' | 'document';
    media_key: string;
    owner_id: string;
    conversation_id: string;
    message_id: string | null;
    size: number;
    thumb_key: string | null;
  }> = [];
  if (!existing && input.type !== 'text') {
    const placeholders = input.mediaIds.map(() => '?').join(', ');
    const mediaResult = await context.env.DB.prepare(
      `SELECT id, type, media_key, owner_id, conversation_id, message_id, size, thumb_key
       FROM media WHERE id IN (${placeholders})`,
    ).bind(...input.mediaIds).all<typeof mediaRows[number]>();
    if (!mediaResult.success || mediaResult.results.length !== input.mediaIds.length) {
      throw new ApiError(400, 'INVALID_MEDIA', 'Un ou plusieurs fichiers sont introuvables.');
    }
    const mediaById = new Map(mediaResult.results.map((item) => [item.id, item]));
    mediaRows = input.mediaIds.map((mediaId) => mediaById.get(mediaId)!);
    const expectedType = input.type === 'album' ? null : input.type;
    for (const item of mediaRows) {
      if (item.owner_id !== userId || item.conversation_id !== conversationId || item.message_id !== null
        || (expectedType && item.type !== expectedType)
        || (input.type === 'album' && item.type !== 'image' && item.type !== 'video')) {
        throw new ApiError(400, 'INVALID_MEDIA', 'Un fichier ne peut pas être joint à ce message.');
      }
      const stored = await context.env.STATUS_MEDIA.head(item.media_key);
      if (!stored || stored.size !== item.size) {
        throw new ApiError(409, 'MEDIA_UPLOAD_INCOMPLETE', 'Un ou plusieurs fichiers ne sont pas encore complètement envoyés.');
      }
      if (item.type === 'video') {
        if (!item.thumb_key || !await context.env.STATUS_MEDIA.head(item.thumb_key)) {
          throw new ApiError(409, 'MEDIA_UPLOAD_INCOMPLETE', 'La miniature vidéo n’a pas encore été envoyée.');
        }
      }
    }
  }
  const reservedSequence = existing
    ? 0
    : await reserveConversationMessageSequence(context.env, conversationId);
  const id = existing?.id ?? crypto.randomUUID();
  const batch = [
    context.env.DB.prepare(
      `INSERT INTO messages (
         id, conversation_id, sender_id, body, media_url, message_type,
         client_message_id, reply_to_id, story_id, shared_post_id, seq
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE ? IS NULL OR EXISTS (
         SELECT 1 FROM messages WHERE id = ? AND conversation_id = ?
       )
       ON CONFLICT(conversation_id, sender_id, client_message_id) DO NOTHING
       RETURNING id`,
    ).bind(
      id,
      conversationId,
      userId,
      input.text,
      mediaRows[0]?.media_key ?? null,
      input.type,
      input.clientMessageId,
      input.replyToId ?? null,
      input.storyId ?? null,
      input.sharedPostId ?? null,
      reservedSequence,
      input.replyToId ?? null,
      input.replyToId ?? '',
      conversationId,
    ),
    context.env.DB.prepare(
      `UPDATE conversations
       SET last_message_seq = COALESCE((
             SELECT MAX(messages.seq) FROM messages
             WHERE messages.conversation_id = conversations.id
           ), last_message_seq),
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND EXISTS (
         SELECT 1 FROM participants WHERE conversation_id = ? AND user_id = ?
       )`,
    ).bind(conversationId, conversationId, userId),
    ...(restoredParticipants?.results ?? []).map((participant) => context.env.DB.prepare(
      `UPDATE participants
       SET deleted_at = NULL,
           hidden_at = NULL,
           archived = CASE
             WHEN (SELECT keep_archived FROM users WHERE id = ?) = 0 THEN 0
             ELSE archived
           END,
           archived_at = CASE
             WHEN (SELECT keep_archived FROM users WHERE id = ?) = 0 THEN NULL
             ELSE archived_at
           END
       WHERE conversation_id = ? AND user_id = ?`,
    ).bind(participant.user_id, participant.user_id, conversationId, participant.user_id)),
    ...mediaRows.map((media, sortOrder) => context.env.DB.prepare(
      `UPDATE media SET message_id = ?, sort_order = ?, upload_expires_at = ?
       WHERE id = ? AND owner_id = ? AND conversation_id = ? AND message_id IS NULL`,
    ).bind(id, sortOrder, Number.MAX_SAFE_INTEGER, media.id, userId, conversationId)),
  ];
  if (input.sharedPostId && !existing) {
    batch.push(context.env.DB.prepare(
      `INSERT OR IGNORE INTO post_shares (id, post_id, shared_by, conversation_id, idempotency_key, created_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (
         SELECT 1 FROM messages WHERE conversation_id = ? AND sender_id = ? AND client_message_id = ?
       )`,
    ).bind(crypto.randomUUID(), input.sharedPostId, userId, conversationId, input.clientMessageId,
      new Date().toISOString(), conversationId, userId, input.clientMessageId));
  }
  if (blockedDirectPeerId && !existing) {
    batch.push(context.env.DB.prepare(
      `INSERT OR IGNORE INTO message_suppressions (message_id, user_id)
       SELECT ?, ? WHERE EXISTS (SELECT 1 FROM messages WHERE id = ?)`,
    ).bind(id, blockedDirectPeerId, id));
  }
  const result = await context.env.DB.batch(batch);
  if (result.some((item) => !item.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer ce message.');
  }
  const messageWasInserted = !existing && (result[0]?.meta.changes ?? 0) > 0;
  for (const participant of restoredParticipants?.results ?? []) {
    await publishConversationState(
      context.env,
      participant.user_id,
      conversationId,
      participant.deleted_at || participant.hidden_at
        ? 'conversation_restored'
        : 'conversation_state_changed',
    );
  }
  const record = await context.env.DB.prepare(
    `SELECT
       m.id, m.conversation_id, m.seq, m.sender_id, m.body, m.created_at,
      m.reply_to_id, m.message_type, m.shared_post_id,
       m.deleted_for_all, m.deleted_by,
       ${messageMediaJsonSql},
      story.id AS story_id, story.type AS story_type, story.body AS story_body,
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
       END AS delivery_status
       , (SELECT COALESCE(
            json_group_array(json_object('emoji', r.emoji, 'userId', r.user_id)),
            '[]'
          )
          FROM message_reactions AS r WHERE r.message_id = m.id) AS reactions
       , EXISTS (
           SELECT 1 FROM message_listens AS listens
           WHERE listens.message_id = m.id AND listens.user_id != m.sender_id
         ) AS listened
     FROM messages AS m
     LEFT JOIN messages AS reply
       ON reply.id = m.reply_to_id AND reply.conversation_id = m.conversation_id
     LEFT JOIN stories AS story ON story.id = m.story_id
     WHERE m.conversation_id = ? AND m.sender_id = ? AND m.client_message_id = ?
     LIMIT 1`,
  )
    .bind(conversationId, userId, input.clientMessageId)
    .first<MessageRecord>();
  if (!record) throw new ApiError(500, 'DATABASE_ERROR', 'Le message enregistré est introuvable.');
  if (!blockedDirectPeerId) {
    await broadcastConversationEvent(context.env.CONVERSATIONS, conversationId, {
      type: 'message',
      data: {
        ...toMessage(record),
        clientMessageId: input.clientMessageId,
      },
    });
    if (messageWasInserted) {
      context.executionCtx.waitUntil(
        scheduleMessageDeliveryPush(context.env, {
          conversationId,
          messageId: record.id,
          senderId: userId,
          sequence: record.seq,
          type: input.type,
          text: input.text,
        }).catch((error: unknown) => {
          console.error('Message push notifications could not be delivered.', error);
        }),
      );
    }
  }
  return context.json({ data: { message: toMessage(record) } }, 201);
});

conversationRoutes.post('/:conversationId/messages/read', async (context) => {
  const conversationId = context.req.param('conversationId');
  const userId = context.get('authUserId');
  const input = await readJsonBody(
    context,
    readMessagesSchema,
    'Le message à marquer comme lu est invalide.',
  );
  const recorded = await recordConversationReceipt(
    context.env,
    conversationId,
    userId,
    input.throughMessageId,
    'read',
  );
  if (!recorded) {
    throw new ApiError(400, 'INVALID_CURSOR', 'Le message à marquer comme lu est introuvable.');
  }

  return context.json({ data: { conversationId, throughMessageId: input.throughMessageId } });
});

conversationRoutes.post('/:conversationId/messages/:messageId/listened', async (context) => {
  const conversationId = context.req.param('conversationId');
  const messageId = context.req.param('messageId');
  const userId = context.get('authUserId');
  await requireParticipant(context.env, conversationId, userId);
  const result = await context.env.DB.prepare(
    `INSERT INTO message_listens (message_id, user_id)
     SELECT ?, ?
     WHERE EXISTS (
       SELECT 1 FROM messages AS message
       JOIN media ON media.message_id = message.id AND media.type = 'audio'
       WHERE message.id = ? AND message.conversation_id = ? AND message.sender_id != ?
     )
     ON CONFLICT(message_id, user_id) DO NOTHING`,
  ).bind(messageId, userId, messageId, conversationId, userId).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de confirmer l’écoute du message vocal.');
  if (result.meta.changes === 0) {
    const existing = await context.env.DB.prepare(
      `SELECT 1 AS listened
       FROM message_listens WHERE message_id = ? AND user_id = ?`,
    ).bind(messageId, userId).first<{ listened: number }>();
    if (!existing) throw new ApiError(404, 'MESSAGE_NOT_FOUND', 'Ce message vocal est introuvable.');
  } else {
    await broadcastConversationEvent(context.env.CONVERSATIONS, conversationId, {
      type: 'listened',
      data: { conversationId, messageId, userId },
    });
  }
  return context.json({ data: { messageId, listened: true } });
});

conversationRoutes.post('/:conversationId/messages/:messageId/reactions', async (context) => {
  const conversationId = context.req.param('conversationId');
  const messageId = context.req.param('messageId');
  const userId = context.get('authUserId');
  await requireParticipant(context.env, conversationId, userId);
  const { emoji } = await readJsonBody(
    context,
    messageReactionSchema,
    'Choisis une réaction emoji disponible.',
  );
  const result = await context.env.DB.prepare(
    `INSERT INTO message_reactions (message_id, user_id, emoji)
     SELECT ?, ?, ?
     WHERE EXISTS (
       SELECT 1 FROM messages WHERE id = ? AND conversation_id = ?
     )
     ON CONFLICT(message_id, user_id) DO UPDATE
       SET emoji = excluded.emoji
       WHERE message_reactions.emoji != excluded.emoji`,
  )
    .bind(messageId, userId, emoji, messageId, conversationId)
    .run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer la réaction.');
  if (result.meta.changes === 0) {
    const message = await context.env.DB.prepare(
      'SELECT 1 FROM messages WHERE id = ? AND conversation_id = ? LIMIT 1',
    )
      .bind(messageId, conversationId)
      .first();
    if (!message) throw new ApiError(404, 'MESSAGE_NOT_FOUND', 'Ce message est introuvable.');
  }
  await broadcastConversationEvent(context.env.CONVERSATIONS, conversationId, {
    type: 'reaction',
    data: { conversationId, messageId, userId, emoji },
  });
  const reaction = await context.env.DB.prepare(
    `SELECT COALESCE(
       json_group_array(json_object('emoji', emoji, 'userId', user_id)),
       '[]'
     ) AS reactions
     FROM message_reactions WHERE message_id = ?`,
  )
    .bind(messageId)
    .first<{ reactions: string }>();
  if (!reaction) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les réactions.');
  let rawReactions: unknown;
  try {
    rawReactions = JSON.parse(reaction.reactions);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('D1 returned invalid message reaction JSON.');
    throw error;
  }
  const reactions = z.array(z.object({
    emoji: messageReactionSchema.shape.emoji,
    userId: z.string(),
  })).parse(rawReactions);
  return context.json({ data: { messageId, reactions } });
});

conversationRoutes.delete('/:conversationId/messages/:messageId', async (context) => {
  const conversationId = context.req.param('conversationId');
  const messageId = context.req.param('messageId');
  const userId = context.get('authUserId');
  const rawScope = context.req.query('scope') ?? 'all';
  const scope = z.enum(['me', 'all']).safeParse(rawScope);
  if (!scope.success) {
    throw new ApiError(400, 'INVALID_DELETE_SCOPE', 'La portée doit être « me » ou « all ».');
  }
  const result = await deleteMessages(
    context.env,
    context.executionCtx,
    userId,
    [messageId],
    scope.data,
    conversationId,
  );
  if (result.refused.length) {
    const refusal = result.refused[0];
    throw new ApiError(
      refusal.reason === 'MESSAGE_NOT_FOUND' ? 404 : 403,
      refusal.reason,
      refusal.reason === 'DELETE_WINDOW_EXPIRED'
        ? 'Le délai pour supprimer ce message pour tous est dépassé.'
        : 'Tu ne peux pas supprimer ce message avec cette portée.',
    );
  }
  return context.json({
    data: { messageId, messageIds: result.deleted, scope: result.scope, deleted: true, refused: [] },
  });
});

conversationRoutes.post('/socket-ticket', async (context) => {
  const input = await readJsonBody(
    context,
    socketTicketSchema,
    'Les informations de la connexion WebSocket sont invalides.',
  );
  const userId = context.get('authUserId');
  const conversationId = input.conversationId ?? null;
  if (conversationId) await requireParticipant(context.env, conversationId, userId);
  const ticket = await createWebSocketTicket(
    context.env,
    userId,
    context.get('authTokenVersion'),
    input.deviceId,
    conversationId,
  );
  return context.json({ data: { ...ticket, deviceId: input.deviceId } });
});

conversationRoutes.post('/direct', async (context) => {
  const input = await readJsonBody(
    context,
    directConversationSchema,
    'Saisis un numéro de téléphone international valide.',
  );
  const currentUserId = context.get('authUserId');
  const otherUser = 'userId' in input
    ? await context.env.DB.prepare(
        'SELECT id FROM users WHERE id = ? LIMIT 1',
      ).bind(input.userId).first<{ id: string }>()
    : await context.env.DB.prepare(
        'SELECT id FROM users WHERE phone_number = ? LIMIT 1',
      ).bind(input.phoneNumber).first<{ id: string }>();

  if (!otherUser) {
    throw new ApiError(404, 'USER_NOT_FOUND', 'Aucun compte ne correspond à cette personne.');
  }
  if (otherUser.id === currentUserId) {
    throw new ApiError(400, 'INVALID_RECIPIENT', 'Tu ne peux pas créer une discussion avec toi-même.');
  }
  if (await hasBlockRelation(context.env, currentUserId, otherUser.id)) {
    throw new ApiError(404, 'USER_NOT_FOUND', 'Cet utilisateur est introuvable.');
  }
  await consumeConversationStateRateLimit(context.env, currentUserId);
  const opened = await openDirectConversation(context.env, currentUserId, otherUser.id);

  const conversation = await context.env.DB.prepare(
    `${conversationSelect}
     WHERE c.id = ? AND mine.user_id = ?
     LIMIT 1`,
  )
    .bind(currentUserId, currentUserId, currentUserId, currentUserId, opened.conversationId, currentUserId)
    .first<ConversationRecord>();

  if (!conversation) {
    throw new ApiError(500, 'DATABASE_ERROR', 'La discussion créée est introuvable.');
  }
  return context.json(
    { data: { conversation: toConversation(conversation) } },
    opened.created ? 201 : 200,
  );
});

conversationRoutes.post('/groups', async (context) => {
  const input = await readJsonBody(
    context,
    createGroupSchema,
    'Vérifie le nom du groupe et ajoute au moins deux numéros valides.',
  );
  const normalizedPhoneNumbers = [...new Set(input.phoneNumbers)];
  if (normalizedPhoneNumbers.length !== input.phoneNumbers.length) {
    throw new ApiError(400, 'DUPLICATE_PHONE_NUMBER', 'Chaque personne ne peut être ajoutée qu’une fois.');
  }

  const creatorId = context.get('authUserId');
  const placeholders = normalizedPhoneNumbers.map(() => '?').join(', ');
  const result = await context.env.DB.prepare(
    `SELECT id, phone_number FROM users WHERE phone_number IN (${placeholders})`,
  )
    .bind(...normalizedPhoneNumbers)
    .all<{ id: string; phone_number: string }>();

  if (!result.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier les personnes à ajouter.');
  }
  if (result.results.length !== normalizedPhoneNumbers.length) {
    throw new ApiError(404, 'GROUP_MEMBER_NOT_FOUND', 'Un ou plusieurs numéros ne sont pas inscrits sur mboa.');
  }
  if (result.results.some((member) => member.id === creatorId)) {
    throw new ApiError(400, 'INVALID_RECIPIENT', 'Tu es déjà membre du groupe.');
  }

  const conversationId = crypto.randomUUID();
  const statements = [
    context.env.DB.prepare(
      "INSERT INTO conversations (id, type, title, created_by) VALUES (?, 'group', ?, ?)",
    ).bind(conversationId, input.title, creatorId),
    context.env.DB.prepare(
      "INSERT INTO participants (conversation_id, user_id, role) VALUES (?, ?, 'admin')",
    ).bind(conversationId, creatorId),
    ...result.results.map((member) =>
      context.env.DB.prepare(
        "INSERT INTO participants (conversation_id, user_id, role) VALUES (?, ?, 'member')",
      ).bind(conversationId, member.id),
    ),
  ];
  const batchResults = await context.env.DB.batch(statements);
  if (batchResults.some((batchResult) => !batchResult.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de créer le groupe.');
  }

  const conversation = await context.env.DB.prepare(
    `${conversationSelect}
     WHERE c.id = ? AND mine.user_id = ?
     LIMIT 1`,
  )
    .bind(creatorId, creatorId, creatorId, creatorId, conversationId, creatorId)
    .first<ConversationRecord>();
  if (!conversation) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Le groupe créé est introuvable.');
  }

  return context.json({ data: { conversation: toConversation(conversation) } }, 201);
});

conversationRoutes.get('/:conversationId/participants', async (context) => {
  const conversationId = context.req.param('conversationId');
  const userId = context.get('authUserId');
  await requireGroupParticipant(context.env, conversationId, userId);

  const result = await context.env.DB.prepare(
    `SELECT u.id AS user_id, u.display_name, u.is_verified, u.phone_number, p.role, p.joined_at
     FROM participants AS p
     JOIN users AS u ON u.id = p.user_id
     WHERE p.conversation_id = ?
       AND EXISTS (
         SELECT 1 FROM participants AS mine
         WHERE mine.conversation_id = p.conversation_id AND mine.user_id = ?
       )
     ORDER BY CASE p.role WHEN 'admin' THEN 0 ELSE 1 END, p.joined_at, u.display_name`,
  )
    .bind(conversationId, userId)
    .all<ParticipantRecord>();
  if (!result.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les membres du groupe.');
  }

  const currentParticipant = result.results.find((participant) => participant.user_id === userId);
  return context.json({
    data: {
      participants: result.results.map((participant) => ({
        id: participant.user_id,
        displayName: participant.display_name,
        isVerified: participant.is_verified === 1,
        phoneNumber: participant.phone_number?.startsWith('internal:') ? null : participant.phone_number,
        role: participant.role,
        joinedAt: participant.joined_at,
      })),
      isAdmin: currentParticipant?.role === 'admin',
    },
  });
});

conversationRoutes.post('/:conversationId/participants', async (context) => {
  const conversationId = context.req.param('conversationId');
  const currentUserId = context.get('authUserId');
  await requireGroupAdmin(context.env, conversationId, currentUserId);
  const input = await readJsonBody(
    context,
    addGroupParticipantSchema,
    'Choisis un utilisateur mboa à ajouter.',
  );

  const memberQuery = 'userId' in input
    ? context.env.DB.prepare('SELECT id, display_name, phone_number FROM users WHERE id = ? LIMIT 1')
      .bind(input.userId)
    : context.env.DB.prepare('SELECT id, display_name, phone_number FROM users WHERE phone_number = ? LIMIT 1')
      .bind(input.phoneNumber);
  const member = await memberQuery.first<{
    id: string;
    display_name: string;
    phone_number: string | null;
  }>();
  if (!member) {
    throw new ApiError(404, 'USER_NOT_FOUND', 'Aucun compte ne correspond à ce numéro.');
  }

  const existingParticipant = await context.env.DB.prepare(
    'SELECT 1 FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1',
  )
    .bind(conversationId, member.id)
    .first();
  if (existingParticipant) {
    throw new ApiError(409, 'ALREADY_A_PARTICIPANT', 'Cette personne fait déjà partie du groupe.');
  }

  const countResult = await context.env.DB.prepare(
    'SELECT COUNT(*) AS count FROM participants WHERE conversation_id = ?',
  )
    .bind(conversationId)
    .first<{ count: number }>();
  if (!countResult) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les membres du groupe.');
  }
  if (countResult.count >= MAX_GROUP_PARTICIPANTS) {
    throw new ApiError(409, 'GROUP_FULL', 'Ce groupe a atteint sa limite de 50 personnes.');
  }

  const batchResults = await context.env.DB.batch([
    context.env.DB.prepare(
      `INSERT INTO participants (conversation_id, user_id, role, cleared_before_seq)
       SELECT ?, ?, 'member',
         COALESCE((
           SELECT MAX(seq) FROM messages WHERE conversation_id = ?
         ), 0)
       WHERE EXISTS (
         SELECT 1 FROM conversations
         WHERE id = ? AND type = 'group'
       )
       AND EXISTS (
         SELECT 1 FROM participants
         WHERE conversation_id = ? AND user_id = ? AND role = 'admin'
       )
       AND (
         SELECT COUNT(*) FROM participants WHERE conversation_id = ?
       ) < ?
       ON CONFLICT(conversation_id, user_id) DO NOTHING`,
    ).bind(
      conversationId,
      member.id,
      conversationId,
      conversationId,
      conversationId,
      currentUserId,
      conversationId,
      MAX_GROUP_PARTICIPANTS,
    ),
    context.env.DB.prepare(
      `UPDATE conversations
       SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND type = 'group'`,
    ).bind(conversationId),
  ]);
  if (batchResults.some((batchResult) => !batchResult.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’ajouter cette personne au groupe.');
  }
  if (batchResults[0].meta.changes !== 1) {
    throw new ApiError(409, 'GROUP_FULL', 'Le groupe est complet ou cette personne vient d’être ajoutée.');
  }
  try {
    await invalidateConversationRecipientCache(context.env, conversationId);
  } catch (error) {
    console.error('A group member was added but the realtime recipient cache could not be invalidated.', error);
    throw new ApiError(
      500,
      'REALTIME_CACHE_INVALIDATION_FAILED',
      'La personne est ajoutée, mais la synchronisation du groupe est en attente.',
    );
  }

  return context.json({
    data: {
      participant: {
        id: member.id,
        displayName: member.display_name,
        phoneNumber: member.phone_number?.startsWith('internal:') ? null : member.phone_number,
        role: 'member',
      },
    },
  }, 201);
});

conversationRoutes.patch('/:conversationId/profile', async (context) => {
  const conversationId = context.req.param('conversationId');
  await getGroupAvatarContext(context.env, conversationId, context.get('authUserId'));
  const input = await readJsonBody(
    context,
    groupProfileSchema,
    'Le nom ou la description du groupe n’est pas valide.',
  );
  const result = await context.env.DB.prepare(
    `UPDATE conversations
     SET title = ?, description = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ? AND type = 'group'`,
  ).bind(input.title, input.description || null, conversationId).run();
  if (!result.success || result.meta.changes !== 1) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de modifier les informations du groupe.');
  }
  return context.json({ data: { title: input.title, description: input.description || null } });
});

conversationRoutes.get('/:conversationId/avatar-events', async (context) => {
  const conversationId = context.req.param('conversationId');
  await requireGroupParticipant(context.env, conversationId, context.get('authUserId'));
  const rawLimit = context.req.query('limit') ?? '50';
  const limit = Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ApiError(400, 'INVALID_LIMIT', 'La limite doit être comprise entre 1 et 100.');
  }
  const rawBeforeVersion = context.req.query('beforeVersion');
  const beforeVersion = rawBeforeVersion === undefined ? null : Number(rawBeforeVersion);
  if (beforeVersion !== null && (!Number.isSafeInteger(beforeVersion) || beforeVersion < 1)) {
    throw new ApiError(400, 'INVALID_CURSOR', 'La version de l’icône est invalide.');
  }
  const events = await context.env.DB.prepare(
    `SELECT event.avatar_version, event.action, event.created_at, event.actor_name AS display_name
     FROM group_avatar_events AS event
     WHERE event.conversation_id = ?
       AND (? IS NULL OR event.avatar_version < ?)
     ORDER BY event.avatar_version DESC
     LIMIT ?`,
  ).bind(conversationId, beforeVersion, beforeVersion, limit).all<{
    avatar_version: number;
    action: 'changed' | 'removed';
    created_at: string;
    display_name: string;
  }>();
  if (!events.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger l’historique de l’icône.');
  const messages = events.results.reverse().map((event) => ({
    avatarVersion: event.avatar_version,
    action: event.action,
    createdAt: event.created_at,
    actorName: event.display_name,
    systemMessage: event.action === 'changed'
      ? `${event.display_name} a changé l’icône du groupe`
      : `${event.display_name} a supprimé l’icône du groupe`,
  }));
  return context.json({
    data: {
      events: messages,
      nextBeforeVersion: events.results.length === limit
        ? messages[0]?.avatarVersion ?? null
        : null,
    },
  });
});

conversationRoutes.post('/:conversationId/avatar-upload', async (context) => {
  const conversationId = context.req.param('conversationId');
  const userId = context.get('authUserId');
  await getGroupAvatarContext(context.env, conversationId, userId);
  const input = await readJsonBody(
    context,
    groupAvatarUploadSchema,
    'Choisis une image JPEG, PNG ou WebP.',
  );

  const token = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const tokenHash = await hashGroupAvatarToken(token);
  const avatarKey = crypto.randomUUID();
  const expiresAt = Date.now() + 5 * 60 * 1000;
  const inserted = await context.env.DB.prepare(
    `INSERT INTO group_avatar_uploads (
       token_hash, conversation_id, user_id, avatar_key, content_type, expires_at
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(tokenHash, conversationId, userId, avatarKey, input.contentType, expiresAt).run();
  if (!inserted.success || inserted.meta.changes !== 1) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de préparer l’envoi de la photo.');
  }

  const uploadUrl = new URL(
    `/api/conversations/${encodeURIComponent(conversationId)}/avatar-upload/${token}`,
    context.req.url,
  ).toString();
  return context.json({
    data: {
      avatarKey,
      uploadUrl,
      method: 'PUT',
      contentType: input.contentType,
      maxBytes: 5 * 1024 * 1024,
      expiresAt: new Date(expiresAt).toISOString(),
    },
  }, 201);
});

conversationRoutes.put('/:conversationId/avatar-upload/:token', async (context) => {
  const conversationId = context.req.param('conversationId');
  const token = context.req.param('token');
  if (!/^[0-9a-f-]{72}$/i.test(token)) {
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien d’envoi est invalide ou expiré.');
  }
  const tokenHash = await hashGroupAvatarToken(token);
  const upload = await context.env.DB.prepare(
    `SELECT user_id, avatar_key, content_type, expires_at
     FROM group_avatar_uploads
     WHERE token_hash = ? AND conversation_id = ? AND uploaded_at IS NULL
     LIMIT 1`,
  ).bind(tokenHash, conversationId).first<{
    user_id: string;
    avatar_key: string;
    content_type: string;
    expires_at: number;
  }>();
  if (!upload || upload.expires_at <= Date.now()) {
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien d’envoi est invalide ou expiré.');
  }
  const contentLength = Number(context.req.header('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > 5 * 1024 * 1024) {
    throw new ApiError(413, 'AVATAR_TOO_LARGE', 'La photo doit peser 5 Mo ou moins.');
  }
  if (context.req.header('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== upload.content_type) {
    throw new ApiError(415, 'INVALID_AVATAR_TYPE', 'Le type de la photo ne correspond pas au lien signé.');
  }
  const body = await readGroupAvatarBody(context.req.raw);
  const claimed = await context.env.DB.prepare(
    `UPDATE group_avatar_uploads SET uploaded_at = 0
     WHERE token_hash = ? AND expires_at > ? AND uploaded_at IS NULL`,
  ).bind(tokenHash, Date.now()).run();
  if (!claimed.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de confirmer le lien d’envoi.');
  if (claimed.meta.changes !== 1) {
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien d’envoi a déjà été utilisé.');
  }

  try {
    await context.env.STATUS_MEDIA.put(`group-avatars/${upload.avatar_key}`, body, {
      httpMetadata: {
        contentType: upload.content_type,
        cacheControl: 'public, max-age=31536000, immutable',
      },
    });
    const markedUploaded = await context.env.DB.prepare(
      `UPDATE group_avatar_uploads SET uploaded_at = ?
       WHERE token_hash = ? AND uploaded_at = 0`,
    ).bind(Date.now(), tokenHash).run();
    if (!markedUploaded.success || markedUploaded.meta.changes !== 1) {
      throw new Error('D1 could not mark the group avatar as uploaded.');
    }
  } catch (error) {
    try {
      await context.env.STATUS_MEDIA.delete(`group-avatars/${upload.avatar_key}`);
      await context.env.DB.prepare(
        'DELETE FROM group_avatar_uploads WHERE token_hash = ?',
      ).bind(tokenHash).run();
    } catch (cleanupError) {
      console.error('Could not clean up an incomplete group avatar upload.', cleanupError);
    }
    throw error;
  }
  return context.body(null, 204);
});

conversationRoutes.patch('/:conversationId', async (context) => {
  const conversationId = context.req.param('conversationId');
  const userId = context.get('authUserId');
  const group = await getGroupAvatarContext(context.env, conversationId, userId);
  const input = await readJsonBody(
    context,
    groupAvatarUpdateSchema,
    'La nouvelle photo du groupe est invalide.',
  );
  if (input.avatarKey === group.avatarKey) {
    const avatarUrl = group.avatarKey
      ? `${new URL(context.req.url).origin}/api/group-avatars/${group.avatarKey}?v=${group.avatarVersion}`
      : null;
    return context.json({
      data: { avatarKey: group.avatarKey, avatarUrl, avatarVersion: group.avatarVersion },
    });
  }

  let uploadTokenHash: string | null = null;
  if (input.avatarKey) {
    const upload = await context.env.DB.prepare(
      `SELECT token_hash FROM group_avatar_uploads
       WHERE conversation_id = ? AND user_id = ? AND avatar_key = ?
         AND uploaded_at > 0 AND expires_at > ?
       LIMIT 1`,
    ).bind(conversationId, userId, input.avatarKey, Date.now()).first<{ token_hash: string }>();
    if (!upload) {
      throw new ApiError(400, 'AVATAR_NOT_UPLOADED', 'La photo doit être envoyée avant de la confirmer.');
    }
    uploadTokenHash = upload.token_hash;
  }

  if (!input.avatarKey && !group.avatarKey) {
    return context.json({
      data: {
        avatarKey: null,
        avatarUrl: null,
        avatarVersion: group.avatarVersion,
        groupInfoPermission: group.permission,
      },
    });
  }
  await consumeGroupAvatarRateLimit(context.env, conversationId, userId);
  const actor = await context.env.DB.prepare(
    'SELECT display_name FROM users WHERE id = ? LIMIT 1',
  ).bind(userId).first<{ display_name: string }>();
  if (!actor) throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');

  const avatarUrl = input.avatarKey
    ? `${new URL(context.req.url).origin}/api/group-avatars/${input.avatarKey}?v=${group.avatarVersion + 1}`
    : null;
  const action = input.avatarKey ? 'changed' : 'removed';
  const now = new Date().toISOString();
  const statements = [
    context.env.DB.prepare(
      `UPDATE conversations
       SET avatar_key = ?, avatar_url = ?, avatar_version = avatar_version + 1,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND type = 'group' AND avatar_version = ?
         AND (? IS NULL OR EXISTS (
           SELECT 1 FROM group_avatar_uploads
           WHERE token_hash = ? AND conversation_id = ? AND user_id = ?
             AND uploaded_at > 0 AND expires_at > ?
         ))`,
    ).bind(
      input.avatarKey,
      avatarUrl,
      conversationId,
      group.avatarVersion,
      uploadTokenHash,
      uploadTokenHash,
      conversationId,
      userId,
      Date.now(),
    ),
  ];
  if (uploadTokenHash) {
    statements.push(
      context.env.DB.prepare('DELETE FROM group_avatar_uploads WHERE token_hash = ?')
        .bind(uploadTokenHash),
    );
  }
  statements.push(
    context.env.DB.prepare(
      `INSERT INTO group_avatar_events (
         conversation_id, actor_id, actor_name, avatar_version, action, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(conversationId, userId, actor.display_name, group.avatarVersion + 1, action, now),
  );
  const updates = await context.env.DB.batch(statements);
  if (updates.some((result) => !result.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer la photo du groupe.');
  }
  if (updates[0].meta.changes !== 1) {
    throw new ApiError(409, 'AVATAR_CHANGED', 'La photo du groupe vient d’être modifiée. Actualise puis réessaie.');
  }

  if (group.avatarKey) {
    context.executionCtx.waitUntil(
      context.env.STATUS_MEDIA.delete(`group-avatars/${group.avatarKey}`).catch((error: unknown) => {
        console.error('Could not delete the previous group avatar.', error);
      }),
    );
  }

  const systemMessage = input.avatarKey
    ? `${actor.display_name} a changé l’icône du groupe`
    : `${actor.display_name} a supprimé l’icône du groupe`;
  const event = {
    type: 'group_updated' as const,
    data: {
      conversationId,
      avatarKey: input.avatarKey,
      avatarUrl,
      avatarVersion: group.avatarVersion + 1,
      actorId: userId,
      actorName: actor.display_name,
      action,
      systemMessage,
      createdAt: now,
    },
  };
  let onlineUserIds: string[] = [];
  try {
    const id = context.env.CONVERSATIONS.idFromName(conversationId);
    const response = await context.env.CONVERSATIONS.get(id).fetch(
      new Request('https://conversation-hub/api/conversations/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
      }),
    );
    if (!response.ok) throw new Error(`Conversation hub rejected event (${response.status}).`);
    const result = await response.json() as { onlineUserIds?: unknown };
    if (Array.isArray(result.onlineUserIds)) {
      onlineUserIds = result.onlineUserIds.filter((id): id is string => typeof id === 'string');
    }
  } catch (error) {
    console.error('A group avatar update could not be broadcast.', error);
  }
  context.executionCtx.waitUntil(
    sendGroupAvatarPushNotifications(context.env, {
      conversationId,
      actorId: userId,
      actorName: actor.display_name,
      action,
      avatarVersion: group.avatarVersion + 1,
      onlineUserIds,
    }).catch((error: unknown) => {
      console.error('Group avatar update notifications could not be delivered.', error);
    }),
  );
  return context.json({
    data: {
      avatarKey: input.avatarKey,
      avatarUrl,
      avatarVersion: group.avatarVersion + 1,
      groupInfoPermission: group.permission,
      systemMessage,
    },
  });
});

conversationRoutes.post('/:conversationId/avatar', async (context) => {
  const conversationId = context.req.param('conversationId');
  const userId = context.get('authUserId');
  const group = await getGroupAvatarContext(context.env, conversationId, userId);
  const contentLength = Number(context.req.header('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > 5 * 1024 * 1024 + 64 * 1024) {
    throw new ApiError(413, 'AVATAR_TOO_LARGE', 'La photo doit peser 5 Mo ou moins.');
  }
  const contentTypeHeader = context.req.header('Content-Type') ?? '';
  let contentType = contentTypeHeader.split(';', 1)[0].trim().toLowerCase();
  let image: Uint8Array;
  if (contentType === 'multipart/form-data') {
    const formData = await context.req.formData();
    const file = formData.get('file');
    if (!(file instanceof File)) {
      throw new ApiError(400, 'INVALID_UPLOAD', 'Sélectionne une photo pour le groupe.');
    }
    contentType = file.type.toLowerCase();
    image = new Uint8Array(await file.arrayBuffer());
  } else {
    image = new Uint8Array(await context.req.arrayBuffer());
  }
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
    throw new ApiError(400, 'INVALID_IMAGE_TYPE', 'Utilise une image JPG, PNG ou WebP.');
  }
  if (!image.byteLength || image.byteLength > 5 * 1024 * 1024) {
    throw new ApiError(413, 'AVATAR_TOO_LARGE', 'La photo doit peser 5 Mo ou moins.');
  }
  await consumeGroupAvatarRateLimit(context.env, conversationId, userId);

  const avatarKey = crypto.randomUUID();
  const avatarVersion = group.avatarVersion + 1;
  const avatarUrl = `${new URL(context.req.url).origin}/api/group-avatars/${avatarKey}?v=${avatarVersion}`;
  await context.env.STATUS_MEDIA.put(`group-avatars/${avatarKey}`, image, {
    httpMetadata: {
      contentType,
      cacheControl: 'public, max-age=31536000, immutable',
    },
  });
  const updated = await context.env.DB.prepare(
    `UPDATE conversations
     SET avatar_key = ?, avatar_url = ?, avatar_version = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ? AND type = 'group' AND avatar_version = ?`,
  ).bind(avatarKey, avatarUrl, avatarVersion, conversationId, group.avatarVersion).run();
  if (!updated.success || updated.meta.changes !== 1) {
    await context.env.STATUS_MEDIA.delete(`group-avatars/${avatarKey}`);
    throw new ApiError(409, 'AVATAR_CHANGED', 'La photo du groupe vient d’être modifiée. Réessaie.');
  }
  if (group.avatarKey) {
    context.executionCtx.waitUntil(
      context.env.STATUS_MEDIA.delete(`group-avatars/${group.avatarKey}`).catch((error: unknown) => {
        console.error('Could not delete the previous group avatar.', error);
      }),
    );
  }
  const actor = await context.env.DB.prepare(
    'SELECT display_name FROM users WHERE id = ? LIMIT 1',
  ).bind(userId).first<{ display_name: string }>();
  if (!actor) throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');
  const createdAt = new Date().toISOString();
  const eventRecord = await context.env.DB.prepare(
    `INSERT INTO group_avatar_events (
       conversation_id, actor_id, actor_name, avatar_version, action, created_at
     ) VALUES (?, ?, ?, ?, 'changed', ?)`,
  ).bind(conversationId, userId, actor.display_name, avatarVersion, createdAt).run();
  if (!eventRecord.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer l’événement de mise à jour.');
  }
  const systemMessage = `${actor.display_name} a changé l’icône du groupe`;
  let onlineUserIds: string[] = [];
  try {
    const id = context.env.CONVERSATIONS.idFromName(conversationId);
    const response = await context.env.CONVERSATIONS.get(id).fetch(new Request(
      'https://conversation-hub/api/conversations/events',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'group_updated',
          data: {
            conversationId,
            avatarKey,
            avatarUrl,
            avatarVersion,
            actorId: userId,
            actorName: actor.display_name,
            action: 'changed',
            systemMessage,
            createdAt,
          },
        }),
      },
    ));
    if (!response.ok) throw new Error(`Conversation hub rejected event (${response.status}).`);
    const result = await response.json() as { onlineUserIds?: unknown };
    if (Array.isArray(result.onlineUserIds)) {
      onlineUserIds = result.onlineUserIds.filter((id): id is string => typeof id === 'string');
    }
  } catch (error) {
    console.error('A group avatar update could not be broadcast.', error);
  }
  context.executionCtx.waitUntil(
    sendGroupAvatarPushNotifications(context.env, {
      conversationId,
      actorId: userId,
      actorName: actor.display_name,
      action: 'changed',
      avatarVersion,
      onlineUserIds,
    }).catch((error: unknown) => {
      console.error('Group avatar update notifications could not be delivered.', error);
    }),
  );
  return context.json({ data: { avatarUrl, avatarVersion } });
});

conversationRoutes.patch('/:conversationId/participants/:participantId/role', async (context) => {
  const conversationId = context.req.param('conversationId');
  const participantId = context.req.param('participantId');
  await requireGroupAdmin(context.env, conversationId, context.get('authUserId'));
  const input = await readJsonBody(
    context,
    participantRoleSchema,
    'Le rôle doit être administrateur ou membre.',
  );

  const result = await context.env.DB.batch([
    context.env.DB.prepare(
      `UPDATE participants
       SET role = ?
       WHERE conversation_id = ? AND user_id = ?
         AND EXISTS (
           SELECT 1 FROM conversations
           WHERE id = ? AND type = 'group'
         )
         AND EXISTS (
           SELECT 1 FROM participants AS actor
           WHERE actor.conversation_id = ? AND actor.user_id = ? AND actor.role = 'admin'
         )
         AND (
           role != 'admin'
           OR ? = 'admin'
           OR (SELECT COUNT(*) FROM participants
               WHERE conversation_id = ? AND role = 'admin') > 1
         )`,
    ).bind(
      input.role,
      conversationId,
      participantId,
      conversationId,
      conversationId,
      context.get('authUserId'),
      input.role,
      conversationId,
    ),
    context.env.DB.prepare(
      `UPDATE conversations
       SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND type = 'group'`,
    ).bind(conversationId),
  ]);
  if (result.some((batchResult) => !batchResult.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de modifier le rôle.');
  }
  if (result[0].meta.changes !== 1) {
    const participant = await context.env.DB.prepare(
      'SELECT role FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1',
    )
      .bind(conversationId, participantId)
      .first<{ role: 'member' | 'admin' }>();
    if (!participant) {
      throw new ApiError(404, 'PARTICIPANT_NOT_FOUND', 'Cette personne ne fait pas partie du groupe.');
    }
    if (participant.role === input.role) {
      return context.json({ data: { participantId, role: participant.role } });
    }
    throw new ApiError(409, 'LAST_ADMIN_REQUIRED', 'Le groupe doit conserver au moins un administrateur.');
  }

  return context.json({ data: { participantId, role: input.role } });
});

conversationRoutes.delete('/:conversationId/participants/:participantId', async (context) => {
  const conversationId = context.req.param('conversationId');
  const participantId = context.req.param('participantId');
  const currentUserId = context.get('authUserId');
  await requireGroupParticipant(context.env, conversationId, currentUserId);

  const isLeaving = participantId === currentUserId;
  if (!isLeaving) await requireGroupAdmin(context.env, conversationId, currentUserId);

  const target = await context.env.DB.prepare(
    'SELECT role FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1',
  )
    .bind(conversationId, participantId)
    .first<{ role: 'member' | 'admin' }>();
  if (!target) {
    throw new ApiError(404, 'PARTICIPANT_NOT_FOUND', 'Cette personne ne fait pas partie du groupe.');
  }

  const results = await context.env.DB.batch([
    context.env.DB.prepare(
      `DELETE FROM participants
       WHERE conversation_id = ? AND user_id = ?
         AND EXISTS (
           SELECT 1 FROM conversations
           WHERE id = ? AND type = 'group'
         )
         AND (
           ? = ?
           OR EXISTS (
             SELECT 1 FROM participants AS actor
             WHERE actor.conversation_id = ? AND actor.user_id = ? AND actor.role = 'admin'
           )
         )
         AND (role != 'admin' OR (
           SELECT COUNT(*) FROM participants
           WHERE conversation_id = ? AND role = 'admin'
         ) > 1)`,
    ).bind(
      conversationId,
      participantId,
      conversationId,
      currentUserId,
      participantId,
      conversationId,
      currentUserId,
      conversationId,
    ),
    context.env.DB.prepare(
      `UPDATE conversations
       SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND type = 'group'`,
    ).bind(conversationId),
  ]);
  if (results.some((batchResult) => !batchResult.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de retirer cette personne du groupe.');
  }
  if (results[0].meta.changes !== 1) {
    throw new ApiError(
      409,
      'LAST_ADMIN_REQUIRED',
      'Transfère le rôle administrateur avant de quitter ou de retirer le dernier administrateur.',
    );
  }

  try {
    await invalidateConversationRecipientCache(context.env, conversationId);
  } catch (error) {
    console.error('A group member was removed but the realtime recipient cache could not be invalidated.', error);
    throw new ApiError(
      500,
      'REALTIME_CACHE_INVALIDATION_FAILED',
      'La personne est retirée, mais la synchronisation du groupe est en attente.',
    );
  }

  context.executionCtx.waitUntil(
    revokeConversationSockets(context.env.CONVERSATIONS, conversationId, participantId),
  );
  return context.json({ data: { participantId, removed: true } });
});

conversationRoutes.get('/:conversationId/messages', async (context) => {
  const conversationId = context.req.param('conversationId');
  const userId = context.get('authUserId');
  await requireParticipant(context.env, conversationId, userId);

  const rawLimit = context.req.query('limit');
  const limit = rawLimit === undefined ? 50 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ApiError(400, 'INVALID_LIMIT', 'La limite doit être comprise entre 1 et 100.');
  }
  const before = context.req.query('before');
  if (before) {
    const cursor = await context.env.DB.prepare(
      `SELECT messages.created_at
       FROM messages
       JOIN participants AS mine
         ON mine.conversation_id = messages.conversation_id AND mine.user_id = ?
       WHERE messages.id = ? AND messages.conversation_id = ?
         AND messages.seq > mine.cleared_before_seq
       LIMIT 1`,
    )
      .bind(userId, before, conversationId)
      .first<{ created_at: string }>();
    if (!cursor) {
      throw new ApiError(400, 'INVALID_CURSOR', 'Le curseur de pagination est invalide.');
    }
  }

  const query = before
    ? context.env.DB.prepare(
        `SELECT m.id, m.conversation_id, m.seq, m.sender_id, m.body, m.created_at,
                m.deleted_for_all, m.deleted_by,
                m.message_type, ${messageMediaJsonSql},
                story.id AS story_id, m.shared_post_id, story.type AS story_type, story.body AS story_body,
                story.caption AS story_caption, story.background_color AS story_background_color,
                m.reply_to_id, reply.body AS reply_body, reply.sender_id AS reply_sender_id,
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
                (SELECT COALESCE(
                   json_group_array(json_object('emoji', r.emoji, 'userId', r.user_id)),
                   '[]'
                 )
                 FROM message_reactions AS r WHERE r.message_id = m.id) AS reactions,
                EXISTS (
                  SELECT 1 FROM message_listens AS listens
                  WHERE listens.message_id = m.id AND listens.user_id != m.sender_id
                ) AS listened
         FROM messages AS m
         LEFT JOIN messages AS reply
           ON reply.id = m.reply_to_id AND reply.conversation_id = m.conversation_id
         LEFT JOIN stories AS story ON story.id = m.story_id
         JOIN messages AS cursor
           ON cursor.id = ? AND cursor.conversation_id = m.conversation_id
         WHERE m.conversation_id = ?
           AND m.seq > (
             SELECT mine.cleared_before_seq
             FROM participants AS mine
             WHERE mine.conversation_id = m.conversation_id AND mine.user_id = ?
           )
           AND NOT EXISTS (
             SELECT 1 FROM message_suppressions AS suppression
             WHERE suppression.message_id = m.id AND suppression.user_id = ?
           )
           AND (m.created_at, m.id) < (cursor.created_at, cursor.id)
           AND EXISTS (
             SELECT 1 FROM participants AS mine
             WHERE mine.conversation_id = m.conversation_id AND mine.user_id = ?
           )
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT ?`,
      ).bind(before, conversationId, userId, userId, userId, limit)
    : context.env.DB.prepare(
        `SELECT m.id, m.conversation_id, m.seq, m.sender_id, m.body, m.created_at,
                m.deleted_for_all, m.deleted_by,
                m.message_type, ${messageMediaJsonSql},
                story.id AS story_id, m.shared_post_id, story.type AS story_type, story.body AS story_body,
                story.caption AS story_caption, story.background_color AS story_background_color,
                m.reply_to_id, reply.body AS reply_body, reply.sender_id AS reply_sender_id,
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
                    WHERE peer.conversation_id = m.conversation_id AND peer.user_id != m.sender_id
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM participants AS reader
                    WHERE reader.conversation_id = m.conversation_id
                      AND reader.user_id != m.sender_id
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
                (SELECT COALESCE(
                   json_group_array(json_object('emoji', r.emoji, 'userId', r.user_id)),
                   '[]'
                 )
                 FROM message_reactions AS r WHERE r.message_id = m.id) AS reactions,
                EXISTS (
                  SELECT 1 FROM message_listens AS listens
                  WHERE listens.message_id = m.id AND listens.user_id != m.sender_id
                ) AS listened
         FROM messages AS m
         LEFT JOIN messages AS reply
           ON reply.id = m.reply_to_id AND reply.conversation_id = m.conversation_id
         LEFT JOIN stories AS story ON story.id = m.story_id
         WHERE m.conversation_id = ?
           AND m.seq > (
             SELECT mine.cleared_before_seq
             FROM participants AS mine
             WHERE mine.conversation_id = m.conversation_id AND mine.user_id = ?
           )
           AND NOT EXISTS (
             SELECT 1 FROM message_suppressions AS suppression
             WHERE suppression.message_id = m.id AND suppression.user_id = ?
           )
           AND EXISTS (
             SELECT 1 FROM participants AS mine
             WHERE mine.conversation_id = m.conversation_id AND mine.user_id = ?
           )
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT ?`,
      ).bind(conversationId, userId, userId, userId, limit);
  const result = await query.all<MessageRecord>();

  if (!result.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les messages.');
  }

  const receiptMessages = result.results.map((message) => ({
    id: message.id,
    seq: message.seq,
    senderId: message.sender_id,
    createdAt: message.created_at,
  }));
  if (!before) {
    await warmConversationMessageSequence(context.env, conversationId, userId, receiptMessages);
  } else {
    await cacheConversationReceiptMessages(context.env, conversationId, receiptMessages);
  }

  const orderedMessages = result.results.map(toMessage).reverse();
  return context.json({
    data: {
      messages: orderedMessages,
      nextBefore: result.results.length === limit ? result.results[result.results.length - 1].id : null,
    },
  });
});

conversationRoutes.get('/:conversationId/socket', async (context) => {
  const conversationId = context.req.param('conversationId');
  const identity = await authenticateWebSocket(context.req.raw, context.env, conversationId);
  await requireParticipant(context.env, conversationId, identity.userId);
  const id = context.env.CONVERSATIONS.idFromName(conversationId);
  const objectUrl = new URL(context.req.url);
  objectUrl.pathname = `/api/conversations/${encodeURIComponent(conversationId)}/socket`;
  return context.env.CONVERSATIONS.get(id).fetch(
    forwardWebSocketRequest(context.req.raw, objectUrl, identity),
  );
});

export default conversationRoutes;
