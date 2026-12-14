import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AuthVariables, WorkerBindings } from '../env';
import { ApiError } from '../errors';
import {
  invalidateUserContactCache,
  reserveConversationMessageSequence,
  scheduleMessageDeliveryPush,
} from '../lib/realtime-cache';
import { signStatusMedia } from '../lib/status-signature';
import { signMediaUrl } from '../lib/media-signature';
import { requireAuthentication } from './auth';
import { revokeUserWebSockets } from '../lib/session';

const adminRoutes = new Hono<{ Bindings: WorkerBindings; Variables: AuthVariables }>();
type AdminContext = Context<{ Bindings: WorkerBindings; Variables: AuthVariables }>;
const userDeleteSchema = z.object({
  username: z.string().trim().min(3).max(60),
  reason: z.string().trim().min(5).max(500),
}).strict();
const groupDeleteSchema = z.object({
  title: z.string().trim().min(1).max(100),
  reason: z.string().trim().min(5).max(500),
}).strict();
const messageSchema = z.object({ text: z.string().trim().min(1).max(4000) }).strict();
const announcementSchema = z.object({
  text: z.string().trim().min(1).max(1000),
  confirmation: z.literal('ENVOYER À TOUS'),
}).strict();
const reportStatusSchema = z.object({
  status: z.enum(['new', 'in_progress', 'treated']),
}).strict();

adminRoutes.use('*', requireAuthentication, async (context, next) => {
  const user = await context.env.DB.prepare(
    'SELECT role, deleted_at FROM users WHERE id = ? LIMIT 1',
  ).bind(context.get('authUserId')).first<{ role: 'user' | 'admin'; deleted_at: string | null }>();
  if (!user || user.deleted_at !== null || context.get('authRole') !== 'admin' || user.role !== 'admin') {
    throw new ApiError(403, 'ADMIN_REQUIRED', 'Cette action est réservée à l’administration.');
  }
  const now = Date.now();
  const limit = await context.env.DB.prepare(
    `INSERT INTO admin_rate_limits (admin_id, window_started_at, request_count)
     VALUES (?, ?, 1)
     ON CONFLICT(admin_id) DO UPDATE SET
       window_started_at = CASE
         WHEN admin_rate_limits.window_started_at <= ? THEN excluded.window_started_at
         ELSE admin_rate_limits.window_started_at
       END,
       request_count = CASE
         WHEN admin_rate_limits.window_started_at <= ? THEN 1
         ELSE admin_rate_limits.request_count + 1
       END
     WHERE admin_rate_limits.window_started_at <= ? OR admin_rate_limits.request_count < 60`,
  ).bind(context.get('authUserId'), now, now - 60_000, now - 60_000, now - 60_000).run();
  if (!limit.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier la limite d’administration.');
  if (limit.meta.changes !== 1) throw new ApiError(429, 'ADMIN_RATE_LIMITED', 'Trop d’actions administratives. Réessaie dans une minute.');
  await next();
});

async function readJson<Schema extends z.ZodType>(
  context: { req: { json: () => Promise<unknown> } },
  schema: Schema,
): Promise<z.output<Schema>> {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, 'INVALID_JSON', 'Le JSON envoyé est invalide.');
    throw error;
  }
  const result = schema.safeParse(body);
  if (!result.success) throw new ApiError(400, 'INVALID_REQUEST', 'Vérifie les informations saisies.');
  return result.data;
}

async function audit(
  env: WorkerBindings,
  adminId: string,
  action: string,
  targetType: string,
  targetId: string | null,
  reason: string | null = null,
): Promise<void> {
  const result = await env.DB.prepare(
    `INSERT INTO admin_audit_log (id, admin_id, action, target_type, target_id, motif)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(crypto.randomUUID(), adminId, action, targetType, targetId, reason).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer le journal d’administration.');
}

async function createDirectTextMessage(
  env: WorkerBindings,
  senderId: string,
  recipientId: string,
  text: string,
): Promise<{ conversationId: string; messageId: string; seq: number; createdAt: string }> {
  const [first, second] = [senderId, recipientId].sort();
  const pairKey = `direct:${Array.from(first).length}:${first}:${Array.from(second).length}:${second}`;
  let conversation = await env.DB.prepare(
    `SELECT id FROM conversations WHERE type = 'direct' AND pair_key = ? LIMIT 1`,
  ).bind(pairKey).first<{ id: string }>();
  if (!conversation) {
    const candidateId = `direct_${first}_${second}`;
    const inserted = await env.DB.prepare(
      `INSERT INTO conversations (id, type, created_by, pair_key)
       VALUES (?, 'direct', ?, ?) ON CONFLICT DO NOTHING`,
    ).bind(candidateId, senderId, pairKey).run();
    if (!inserted.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de créer la discussion officielle.');
    conversation = await env.DB.prepare(
      `SELECT id FROM conversations WHERE type = 'direct' AND pair_key = ? LIMIT 1`,
    ).bind(pairKey).first<{ id: string }>();
  }
  if (!conversation) throw new ApiError(500, 'DATABASE_ERROR', 'La discussion officielle est introuvable.');
  const participants = await env.DB.batch([
    env.DB.prepare('INSERT INTO participants (conversation_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING')
      .bind(conversation.id, senderId),
    env.DB.prepare('INSERT INTO participants (conversation_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING')
      .bind(conversation.id, recipientId),
    env.DB.prepare(
      `UPDATE participants SET deleted_at = NULL, hidden_at = NULL, archived = 0, archived_at = NULL
       WHERE conversation_id = ? AND user_id IN (?, ?)`,
    ).bind(conversation.id, senderId, recipientId),
  ]);
  if (participants.some((result) => !result.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’ouvrir la discussion officielle.');
  }
  if (participants[0].meta.changes > 0 || participants[1].meta.changes > 0) {
    try {
      await Promise.all([
        invalidateUserContactCache(env, senderId),
        invalidateUserContactCache(env, recipientId),
      ]);
    } catch (error) {
      console.error('The official direct conversation was saved but contact caches could not be invalidated.', error);
      throw new ApiError(
        500,
        'REALTIME_CACHE_INVALIDATION_FAILED',
        'La discussion officielle est créée, mais la présence des contacts n’a pas pu être actualisée.',
      );
    }
  }
  const sequence = await reserveConversationMessageSequence(env, conversation.id);
  const messageId = crypto.randomUUID();
  const clientMessageId = crypto.randomUUID();
  const message = await env.DB.prepare(
    `INSERT INTO messages (id, conversation_id, sender_id, body, message_type, client_message_id, seq)
     VALUES (?, ?, ?, ?, 'text', ?, ?)`,
  ).bind(messageId, conversation.id, senderId, text, clientMessageId, sequence).run();
  if (!message.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer le message officiel.');
  const conversationUpdate = await env.DB.prepare(
    `UPDATE conversations
     SET last_message_seq = MAX(last_message_seq, ?),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ?`,
  ).bind(sequence, conversation.id).run();
  if (!conversationUpdate.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de mettre à jour la discussion officielle.');
  }
  const record = await env.DB.prepare(
    'SELECT created_at FROM messages WHERE id = ? LIMIT 1',
  ).bind(messageId).first<{ created_at: string }>();
  if (!record) throw new ApiError(500, 'DATABASE_ERROR', 'Le message officiel enregistré est introuvable.');
  return {
    conversationId: conversation.id,
    messageId,
    seq: sequence,
    createdAt: record.created_at,
  };
}

async function broadcastMessage(
  context: AdminContext,
  recipientId: string,
  text: string,
  senderId = context.get('authUserId'),
): Promise<void> {
  const message = await createDirectTextMessage(context.env, senderId, recipientId, text);
  const eventResponse = await context.env.CONVERSATIONS.get(
    context.env.CONVERSATIONS.idFromName(message.conversationId),
  ).fetch(new Request('https://conversation-hub/api/conversations/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'message',
      eventId: `message:${message.messageId}`,
      data: {
        id: message.messageId,
        conversationId: message.conversationId,
        seq: message.seq,
        senderId,
        text,
        type: 'text',
        media: [],
        createdAt: message.createdAt,
        status: 'sent',
      },
    }),
  }));
  if (!eventResponse.ok) throw new ApiError(500, 'MESSAGE_DELIVERY_FAILED', 'La discussion a été créée, mais le message n’a pas pu être distribué en direct.');
  context.executionCtx.waitUntil(scheduleMessageDeliveryPush(context.env, {
    conversationId: message.conversationId,
    messageId: message.messageId,
    senderId,
    sequence: message.seq,
    type: 'text',
    text,
  }).catch((error: unknown) => {
    console.error('Official/admin message push could not be delivered.', { recipientId, error });
  }));
}

adminRoutes.get('/users', async (context) => {
  const query = context.req.query('q')?.trim() ?? '';
  if (query.length < 2 || query.length > 60) throw new ApiError(400, 'INVALID_QUERY', 'Saisis entre 2 et 60 caractères.');
  const users = await context.env.DB.prepare(
    `SELECT id, username, display_name, avatar_url, is_verified, role
     FROM users WHERE deleted_at IS NULL
       AND (username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')
     ORDER BY display_name COLLATE NOCASE LIMIT 30`,
  ).bind(`%${query.replace(/[\\%_]/g, '\\$&')}%`, `%${query.replace(/[\\%_]/g, '\\$&')}%`)
    .all<{ id: string; username: string; display_name: string; avatar_url: string | null; is_verified: number; role: 'user' | 'admin' }>();
  if (!users.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de rechercher les utilisateurs.');
  return context.json({ data: { users: users.results.map((user) => ({
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    avatarUrl: user.avatar_url,
    isVerified: user.is_verified === 1,
    role: user.role,
  })) } });
});

adminRoutes.get('/reports', async (context) => {
  const status = context.req.query('status');
  if (status && !['new', 'in_progress', 'treated'].includes(status)) {
    throw new ApiError(400, 'INVALID_REPORT_STATUS', 'Le statut du signalement est invalide.');
  }
  const result = await context.env.DB.prepare(
    `SELECT id, reporter_id, reporter_username, target_type, target_id,
            target_user_id, target_username, target_display_name, target_avatar_url,
            reason, comment, conversation_id, block_after, app_version, platform,
            status, duplicate_count, created_at
     FROM reports
     WHERE (? = '' OR status = ?)
     ORDER BY CASE status WHEN 'new' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END,
              created_at DESC, id
     LIMIT 100`,
  ).bind(status ?? '', status ?? '').all<{
    id: string;
    reporter_id: string;
    reporter_username: string;
    target_type: 'user' | 'post' | 'comment' | 'story' | 'message';
    target_id: string;
    target_user_id: string | null;
    target_username: string;
    target_display_name: string;
    target_avatar_url: string | null;
    reason: string;
    comment: string | null;
    conversation_id: string | null;
    block_after: number;
    app_version: string;
    platform: 'android' | 'ios' | 'web';
    status: 'new' | 'in_progress' | 'treated';
    duplicate_count: number;
    created_at: string;
  }>();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les signalements.');
  return context.json({ data: { reports: result.results.map((report) => ({
    id: report.id,
    reporterId: report.reporter_id,
    reporterUsername: report.reporter_username,
    targetType: report.target_type,
    targetId: report.target_id,
    targetUserId: report.target_user_id,
    targetUsername: report.target_username,
    targetDisplayName: report.target_display_name,
    targetAvatarUrl: report.target_avatar_url,
    reason: report.reason,
    comment: report.comment,
    conversationId: report.conversation_id,
    blockAfter: report.block_after === 1,
    appVersion: report.app_version,
    platform: report.platform,
    status: report.status,
    duplicateCount: report.duplicate_count,
    createdAt: report.created_at,
  })) } });
});

adminRoutes.get('/reports/:id', async (context) => {
  const report = await context.env.DB.prepare(
    `SELECT id, reporter_id, reporter_username, target_type, target_id,
            target_user_id, target_username, target_display_name, target_avatar_url,
            reason, comment, conversation_id, block_after, app_version, platform,
            evidence_messages, status, duplicate_count, created_at
     FROM reports WHERE id = ? LIMIT 1`,
  ).bind(context.req.param('id')).first<{
    id: string;
    reporter_id: string;
    reporter_username: string;
    target_type: 'user' | 'post' | 'comment' | 'story' | 'message';
    target_id: string;
    target_user_id: string | null;
    target_username: string;
    target_display_name: string;
    target_avatar_url: string | null;
    reason: string;
    comment: string | null;
    conversation_id: string | null;
    block_after: number;
    app_version: string;
    platform: 'android' | 'ios' | 'web';
    evidence_messages: string;
    status: 'new' | 'in_progress' | 'treated';
    duplicate_count: number;
    created_at: string;
  }>();
  if (!report) throw new ApiError(404, 'REPORT_NOT_FOUND', 'Ce signalement est introuvable.');
  return context.json({ data: { report: {
    id: report.id,
    reporterId: report.reporter_id,
    reporterUsername: report.reporter_username,
    targetType: report.target_type,
    targetId: report.target_id,
    targetUserId: report.target_user_id,
    targetUsername: report.target_username,
    targetDisplayName: report.target_display_name,
    targetAvatarUrl: report.target_avatar_url,
    reason: report.reason,
    comment: report.comment,
    conversationId: report.conversation_id,
    blockAfter: report.block_after === 1,
    appVersion: report.app_version,
    platform: report.platform,
    evidenceMessages: JSON.parse(report.evidence_messages) as unknown,
    status: report.status,
    duplicateCount: report.duplicate_count,
    createdAt: report.created_at,
  } } });
});

adminRoutes.patch('/reports/:id', async (context) => {
  const input = await readJson(context, reportStatusSchema);
  const updated = await context.env.DB.prepare(
    'UPDATE reports SET status = ? WHERE id = ? RETURNING id',
  ).bind(input.status, context.req.param('id')).first<{ id: string }>();
  if (!updated) throw new ApiError(404, 'REPORT_NOT_FOUND', 'Ce signalement est introuvable.');
  await audit(context.env, context.get('authUserId'), 'update_report_status', 'report', updated.id, input.status);
  return context.json({ data: { reportId: updated.id, status: input.status } });
});

adminRoutes.post('/verify/:userId', async (context) => {
  const userId = context.req.param('userId');
  const target = await context.env.DB.prepare(
    'SELECT username FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
  ).bind(userId).first<{ username: string }>();
  if (!target) throw new ApiError(404, 'USER_NOT_FOUND', 'Cet utilisateur est introuvable.');
  const result = await context.env.DB.prepare(
    'UPDATE users SET is_verified = 1 WHERE id = ? AND is_verified != 1',
  ).bind(userId).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’attribuer le badge.');
  if (result.meta.changes) await audit(context.env, context.get('authUserId'), 'verify_user', 'user', userId);
  return context.json({ data: { userId, isVerified: true } });
});

adminRoutes.delete('/verify/:userId', async (context) => {
  const userId = context.req.param('userId');
  const target = await context.env.DB.prepare(
    'SELECT username FROM users WHERE id = ? LIMIT 1',
  ).bind(userId).first<{ username: string }>();
  if (!target) throw new ApiError(404, 'USER_NOT_FOUND', 'Cet utilisateur est introuvable.');
  if (target.username === 'mboa.messenger') throw new ApiError(403, 'OFFICIAL_ACCOUNT_PROTECTED', 'Le compte officiel reste toujours vérifié.');
  const result = await context.env.DB.prepare(
    'UPDATE users SET is_verified = 0 WHERE id = ? AND is_verified != 0',
  ).bind(userId).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de retirer le badge.');
  if (result.meta.changes) await audit(context.env, context.get('authUserId'), 'unverify_user', 'user', userId);
  return context.json({ data: { userId, isVerified: false } });
});

adminRoutes.delete('/users/:id', async (context) => {
  const input = await readJson(context, userDeleteSchema);
  const userId = context.req.param('id');
  const user = await context.env.DB.prepare(
    'SELECT username FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
  ).bind(userId).first<{ username: string }>();
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'Cet utilisateur est introuvable.');
  if (user.username === 'mboa.messenger') throw new ApiError(403, 'OFFICIAL_ACCOUNT_PROTECTED', 'Le compte officiel ne peut pas être supprimé.');
  if (input.username !== user.username) throw new ApiError(400, 'CONFIRMATION_MISMATCH', 'Le nom saisi ne correspond pas au compte.');
  const result = await context.env.DB.prepare(
    `UPDATE users SET deleted_at = ?, deletion_reason = ?, token_version = token_version + 1
     WHERE id = ? AND deleted_at IS NULL`,
  ).bind(new Date().toISOString(), input.reason, userId).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de désactiver ce compte.');
  if (result.meta.changes !== 1) throw new ApiError(409, 'USER_ALREADY_DELETED', 'Ce compte est déjà désactivé.');
  await audit(context.env, context.get('authUserId'), 'soft_delete_user', 'user', userId, input.reason);
  const tokens = await context.env.DB.prepare('DELETE FROM push_tokens WHERE user_id = ?').bind(userId).run();
  if (!tokens.success) throw new ApiError(500, 'DATABASE_ERROR', 'Le compte est désactivé, mais les notifications n’ont pas pu être révoquées.');
  await revokeUserWebSockets(context.env, userId);
  return context.json({ data: { userId, deactivated: true, purgeAfterDays: 30 } });
});

adminRoutes.post('/users/:id/restore', async (context) => {
  const userId = context.req.param('id');
  const result = await context.env.DB.prepare(
    'UPDATE users SET deleted_at = NULL, deletion_reason = NULL, token_version = token_version + 1 WHERE id = ? AND deleted_at > ?',
  ).bind(userId, new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de restaurer ce compte.');
  if (result.meta.changes !== 1) throw new ApiError(404, 'RESTORE_UNAVAILABLE', 'Aucun compte supprimé récemment ne correspond.');
  await audit(context.env, context.get('authUserId'), 'restore_user', 'user', userId);
  return context.json({ data: { userId, restored: true } });
});

adminRoutes.delete('/stories/:id', async (context) => {
  const storyId = context.req.param('id');
  const story = await context.env.DB.prepare(
    'SELECT media_key, thumbnail_key FROM stories WHERE id = ? LIMIT 1',
  ).bind(storyId).first<{ media_key: string | null; thumbnail_key: string | null }>();
  if (!story) throw new ApiError(404, 'STORY_NOT_FOUND', 'Cette story est introuvable.');
  const deleted = await context.env.DB.batch([
    ...(story.media_key ? [context.env.DB.prepare(
      'INSERT INTO media_cleanup (media_key, thumb_key) VALUES (?, ?)',
    ).bind(story.media_key, story.thumbnail_key)] : []),
    context.env.DB.prepare('DELETE FROM stories WHERE id = ?').bind(storyId),
  ]);
  if (deleted.some((result) => !result.success)) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de supprimer cette story.');
  if (story.media_key) {
    const mediaKeys = [story.media_key, ...(story.thumbnail_key ? [story.thumbnail_key] : [])];
    context.executionCtx.waitUntil(context.env.STATUS_MEDIA.delete(mediaKeys).catch((error: unknown) => {
      console.error('Official story media cleanup failed; deletion remains queued for retry.', {
        keys: mediaKeys,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }));
  }
  await audit(context.env, context.get('authUserId'), 'delete_story', 'story', storyId);
  return context.json({ data: { storyId, deleted: true } });
});

adminRoutes.get('/stories', async (context) => {
  const result = await context.env.DB.prepare(
    `SELECT s.id, s.user_id, u.display_name, u.is_verified, u.avatar_url, s.type, s.body, s.caption,
            s.media_key, s.background_color, s.pattern, s.font, s.duration_seconds,
            s.created_at, s.expires_at
     FROM stories s JOIN users u ON u.id = s.user_id
     WHERE s.expires_at > ? AND u.deleted_at IS NULL
     ORDER BY s.created_at DESC LIMIT 200`,
  ).bind(new Date().toISOString()).all<{
    id: string; user_id: string; display_name: string; avatar_url: string | null;
    is_verified: number;
    type: 'photo' | 'video' | 'text'; body: string | null; caption: string | null;
    media_key: string | null; background_color: string | null; pattern: 'none' | 'adinkra' | null;
    font: 'sans' | 'serif' | 'rounded' | null; duration_seconds: number | null;
    created_at: string; expires_at: string;
  }>();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger toutes les stories.');
  await audit(context.env, context.get('authUserId'), 'view_all_stories', 'story_feed', null);
  const stories = await Promise.all(result.results.map(async (story) => {
    const mediaUrl = story.media_key
      ? (() => {
          const expires = Math.floor(Date.now() / 1000) + 600;
          return signStatusMedia(story.id, expires, context.env.JWT_SECRET)
            .then((signature) => new URL(
              `/api/stories/${encodeURIComponent(story.id)}/media?expires=${expires}&signature=${signature}`,
              context.req.url,
            ).toString());
        })()
      : Promise.resolve(null);
    return {
      id: story.id,
      userId: story.user_id,
      displayName: story.display_name,
      isVerified: story.is_verified === 1,
      avatarUrl: story.avatar_url,
      type: story.type,
      text: story.body,
      caption: story.caption,
      mediaUrl: await mediaUrl,
      backgroundColor: story.background_color,
      pattern: story.pattern,
      font: story.font,
      durationSeconds: story.duration_seconds,
      createdAt: story.created_at,
      expiresAt: story.expires_at,
      viewed: false,
      viewCount: 0,
    };
  }));
  return context.json({ data: { stories } });
});

adminRoutes.get('/groups', async (context) => {
  const query = context.req.query('q')?.trim() ?? '';
  if (query.length > 80) throw new ApiError(400, 'INVALID_QUERY', 'La recherche ne peut pas dépasser 80 caractères.');
  const groups = await context.env.DB.prepare(
    `SELECT c.id, c.title, COUNT(p.user_id) AS member_count
     FROM conversations c JOIN participants p ON p.conversation_id = c.id
     WHERE c.type = 'group' AND (? = '' OR c.title LIKE ? ESCAPE '\\')
     GROUP BY c.id ORDER BY c.updated_at DESC LIMIT 50`,
  ).bind(query, `%${query.replace(/[\\%_]/g, '\\$&')}%`)
    .all<{ id: string; title: string | null; member_count: number }>();
  if (!groups.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de rechercher les groupes.');
  return context.json({ data: { groups: groups.results.map((group) => ({
    id: group.id,
    title: group.title ?? 'Groupe',
    memberCount: group.member_count,
  })) } });
});

adminRoutes.delete('/groups/:id', async (context) => {
  const input = await readJson(context, groupDeleteSchema);
  const groupId = context.req.param('id');
  const group = await context.env.DB.prepare(
    `SELECT title FROM conversations WHERE id = ? AND type = 'group' LIMIT 1`,
  ).bind(groupId).first<{ title: string | null }>();
  if (!group || !group.title) throw new ApiError(404, 'GROUP_NOT_FOUND', 'Ce groupe est introuvable.');
  if (group.title !== input.title) throw new ApiError(400, 'CONFIRMATION_MISMATCH', 'Le nom saisi ne correspond pas au groupe.');
  const members = await context.env.DB.prepare(
    'SELECT user_id FROM participants WHERE conversation_id = ?',
  ).bind(groupId).all<{ user_id: string }>();
  const official = await context.env.DB.prepare(
    `SELECT id FROM users WHERE username = 'mboa.messenger' AND role = 'admin' AND deleted_at IS NULL LIMIT 1`,
  ).first<{ id: string }>();
  if (!members.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les membres du groupe.');
  if (!official) throw new ApiError(500, 'OFFICIAL_ACCOUNT_MISSING', 'Le compte officiel est indisponible.');
  const result = await context.env.DB.prepare(
    `DELETE FROM conversations WHERE id = ? AND type = 'group'`,
  ).bind(groupId).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de supprimer ce groupe.');
  await audit(context.env, context.get('authUserId'), 'delete_group', 'group', groupId, input.reason);
  for (const member of members.results) {
    if (member.user_id !== official.id) {
      await broadcastMessage(context, member.user_id, 'Ce groupe a été supprimé par mboa Messenger', official.id);
    }
  }
  return context.json({ data: { groupId, deleted: true } });
});

adminRoutes.post('/direct/:userId', async (context) => {
  const input = await readJson(context, messageSchema);
  const targetId = context.req.param('userId');
  const recipient = await context.env.DB.prepare(
    'SELECT id FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
  ).bind(targetId).first<{ id: string }>();
  if (!recipient) throw new ApiError(404, 'USER_NOT_FOUND', 'Cet utilisateur est introuvable.');
  if (targetId === context.get('authUserId')) throw new ApiError(400, 'INVALID_RECIPIENT', 'Choisis un autre utilisateur.');
  const message = await createDirectTextMessage(context.env, context.get('authUserId'), targetId, input.text);
  const eventResponse = await context.env.CONVERSATIONS.get(
    context.env.CONVERSATIONS.idFromName(message.conversationId),
  ).fetch(new Request('https://conversation-hub/api/conversations/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'message',
      eventId: `message:${message.messageId}`,
      data: {
        id: message.messageId, conversationId: message.conversationId,
        seq: message.seq, senderId: context.get('authUserId'), text: input.text,
        type: 'text', media: [], createdAt: message.createdAt, status: 'sent',
      },
    }),
  }));
  if (!eventResponse.ok) throw new ApiError(500, 'MESSAGE_DELIVERY_FAILED', 'Le message est enregistré mais sa distribution en direct a échoué.');
  context.executionCtx.waitUntil(scheduleMessageDeliveryPush(context.env, {
    conversationId: message.conversationId,
    messageId: message.messageId,
    senderId: context.get('authUserId'),
    sequence: message.seq,
    type: 'text',
    text: input.text,
  }).catch((error: unknown) => {
    console.error('Official/admin message push could not be queued.', error);
  }));
  return context.json({ data: { conversationId: message.conversationId, messageId: message.messageId } }, 201);
});

adminRoutes.get('/announcements/preview', async (context) => {
  const count = await context.env.DB.prepare(
    'SELECT COUNT(*) AS count FROM users WHERE deleted_at IS NULL AND id != ?',
  ).bind(context.get('authUserId')).first<{ count: number }>();
  if (!count) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de compter les destinataires.');
  return context.json({ data: { recipientCount: count.count } });
});

adminRoutes.post('/announcements', async (context) => {
  const input = await readJson(context, announcementSchema);
  const adminId = context.get('authUserId');
  const now = Date.now();
  const limit = await context.env.DB.prepare(
    `INSERT INTO admin_broadcast_limits (admin_id, created_at) VALUES (?, ?)
     ON CONFLICT(admin_id) DO UPDATE SET created_at = excluded.created_at
     WHERE admin_broadcast_limits.created_at <= ?`,
  ).bind(adminId, now, now - 24 * 60 * 60 * 1000).run();
  if (!limit.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier la limite des annonces.');
  if (limit.meta.changes !== 1) throw new ApiError(429, 'ANNOUNCEMENT_RATE_LIMITED', 'Une annonce a déjà été envoyée au cours des dernières 24 heures.');
  const recipients = await context.env.DB.prepare(
    'SELECT id FROM users WHERE deleted_at IS NULL AND id != ? ORDER BY id',
  ).bind(adminId).all<{ id: string }>();
  if (!recipients.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les destinataires.');
  if (recipients.results.length > 5000) throw new ApiError(413, 'ANNOUNCEMENT_TOO_LARGE', 'Le nombre de destinataires dépasse la limite de sécurité de 5 000.');
  await audit(context.env, adminId, 'announcement_started', 'announcement', null);
  for (const recipient of recipients.results) {
    await broadcastMessage(context, recipient.id, input.text);
  }
  await audit(context.env, adminId, 'announcement_sent', 'announcement', null);
  return context.json({ data: { sent: recipients.results.length } }, 201);
});

export default adminRoutes;
