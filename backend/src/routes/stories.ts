import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables, WorkerBindings } from '../env';
import { ApiError } from '../errors';
import { signStatusMedia, verifyStatusMediaSignature } from '../lib/status-signature';
import { signStoryUpload, verifyStoryUploadSignature } from '../lib/story-signature';
import { logActionDiagnostic } from '../lib/action-diagnostics';
import { authenticationMiddleware } from './auth';
import { hasBlockRelation } from '../lib/blocks';
import { sendPostActivityPushNotification } from '../lib/push-notifications';

const STORY_LIFETIME_MS = 24 * 60 * 60 * 1000;
const STORY_MEDIA_URL_MAX_LIFETIME_SECONDS = STORY_LIFETIME_MS / 1000;
const UPLOAD_URL_LIFETIME_MS = 5 * 60 * 1000;
const RATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_STORIES_PER_DAY = 30;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 30;
const ALLOWED_MEDIA_TYPES: Record<string, 'photo' | 'video'> = {
  'image/jpeg': 'photo',
  'image/png': 'photo',
  'image/webp': 'photo',
  'video/mp4': 'video',
  'video/quicktime': 'video',
};

const textStorySchema = z.object({
  type: z.literal('text'),
  storyId: z.string().uuid().optional(),
  text: z.string().trim().min(1).max(700),
  caption: z.string().trim().max(300).optional().default(''),
  backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#155B45'),
  pattern: z.enum(['none', 'adinkra']).default('none'),
  font: z.enum(['sans', 'serif', 'rounded']).default('sans'),
});
const sharedPostStorySchema = z.object({
  type: z.literal('post'),
  storyId: z.string().uuid().optional(),
  postId: z.string().uuid(),
  caption: z.string().trim().max(300).optional().default(''),
  backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#155B45'),
});
const mediaStorySchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('photo'),
    storyId: z.string().uuid().optional(),
    contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
    size: z.number().int().positive().max(MAX_PHOTO_BYTES),
    width: z.number().int().positive().max(20_000),
    height: z.number().int().positive().max(20_000),
    caption: z.string().trim().max(300).optional().default(''),
  }),
  z.object({
    type: z.literal('video'),
    storyId: z.string().uuid().optional(),
    contentType: z.enum(['video/mp4', 'video/quicktime']),
    size: z.number().int().positive().max(MAX_VIDEO_BYTES),
    width: z.number().int().positive().max(20_000),
    height: z.number().int().positive().max(20_000),
    caption: z.string().trim().max(300).optional().default(''),
    durationSeconds: z.number().int().min(1).max(MAX_VIDEO_SECONDS),
  }),
]);
const privacySchema = z.object({
  mode: z.enum(['contacts', 'except', 'selected']),
  memberIds: z.array(z.string().min(1).max(128)).max(100).default([]),
}).superRefine((value, context) => {
  if (new Set(value.memberIds).size !== value.memberIds.length) {
    context.addIssue({ code: 'custom', message: 'La liste contient des doublons.' });
  }
  if (value.mode === 'contacts' && value.memberIds.length > 0) {
    context.addIssue({ code: 'custom', message: 'Le mode contacts ne prend pas de liste de personnes.' });
  }
  if (value.mode === 'selected' && value.memberIds.length === 0) {
    context.addIssue({ code: 'custom', message: 'Choisis au moins une personne.' });
  }
});

type StoryType = 'photo' | 'video' | 'text';
type StoryRecord = {
  id: string;
  user_id: string;
  display_name: string;
  is_verified: number;
  avatar_url: string | null;
  type: StoryType;
  body: string | null;
  caption: string | null;
  media_key: string | null;
  content_type: string | null;
  media_size?: number | null;
  media_width?: number | null;
  media_height?: number | null;
  thumbnail_key?: string | null;
  thumbnail_size?: number | null;
  background_color: string | null;
  pattern: 'none' | 'adinkra' | null;
  font: 'sans' | 'serif' | 'rounded' | null;
  duration_seconds: number | null;
  shared_post_id?: string | null;
  created_at: string;
  expires_at: string;
  viewed?: number;
  view_count?: number;
};
type StoryUpload = {
  story_id: string;
  user_id: string;
  media_key: string;
  content_type: string;
  media_size: number;
  media_width: number;
  media_height: number;
  thumbnail_key: string | null;
  thumbnail_size: number | null;
  caption: string;
  duration_seconds: number | null;
  expires_at: number;
  status: 'uploading' | 'uploaded';
  uploaded_at: number | null;
};
type StoryContext = {
  env: WorkerBindings;
  req: { url: string };
};

const storiesRoutes = new Hono<{
  Bindings: WorkerBindings;
  Variables: AuthVariables;
}>();

async function readJson<Schema extends z.ZodType>(
  request: { json: () => Promise<unknown> },
  schema: Schema,
): Promise<z.output<Schema>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, 'INVALID_JSON', 'Le JSON envoyé est invalide.');
    throw error;
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiError(400, 'INVALID_REQUEST', 'Vérifie les informations de ta story.');
  return parsed.data;
}

async function createStoryResponse(context: StoryContext, record: StoryRecord) {
  let mediaUrl: string | null = null;
  let thumbnailUrl: string | null = null;
  if (record.media_key) {
    const now = Math.floor(Date.now() / 1000);
    const storyExpires = Math.floor(Date.parse(record.expires_at) / 1000);
    const expires = Math.min(now + STORY_MEDIA_URL_MAX_LIFETIME_SECONDS, storyExpires);
    const signature = await signStatusMedia(record.id, expires, context.env.JWT_SECRET);
    mediaUrl = new URL(
      `/api/stories/${encodeURIComponent(record.id)}/media?expires=${expires}&signature=${signature}`,
      context.req.url,
    ).toString();
    if (record.thumbnail_key) {
      thumbnailUrl = new URL(
        `/api/stories/${encodeURIComponent(record.id)}/media?thumbnail=1&expires=${expires}&signature=${signature}`,
        context.req.url,
      ).toString();
    }
  }
  return {
    id: record.id,
    userId: record.user_id,
    displayName: record.display_name,
    isVerified: record.is_verified === 1,
    avatarUrl: record.avatar_url,
    type: record.type,
    text: record.body,
    caption: record.caption,
    mediaUrl,
    thumbnailUrl,
    mediaSize: record.media_size ?? null,
    width: record.media_width ?? null,
    height: record.media_height ?? null,
    thumbnailSize: record.thumbnail_size ?? null,
    backgroundColor: record.background_color,
    pattern: record.pattern,
    font: record.font,
    durationSeconds: record.duration_seconds,
    sharedPostId: record.shared_post_id ?? null,
    createdAt: record.created_at,
    expiresAt: record.expires_at,
    viewed: Boolean(record.viewed),
    viewCount: record.view_count ?? 0,
  };
}

async function consumeStoryRateLimit(env: WorkerBindings, userId: string): Promise<void> {
  const now = Date.now();
  const result = await env.DB.prepare(
    `INSERT INTO story_rate_limits (user_id, window_started_at, request_count)
     VALUES (?, ?, 1)
     ON CONFLICT(user_id) DO UPDATE SET
       window_started_at = CASE
         WHEN story_rate_limits.window_started_at <= ? THEN excluded.window_started_at
         ELSE story_rate_limits.window_started_at
       END,
       request_count = CASE
         WHEN story_rate_limits.window_started_at <= ? THEN 1
         ELSE story_rate_limits.request_count + 1
       END
     WHERE story_rate_limits.window_started_at <= ?
        OR story_rate_limits.request_count < ?`,
  ).bind(userId, now, now - RATE_WINDOW_MS, now - RATE_WINDOW_MS, now - RATE_WINDOW_MS, MAX_STORIES_PER_DAY).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier la limite de publication.');
  if (result.meta.changes !== 1) {
    throw new ApiError(429, 'STORY_RATE_LIMITED', 'Tu as atteint la limite de 30 stories sur 24 heures.');
  }
}

function contactExistsSql(viewerParameter = '?'): string {
  return `EXISTS (
    SELECT 1
    FROM participants AS mine
    JOIN participants AS peer ON peer.conversation_id = mine.conversation_id
    JOIN conversations AS direct ON direct.id = mine.conversation_id AND direct.type = 'direct'
    WHERE mine.user_id = ${viewerParameter}
      AND peer.user_id = s.user_id
  )`;
}

function storyMediaSignature(contentType: string, bytes: Uint8Array): boolean {
  if (contentType === 'image/jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (contentType === 'image/png') return bytes.slice(0, 8).join(',') === '137,80,78,71,13,10,26,10';
  if (contentType === 'image/webp') {
    return String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
      && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP';
  }
  if (contentType === 'video/mp4' || contentType === 'video/quicktime') {
    return String.fromCharCode(...bytes.slice(4, 8)) === 'ftyp';
  }
  return false;
}

function canViewStorySql(): string {
  const isContact = contactExistsSql();
  return `(s.status = 'ready' AND (
    EXISTS (
      SELECT 1 FROM users AS official
      WHERE official.id = s.user_id
        AND official.username = 'mboa.messenger'
        AND official.role = 'admin'
    )
    OR (
      NOT EXISTS (
        SELECT 1 FROM blocks AS block
        WHERE (block.blocker_id = s.user_id AND block.blocked_id = ?)
           OR (block.blocker_id = ? AND block.blocked_id = s.user_id)
      )
      AND (
        s.user_id = ?
        OR (
          COALESCE(privacy.mode, 'contacts') = 'contacts'
          AND ${isContact}
        )
        OR (
          COALESCE(privacy.mode, 'contacts') = 'except'
          AND ${isContact}
          AND NOT EXISTS (
            SELECT 1 FROM story_privacy_members AS excluded
            WHERE excluded.user_id = s.user_id AND excluded.member_id = ?
          )
        )
        OR (
          COALESCE(privacy.mode, 'contacts') = 'selected'
          AND EXISTS (
            SELECT 1 FROM story_privacy_members AS selected
            WHERE selected.user_id = s.user_id AND selected.member_id = ?
          )
        )
      )
    )
  ))`;
}

export async function publishStoryFeedChanged(
  env: WorkerBindings,
  ownerId: string,
  requestId?: string,
): Promise<void> {
  logActionDiagnostic(env, requestId, 'story-publish', 'broadcast-start');
  if (!env.CONVERSATIONS?.idFromName) {
    logActionDiagnostic(env, requestId, 'story-publish', 'broadcast-skipped');
    return;
  }
  logActionDiagnostic(env, requestId, 'story-publish', 'broadcast-recipients-query-start');
  const official = await env.DB.prepare(
    `SELECT 1 FROM users WHERE id = ? AND username = 'mboa.messenger' AND role = 'admin' LIMIT 1`,
  ).bind(ownerId).first();
  const contacts = official
    ? await env.DB.prepare(
        'SELECT id FROM users WHERE deleted_at IS NULL',
      ).all<{ id: string }>()
    : await env.DB.prepare(
    `SELECT DISTINCT peer.user_id AS id
     FROM participants AS mine
     JOIN participants AS peer ON peer.conversation_id = mine.conversation_id
     JOIN conversations AS direct ON direct.id = mine.conversation_id AND direct.type = 'direct'
     LEFT JOIN story_privacy AS privacy ON privacy.user_id = mine.user_id
     WHERE mine.user_id = ? AND peer.user_id != ?
       AND NOT EXISTS (
         SELECT 1 FROM blocks AS block
         WHERE (block.blocker_id = mine.user_id AND block.blocked_id = peer.user_id)
            OR (block.blocker_id = peer.user_id AND block.blocked_id = mine.user_id)
       )
       AND (
         COALESCE(privacy.mode, 'contacts') = 'contacts'
         OR (
           COALESCE(privacy.mode, 'contacts') = 'except'
           AND NOT EXISTS (
             SELECT 1 FROM story_privacy_members AS excluded
             WHERE excluded.user_id = mine.user_id AND excluded.member_id = peer.user_id
           )
         )
         OR (
           COALESCE(privacy.mode, 'contacts') = 'selected'
           AND EXISTS (
             SELECT 1 FROM story_privacy_members AS selected
             WHERE selected.user_id = mine.user_id AND selected.member_id = peer.user_id
           )
         )
       )`,
  ).bind(ownerId, ownerId).all<{ id: string }>();
  logActionDiagnostic(env, requestId, 'story-publish', 'broadcast-recipients-query-finished', {
    success: contacts.success,
    recipientCount: contacts.results.length,
  });
  if (!contacts.success) {
    console.error('Story feed changed but its contact inboxes could not be loaded.', { ownerId });
    return;
  }
  const recipients = new Set([ownerId, ...contacts.results.map((contact) => contact.id)]);
  await Promise.all([...recipients].map(async (userId) => {
    try {
      const id = env.CONVERSATIONS.idFromName(`user:${userId}`);
      const response = await env.CONVERSATIONS.get(id).fetch(
        new Request('https://conversation-hub/api/conversations/events', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'story_feed_changed',
            eventId: `story_feed_changed:${crypto.randomUUID()}`,
            data: {},
          }),
        }),
      );
      if (!response.ok) {
        logActionDiagnostic(env, requestId, 'story-publish', 'broadcast-delivery-rejected', {
          status: response.status,
        });
        console.error('Story feed changed but its inbox event was rejected.', {
          ownerId,
          userId,
          status: response.status,
        });
      } else {
        logActionDiagnostic(env, requestId, 'story-publish', 'broadcast-delivery-finished', {
          status: response.status,
        });
      }
    } catch (error) {
      logActionDiagnostic(env, requestId, 'story-publish', 'broadcast-delivery-failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      console.error('Story feed changed but its inbox event could not be delivered.', {
        ownerId,
        userId,
        error,
      });
    }
  }));
  logActionDiagnostic(env, requestId, 'story-publish', 'broadcast-finished', {
    recipientCount: recipients.size,
  });
}

function scheduleStoryFeedChanged(
  schedule: (promise: Promise<void>) => void,
  env: WorkerBindings,
  ownerId: string,
  requestId?: string,
): void {
  if (!env.CONVERSATIONS?.idFromName) return;
  const delivery = publishStoryFeedChanged(env, ownerId, requestId).catch((error: unknown) => {
    logActionDiagnostic(env, requestId, 'story-publish', 'broadcast-failed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    console.error('Story publiée mais la notification du fil a échoué.', { ownerId, error });
  });
  try {
    schedule(delivery);
  } catch (error) {
    logActionDiagnostic(env, requestId, 'story-publish', 'broadcast-scheduling-failed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    console.error('Story publiée mais la notification du fil n’a pas pu être planifiée.', { ownerId, error });
  }
}

export async function findVisibleStory(
  env: WorkerBindings,
  storyId: string,
  viewerId: string,
): Promise<{
  id: string;
  user_id: string;
  type: StoryType;
  body: string | null;
  caption: string | null;
  background_color: string | null;
} | null> {
  return env.DB.prepare(
    `SELECT s.id, s.user_id, s.type, s.body, s.caption, s.background_color
     FROM stories AS s
     LEFT JOIN story_privacy AS privacy ON privacy.user_id = s.user_id
     WHERE s.id = ?
       AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       AND s.status = 'ready'
       AND ${canViewStorySql()}`,
  ).bind(storyId, viewerId, viewerId, viewerId, viewerId, viewerId, viewerId, viewerId).first();
}

storiesRoutes.use('*', async (context, next) => {
  const path = context.req.path;
  const signedUpload = context.req.method === 'PUT' && /\/upload\/[^/]+(?:\/thumbnail)?$/.test(path);
  const signedMediaRead = context.req.method === 'GET' && /\/[^/]+\/media$/.test(path);
  if (signedUpload || signedMediaRead) {
    await next();
    return;
  }
  await authenticationMiddleware<WorkerBindings>()(context, next);
});

storiesRoutes.get('/feed', async (context) => {
  const userId = context.get('authUserId');
  const rawSince = context.req.query('since') ?? '0';
  const since = Number(rawSince);
  if (!Number.isSafeInteger(since) || since < 0) {
    throw new ApiError(400, 'INVALID_STORY_CURSOR', 'Le curseur des stories est invalide.');
  }
  const result = await context.env.DB.prepare(
    `SELECT s.id, s.user_id, u.display_name, u.is_verified, u.avatar_url, s.type, s.body, s.caption,
            s.media_key, s.content_type, s.media_size, s.media_width, s.media_height,
            s.thumbnail_key, s.thumbnail_size, s.background_color, s.pattern, s.font, s.shared_post_id,
            s.duration_seconds, s.created_at, s.expires_at,
            CASE WHEN own_view.story_id IS NULL THEN 0 ELSE 1 END AS viewed,
            COALESCE(view_counts.view_count, 0) AS view_count
     FROM stories AS s
     JOIN users AS u ON u.id = s.user_id
     LEFT JOIN story_privacy AS privacy ON privacy.user_id = s.user_id
     LEFT JOIN story_views AS own_view ON own_view.story_id = s.id AND own_view.user_id = ?
     LEFT JOIN (
       SELECT story_id, COUNT(*) AS view_count FROM story_views GROUP BY story_id
     ) AS view_counts ON view_counts.story_id = s.id
     WHERE s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       AND s.status = 'ready'
       AND u.deleted_at IS NULL
       AND ${canViewStorySql()}
     ORDER BY u.username = 'mboa.messenger' DESC, s.user_id = ? DESC, s.created_at ASC, s.id ASC
     LIMIT 2000`,
  ).bind(userId, userId, userId, userId, userId, userId, userId, userId, userId).all<StoryRecord>();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger le fil des stories.');

  const latestEvent = await context.env.DB.prepare(
    'SELECT COALESCE(MAX(id), 0) AS cursor FROM story_sync_events',
  ).first<{ cursor: number }>();
  const eventPage = since > 0
    ? await context.env.DB.prepare(
      `SELECT event.id, event.story_id, event.operation
       FROM story_sync_events AS event
       LEFT JOIN story_privacy AS privacy ON privacy.user_id = event.author_id
       WHERE event.id > ? AND event.operation = 'delete'
         AND (
           event.author_id = ?
           OR event.author_id IN (
             SELECT id FROM users WHERE username = 'mboa.messenger' AND role = 'admin'
           )
           OR (
             NOT EXISTS (
               SELECT 1 FROM blocks AS block
               WHERE (block.blocker_id = event.author_id AND block.blocked_id = ?)
                  OR (block.blocker_id = ? AND block.blocked_id = event.author_id)
             )
             AND (
               (
                 COALESCE(privacy.mode, 'contacts') IN ('contacts', 'except')
                 AND EXISTS (
                   SELECT 1 FROM participants AS mine
                   JOIN participants AS peer ON peer.conversation_id = mine.conversation_id
                   JOIN conversations AS direct ON direct.id = mine.conversation_id
                     AND direct.type = 'direct'
                   WHERE mine.user_id = ? AND peer.user_id = event.author_id
                 )
                 AND (
                   COALESCE(privacy.mode, 'contacts') = 'contacts'
                   OR NOT EXISTS (
                     SELECT 1 FROM story_privacy_members AS excluded
                     WHERE excluded.user_id = event.author_id AND excluded.member_id = ?
                   )
                 )
               )
               OR (
                 COALESCE(privacy.mode, 'contacts') = 'selected'
                 AND EXISTS (
                   SELECT 1 FROM story_privacy_members AS selected
                   WHERE selected.user_id = event.author_id AND selected.member_id = ?
                 )
               )
             )
           )
         )
       ORDER BY event.id
       LIMIT 501`,
    ).bind(since, userId, userId, userId, userId, userId, userId).all<{ id: number; story_id: string; operation: 'upsert' | 'delete' }>()
    : null;
  if (!latestEvent || !eventPage?.success && eventPage !== null) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de synchroniser les stories.');
  }
  const hasMore = Boolean(eventPage && eventPage.results.length > 500);
  const cursor = eventPage
    ? hasMore
      ? eventPage.results[499].id
      : Math.max(since, latestEvent.cursor)
    : latestEvent.cursor;
  const tombstones = eventPage?.results
    .slice(0, 500)
    .filter((event) => event.operation === 'delete')
    .map((event) => event.story_id) ?? [];
  const payloads = await Promise.all(result.results.map((story) => createStoryResponse(context, story)));
  const groups = new Map<string, {
    id: string;
    displayName: string;
    isVerified: boolean;
    avatarUrl: string | null;
    hasUnseen: boolean;
    stories: typeof payloads;
  }>();
  for (const story of payloads) {
    let group = groups.get(story.userId);
    if (!group) {
      group = {
        id: story.userId,
        displayName: story.displayName,
        isVerified: story.isVerified,
        avatarUrl: story.avatarUrl,
        hasUnseen: false,
        stories: [],
      };
      groups.set(story.userId, group);
    }
    group.stories.push(story);
    if (!story.viewed) group.hasUnseen = true;
  }
  const ownStories = groups.get(userId)?.stories ?? [];
  const contacts = [...groups.values()].filter((group) => group.id !== userId);
  return context.json({
    data: {
      myStories: ownStories,
      recent: contacts.filter((group) => group.hasUnseen || group.isVerified && group.displayName === 'Mboa Messenger'),
      viewed: contacts.filter((group) => !group.hasUnseen && !(group.isVerified && group.displayName === 'Mboa Messenger')),
      cursor,
      serverTime: new Date().toISOString(),
      formatVersion: 1,
      tombstones,
      hasMore,
    },
  });
});

storiesRoutes.get('/contacts', async (context) => {
  const userId = context.get('authUserId');
  const result = await context.env.DB.prepare(
    `SELECT DISTINCT u.id, u.display_name, u.is_verified, u.avatar_url
     FROM participants AS mine
     JOIN participants AS peer ON peer.conversation_id = mine.conversation_id
     JOIN conversations AS direct ON direct.id = mine.conversation_id AND direct.type = 'direct'
     JOIN users AS u ON u.id = peer.user_id
     WHERE mine.user_id = ? AND peer.user_id != ?
     ORDER BY u.display_name COLLATE NOCASE
     LIMIT 500`,
  ).bind(userId, userId).all<{ id: string; display_name: string; is_verified: number; avatar_url: string | null }>();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger tes contacts.');
  return context.json({
    data: {
      contacts: result.results.map((contact) => ({
        id: contact.id,
        displayName: contact.display_name,
        isVerified: contact.is_verified === 1,
        avatarUrl: contact.avatar_url,
      })),
    },
  });
});

storiesRoutes.get('/privacy', async (context) => {
  const userId = context.get('authUserId');
  const result = await context.env.DB.prepare(
    `SELECT p.mode, m.member_id, u.display_name, u.is_verified, u.avatar_url
     FROM story_privacy AS p
     LEFT JOIN story_privacy_members AS m ON m.user_id = p.user_id
     LEFT JOIN users AS u ON u.id = m.member_id
     WHERE p.user_id = ?`,
  ).bind(userId).all<{ mode: 'contacts' | 'except' | 'selected'; member_id: string | null; display_name: string | null; is_verified: number | null; avatar_url: string | null }>();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger la confidentialité des stories.');
  const first = result.results[0];
  return context.json({
    data: {
      mode: first?.mode ?? 'contacts',
      members: result.results.filter((row) => row.member_id !== null).map((row) => ({
        id: row.member_id,
        displayName: row.display_name,
        isVerified: row.is_verified === 1,
        avatarUrl: row.avatar_url,
      })),
    },
  });
});

storiesRoutes.patch('/privacy', async (context) => {
  const input = await readJson(context.req, privacySchema);
  const userId = context.get('authUserId');
  if (input.mode !== 'contacts' && input.memberIds.length > 0) {
    const contacts = await context.env.DB.prepare(
      `SELECT DISTINCT peer.user_id AS id
       FROM participants AS mine
       JOIN participants AS peer ON peer.conversation_id = mine.conversation_id
       JOIN conversations AS direct ON direct.id = mine.conversation_id AND direct.type = 'direct'
       WHERE mine.user_id = ?`,
    ).bind(userId).all<{ id: string }>();
    if (!contacts.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier tes contacts.');
    const contactIds = new Set(contacts.results.map((contact) => contact.id));
    if (input.memberIds.some((id) => !contactIds.has(id))) {
      throw new ApiError(400, 'INVALID_PRIVACY_MEMBER', 'La liste ne peut contenir que des contacts avec une discussion directe.');
    }
  }
  const statements = [
    context.env.DB.prepare('DELETE FROM story_privacy_members WHERE user_id = ?').bind(userId),
    context.env.DB.prepare(
      `INSERT INTO story_privacy (user_id, mode) VALUES (?, ?)
       ON CONFLICT(user_id) DO UPDATE SET mode = excluded.mode`,
    ).bind(userId, input.mode),
  ];
  if (input.memberIds.length > 0) {
    statements.push(
      context.env.DB.prepare(
        `INSERT INTO story_privacy_members (user_id, member_id)
         SELECT ?, value FROM json_each(?)`,
      ).bind(userId, JSON.stringify(input.memberIds)),
    );
  }
  const results = await context.env.DB.batch(statements);
  if (results.some((result) => !result.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer la confidentialité des stories.');
  }
  await publishStoryFeedChanged(context.env, userId);
  return context.json({ data: { mode: input.mode, memberIds: input.memberIds } });
});

storiesRoutes.post('/', async (context) => {
  const requestId = context.get('requestId');
  logActionDiagnostic(context.env, requestId, 'story-publish', 'validation-start');
  let body: unknown;
  try {
    body = await context.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, 'INVALID_JSON', 'Le JSON envoyé est invalide.');
    throw error;
  }
  const textResult = textStorySchema.safeParse(body);
  const sharedPostResult = sharedPostStorySchema.safeParse(body);
  const mediaResult = mediaStorySchema.safeParse(body);
  if (sharedPostResult.success) {
    const userId = context.get('authUserId');
    await consumeStoryRateLimit(context.env, userId);
    const input = sharedPostResult.data;
    const target = await context.env.DB.prepare(
      `SELECT p.id, p.author_id, p.original_post_id
       FROM posts AS p JOIN users AS u ON u.id = p.author_id
       WHERE p.id = ? AND p.deleted_at IS NULL AND u.deleted_at IS NULL
         AND (u.username = 'mboa.messenger' AND u.role = 'admin' OR NOT EXISTS (
           SELECT 1 FROM blocks AS b
           WHERE (b.blocker_id = ? AND b.blocked_id = p.author_id)
              OR (b.blocked_id = ? AND b.blocker_id = p.author_id)
         ))
       LIMIT 1`,
    ).bind(input.postId, userId, userId).first<{ id: string; author_id: string; original_post_id: string | null }>();
    if (!target) throw new ApiError(404, 'POST_NOT_FOUND', 'Cette publication est introuvable.');
    const originalId = target.original_post_id ?? target.id;

    const existingShare = await context.env.DB.prepare(
      `SELECT story_id FROM post_story_shares
       WHERE shared_by = ? AND original_post_id = ? LIMIT 1`,
    ).bind(userId, originalId).first<{ story_id: string }>();
    if (existingShare) {
      const existing = await context.env.DB.prepare(
        "SELECT s.id FROM stories AS s WHERE s.id = ? AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') LIMIT 1",
      ).bind(existingShare.story_id).first<{ id: string }>();
      if (existing) throw new ApiError(409, 'ALREADY_SHARED', 'Cette publication est déjà dans ta story.');
    }

    const id = input.storyId ?? crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + STORY_LIFETIME_MS).toISOString();
    const author = await context.env.DB.prepare(
      'SELECT display_name, is_verified, avatar_url FROM users WHERE id = ? LIMIT 1',
    ).bind(userId).first<{ display_name: string; is_verified: number; avatar_url: string | null }>();
    if (!author) throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');

    const saved = await context.env.DB.batch([
      context.env.DB.prepare(
        `INSERT INTO stories (
           id, user_id, type, body, caption, shared_post_id, background_color, pattern, font,
           duration_seconds, created_at, published_at, expires_at, status
         ) VALUES (?, ?, 'text', ' ', ?, ?, ?, 'none', 'sans', 5, ?, ?, ?, 'ready')`,
      ).bind(id, userId, input.caption || null, originalId, input.backgroundColor, createdAt, createdAt, expiresAt),
      context.env.DB.prepare(
        `INSERT OR IGNORE INTO post_story_shares
         (id, original_post_id, story_id, shared_by, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(crypto.randomUUID(), originalId, id, userId, input.storyId ?? id, createdAt),
      context.env.DB.prepare(
        'UPDATE posts SET share_count = share_count + 1, updated_at = ? WHERE id = ?',
      ).bind(createdAt, originalId),
    ]);
    if (saved.some((result) => !result.success)) {
      throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer cette story.');
    }
    const originalAuthor = await context.env.DB.prepare(
      'SELECT author_id FROM posts WHERE id = ? LIMIT 1',
    ).bind(originalId).first<{ author_id: string }>();
    if (originalAuthor && originalAuthor.author_id !== userId && !await hasBlockRelation(context.env, originalAuthor.author_id, userId)) {
      try {
        const notification = await context.env.DB.prepare(
          `INSERT OR IGNORE INTO post_notifications
           (id, recipient_id, actor_id, post_id, notification_type, created_at)
           VALUES (?, ?, ?, ?, 'story_share', ?)`,
        ).bind(crypto.randomUUID(), originalAuthor.author_id, userId, originalId, createdAt).run();
        if (!notification.success) {
          throw new Error('D1 could not record the story-share notification.');
        }
        context.executionCtx.waitUntil(sendPostActivityPushNotification(context.env, {
          recipientId: originalAuthor.author_id,
          actorId: userId,
          postId: originalId,
          kind: 'story_share',
        }).catch((error: unknown) => console.error('Post story share notification failed.', error)));
      } catch (error) {
        console.error('The post story was published but its activity notification failed.', {
          storyId: id,
          postId: originalId,
          error,
        });
      }
    }
    const story = {
      id,
      user_id: userId,
      display_name: author.display_name,
      is_verified: author.is_verified,
      avatar_url: author.avatar_url,
      type: 'text' as const,
      body: null,
      caption: input.caption || null,
      media_key: null,
      content_type: null,
      media_size: null,
      media_width: null,
      media_height: null,
      thumbnail_key: null,
      thumbnail_size: null,
      background_color: input.backgroundColor,
      pattern: 'none' as const,
      font: 'sans' as const,
      duration_seconds: 5,
      shared_post_id: originalId,
      created_at: createdAt,
      expires_at: expiresAt,
      viewed: 0,
      view_count: 0,
    };
    scheduleStoryFeedChanged(
      (promise) => context.executionCtx.waitUntil(promise),
      context.env,
      userId,
      context.get('requestId'),
    );
    return context.json({ data: { story: await createStoryResponse(context, story as StoryRecord) } }, 201);
  }
  if (textResult.success) {
    logActionDiagnostic(context.env, requestId, 'story-publish', 'validation-finished', { storyType: 'text' });
    const userId = context.get('authUserId');
    await consumeStoryRateLimit(context.env, userId);
    const input = textResult.data;
    const id = input.storyId ?? crypto.randomUUID();
    const expiresAt = new Date(Date.now() + STORY_LIFETIME_MS).toISOString();
    const author = await context.env.DB.prepare(
      'SELECT display_name, is_verified, avatar_url FROM users WHERE id = ? LIMIT 1',
    ).bind(userId).first<{ display_name: string; is_verified: number; avatar_url: string | null }>();
    if (!author) throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');
    const createdAt = new Date().toISOString();
    const created = {
      id,
      user_id: userId,
      display_name: author.display_name,
      is_verified: author.is_verified,
      avatar_url: author.avatar_url,
      type: 'text' as const,
      body: input.text,
      caption: input.caption || null,
      media_key: null,
      content_type: null,
      background_color: input.backgroundColor,
      pattern: input.pattern,
      font: input.font,
      duration_seconds: null,
      created_at: createdAt,
      expires_at: expiresAt,
      viewed: 0,
      view_count: 0,
    };
    const story = await createStoryResponse(context, created);
    logActionDiagnostic(context.env, requestId, 'story-publish', 'd1-write-start', { storyType: 'text' });
    const result = await context.env.DB.prepare(
      `INSERT INTO stories (
         id, user_id, type, body, caption, background_color, pattern, font,
         created_at, published_at, expires_at, status
       ) VALUES (?, ?, 'text', ?, ?, ?, ?, ?, ?, ?, ?, 'ready')`,
    ).bind(id, userId, input.text, input.caption || null, input.backgroundColor, input.pattern, input.font, createdAt, createdAt, expiresAt).run();
    if (!result.success || result.meta.changes !== 1) {
      throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de publier cette story.');
    }
    logActionDiagnostic(context.env, requestId, 'story-publish', 'd1-write-committed', {
      storyType: 'text',
      changes: result.meta.changes,
    });
    scheduleStoryFeedChanged(
      (promise) => context.executionCtx.waitUntil(promise),
      context.env,
      userId,
      requestId,
    );
    logActionDiagnostic(context.env, requestId, 'story-publish', 'response-ready', { status: 201 });
    return context.json({ data: { story } }, 201);
  }
  if (!mediaResult.success) {
    throw new ApiError(400, 'INVALID_REQUEST', 'Vérifie le contenu de ta story et la durée de la vidéo (30 s maximum).');
  }
  logActionDiagnostic(context.env, requestId, 'story-publish', 'validation-finished', {
    storyType: mediaResult.data.type,
  });
  const userId = context.get('authUserId');
  const input = mediaResult.data;
  const id = input.storyId ?? crypto.randomUUID();
  const expiresAt = Date.now() + UPLOAD_URL_LIFETIME_MS;
  const existingUpload = await context.env.DB.prepare(
    'SELECT * FROM story_uploads WHERE story_id = ? LIMIT 1',
  ).bind(id).first<StoryUpload>();
  let mediaKey: string;
  let thumbnailKey: string | null;
  let uploadChanges = 0;
  if (existingUpload) {
    if (existingUpload.user_id !== userId
      || existingUpload.content_type !== input.contentType
      || existingUpload.media_size !== input.size
      || existingUpload.media_width !== input.width
      || existingUpload.media_height !== input.height
      || (existingUpload.duration_seconds ?? null) !== (input.type === 'video' ? input.durationSeconds : null)) {
      throw new ApiError(409, 'STORY_IDEMPOTENCY_CONFLICT', 'Cet identifiant de story est déjà associé à un autre média.');
    }
    mediaKey = existingUpload.media_key;
    thumbnailKey = existingUpload.thumbnail_key;
    const renewed = await context.env.DB.prepare(
      'UPDATE story_uploads SET expires_at = ? WHERE story_id = ? AND user_id = ?',
    ).bind(expiresAt, id, userId).run();
    if (!renewed.success || renewed.meta.changes !== 1) {
      throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de reprendre l’envoi de la story.');
    }
    uploadChanges = renewed.meta.changes;
  } else {
    await consumeStoryRateLimit(context.env, userId);
    mediaKey = `stories/${crypto.randomUUID()}`;
    thumbnailKey = input.type === 'video' ? `stories/${crypto.randomUUID()}.thumb.jpg` : null;
    const inserted = await context.env.DB.prepare(
      `INSERT INTO story_uploads (
         story_id, user_id, media_key, content_type, caption, duration_seconds,
         media_size, media_width, media_height, thumbnail_key, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id, userId, mediaKey, input.contentType, input.caption || '',
      input.type === 'video' ? input.durationSeconds : null,
      input.size, input.width, input.height, thumbnailKey, expiresAt,
    ).run();
    if (!inserted.success || inserted.meta.changes !== 1) {
      throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de préparer l’envoi de la story.');
    }
    uploadChanges = inserted.meta.changes;
  }
  logActionDiagnostic(context.env, requestId, 'story-publish', 'upload-ticket-created', {
    storyType: input.type,
    changes: uploadChanges,
  });
  const signature = await signStoryUpload(id, userId, mediaKey, input.contentType, expiresAt, context.env.JWT_SECRET);
  const thumbnailSignature = thumbnailKey
    ? await signStoryUpload(id, userId, thumbnailKey, 'image/jpeg', expiresAt, context.env.JWT_SECRET)
    : null;
  const uploadUrl = new URL(
    `/api/stories/upload/${encodeURIComponent(id)}?expires=${expiresAt}&signature=${signature}`,
    context.req.url,
  ).toString();
  return context.json({
    data: {
      upload: {
        storyId: id,
        uploaded: existingUpload?.status === 'uploaded',
        uploadUrl,
        method: 'PUT',
        contentType: input.contentType,
        maxBytes: input.type === 'photo' ? MAX_PHOTO_BYTES : MAX_VIDEO_BYTES,
        thumbnailUploadUrl: thumbnailSignature
          ? new URL(`/api/stories/upload/${encodeURIComponent(id)}/thumbnail?expires=${expiresAt}&signature=${thumbnailSignature}`, context.req.url).toString()
          : null,
        expiresAt: new Date(expiresAt).toISOString(),
      },
      expiresAt: new Date(expiresAt).toISOString(),
    },
  }, 201);
});

storiesRoutes.put('/upload/:storyId/thumbnail', async (context) => {
  const storyId = context.req.param('storyId');
  const expiresAt = Number(context.req.query('expires'));
  const signature = context.req.query('signature') ?? '';
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + UPLOAD_URL_LIFETIME_MS) {
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien de miniature est invalide ou expiré.');
  }
  const upload = await context.env.DB.prepare(
    `SELECT user_id, thumbnail_key, expires_at FROM story_uploads
     WHERE story_id = ? AND thumbnail_key IS NOT NULL LIMIT 1`,
  ).bind(storyId).first<{ user_id: string; thumbnail_key: string; expires_at: number }>();
  if (!upload || upload.expires_at !== expiresAt
    || !await verifyStoryUploadSignature(
      storyId, upload.user_id, upload.thumbnail_key, 'image/jpeg', expiresAt, signature, context.env.JWT_SECRET,
    )) {
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien de miniature est invalide ou expiré.');
  }
  if (context.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'image/jpeg') {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'La miniature doit être au format JPEG.');
  }
  const body = await readLimitedBody(context.req.raw, 2 * 1024 * 1024);
  if (body[0] !== 0xff || body[1] !== 0xd8 || body[2] !== 0xff) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'La miniature JPEG est invalide.');
  }
  await context.env.STATUS_MEDIA.put(upload.thumbnail_key, body, {
    httpMetadata: { contentType: 'image/jpeg', cacheControl: 'private, max-age=60' },
  });
  const stored = await context.env.STATUS_MEDIA.head(upload.thumbnail_key);
  if (!stored || stored.size !== body.byteLength) {
    await context.env.STATUS_MEDIA.delete(upload.thumbnail_key);
    throw new ApiError(500, 'STORY_MEDIA_STORAGE_FAILED', 'La miniature vidéo n’a pas pu être vérifiée.');
  }
  const saved = await context.env.DB.prepare(
    'UPDATE story_uploads SET thumbnail_size = ? WHERE story_id = ? AND expires_at = ?',
  ).bind(body.byteLength, storyId, expiresAt).run();
  if (!saved.success || saved.meta.changes !== 1) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de confirmer la miniature vidéo.');
  return context.body(null, 204);
});

storiesRoutes.put('/upload/:storyId', async (context) => {
  const requestId = context.get('requestId');
  logActionDiagnostic(context.env, requestId, 'story-publish', 'upload-validation-start');
  const storyId = context.req.param('storyId');
  const expiresAt = Number(context.req.query('expires'));
  const signature = context.req.query('signature') ?? '';
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + UPLOAD_URL_LIFETIME_MS) {
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien d’envoi est invalide ou expiré.');
  }
  const upload = await context.env.DB.prepare(
    `SELECT story_id, user_id, media_key, content_type, caption, duration_seconds,
            media_size, media_width, media_height, thumbnail_key, thumbnail_size, expires_at,
            status, uploaded_at
     FROM story_uploads WHERE story_id = ? LIMIT 1`,
  ).bind(storyId).first<StoryUpload>();
  if (!upload || upload.expires_at !== expiresAt || upload.expires_at <= Date.now()
    || !await verifyStoryUploadSignature(
      upload.story_id,
      upload.user_id,
      upload.media_key,
      upload.content_type,
      upload.expires_at,
      signature,
      context.env.JWT_SECRET,
    )) {
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien d’envoi est invalide ou expiré.');
  }
  const storyType = ALLOWED_MEDIA_TYPES[upload.content_type];
  if (!storyType) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Le format du média n’est pas accepté.');
  const maxBytes = storyType === 'photo' ? MAX_PHOTO_BYTES : MAX_VIDEO_BYTES;
  const contentLength = Number(context.req.header('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new ApiError(413, 'STORY_MEDIA_TOO_LARGE', `La story dépasse la limite de ${storyType === 'photo' ? '10' : '25'} Mo.`);
  }
  if (context.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== upload.content_type) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Le type MIME ne correspond pas au lien d’envoi.');
  }
  const body = await readLimitedBody(context.req.raw, maxBytes);
  if (body.byteLength !== upload.media_size) {
    throw new ApiError(400, 'INVALID_MEDIA_SIZE', 'La taille du média ne correspond pas aux informations annoncées.');
  }
  if (!storyMediaSignature(upload.content_type, body)) {
    throw new ApiError(415, 'INVALID_MEDIA_SIGNATURE', 'Le contenu ne correspond pas au type de média annoncé.');
  }
  if (upload.thumbnail_key) {
    if (!upload.thumbnail_size) throw new ApiError(409, 'STORY_THUMBNAIL_INCOMPLETE', 'La miniature vidéo n’a pas fini d’être envoyée.');
    const thumbnail = await context.env.STATUS_MEDIA.head(upload.thumbnail_key);
    if (!thumbnail || thumbnail.size !== upload.thumbnail_size) {
      throw new ApiError(409, 'STORY_THUMBNAIL_INCOMPLETE', 'La miniature vidéo est incomplète.');
    }
  }
  logActionDiagnostic(context.env, requestId, 'story-publish', 'upload-validation-finished', {
    storyType,
    bytes: body.byteLength,
  });
  await context.env.STATUS_MEDIA.put(upload.media_key, body, {
    httpMetadata: { contentType: upload.content_type, cacheControl: 'private, max-age=60' },
  });
  const stored = await context.env.STATUS_MEDIA.head(upload.media_key);
  if (!stored || stored.size !== body.byteLength
    || stored.httpMetadata?.contentType !== upload.content_type) {
    await context.env.STATUS_MEDIA.delete(upload.media_key);
    throw new ApiError(500, 'STORY_MEDIA_STORAGE_FAILED', 'Le serveur n’a pas pu vérifier le fichier. Réessaie de publier ta story.');
  }
  const uploadedAt = Date.now();
  const updated = await context.env.DB.prepare(
    `UPDATE story_uploads SET status = 'uploaded', uploaded_at = ?
     WHERE story_id = ? AND user_id = ? AND expires_at = ?`,
  ).bind(uploadedAt, storyId, upload.user_id, expiresAt).run();
  if (!updated.success || updated.meta.changes !== 1) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de confirmer l’envoi de la story.');
  }
  return context.body(null, 204);
});

storiesRoutes.delete('/upload/:storyId', async (context) => {
  const userId = context.get('authUserId');
  const storyId = context.req.param('storyId');
  const [upload, story] = await Promise.all([
    context.env.DB.prepare(
    `SELECT media_key, thumbnail_key FROM story_uploads
     WHERE story_id = ? AND user_id = ? LIMIT 1`,
    ).bind(storyId, userId).first<{ media_key: string; thumbnail_key: string | null }>(),
    context.env.DB.prepare(
      `SELECT media_key, thumbnail_key FROM stories
       WHERE id = ? AND user_id = ? AND status = 'ready' LIMIT 1`,
    ).bind(storyId, userId).first<{ media_key: string | null; thumbnail_key: string | null }>(),
  ]);
  if (!upload && !story) return context.json({ data: { storyId, deleted: true } });
  const statements = [
    ...(upload ? [context.env.DB.prepare(
      'DELETE FROM story_uploads WHERE story_id = ? AND user_id = ?',
    ).bind(storyId, userId)] : []),
    ...(story ? [context.env.DB.prepare(
      `DELETE FROM stories WHERE id = ? AND user_id = ? AND status = 'ready'`,
    ).bind(storyId, userId)] : []),
  ];
  const deleted = await context.env.DB.batch(statements);
  if (deleted.some((result) => !result.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’annuler cet envoi de story.');
  }
  const mediaKeys = new Set([
    ...(upload ? [upload.media_key, ...(upload.thumbnail_key ? [upload.thumbnail_key] : [])] : []),
    ...(story?.media_key ? [story.media_key, ...(story.thumbnail_key ? [story.thumbnail_key] : [])] : []),
  ]);
  if (mediaKeys.size > 0) await context.env.STATUS_MEDIA.delete([...mediaKeys]);
  if (story) await publishStoryFeedChanged(context.env, userId);
  return context.json({ data: { storyId, deleted: true } });
});

storiesRoutes.post('/:storyId/finalize', async (context) => {
  const requestId = context.get('requestId');
  const userId = context.get('authUserId');
  const storyId = context.req.param('storyId');
  const existing = await context.env.DB.prepare(
    `SELECT s.id, s.user_id, u.display_name, u.is_verified, u.avatar_url,
            s.type, s.body, s.caption, s.media_key, s.content_type, s.media_size,
            s.media_width, s.media_height, s.thumbnail_key, s.thumbnail_size,
            s.background_color, s.pattern, s.font, s.duration_seconds,
            s.created_at, s.expires_at
     FROM stories AS s JOIN users AS u ON u.id = s.user_id
     WHERE s.id = ? AND s.user_id = ? AND s.status = 'ready' LIMIT 1`,
  ).bind(storyId, userId).first<StoryRecord>();
  if (existing) {
    return context.json({ data: { story: await createStoryResponse(context, existing) } });
  }

  const upload = await context.env.DB.prepare(
    `SELECT story_id, user_id, media_key, content_type, caption, duration_seconds,
            media_size, media_width, media_height, thumbnail_key, thumbnail_size,
            expires_at, status, uploaded_at
     FROM story_uploads WHERE story_id = ? AND user_id = ? LIMIT 1`,
  ).bind(storyId, userId).first<StoryUpload>();
  if (!upload) throw new ApiError(404, 'STORY_UPLOAD_NOT_FOUND', 'Cet envoi de story est introuvable.');
  if (upload.status !== 'uploaded' || upload.uploaded_at === null) {
    throw new ApiError(409, 'STORY_UPLOAD_INCOMPLETE', 'Le média n’a pas fini d’être envoyé.');
  }

  const mediaObject = await context.env.STATUS_MEDIA.head(upload.media_key);
  if (!mediaObject || mediaObject.size !== upload.media_size
    || mediaObject.httpMetadata?.contentType !== upload.content_type) {
    throw new ApiError(409, 'STORY_MEDIA_NOT_VERIFIED', 'Le fichier envoyé ne correspond pas aux informations attendues.');
  }
  if (upload.thumbnail_key) {
    const thumbnail = await context.env.STATUS_MEDIA.head(upload.thumbnail_key);
    if (!thumbnail || thumbnail.size !== upload.thumbnail_size
      || thumbnail.httpMetadata?.contentType !== 'image/jpeg') {
      throw new ApiError(409, 'STORY_THUMBNAIL_INCOMPLETE', 'La miniature vidéo n’a pas pu être vérifiée.');
    }
  }

  const author = await context.env.DB.prepare(
    'SELECT display_name, is_verified, avatar_url FROM users WHERE id = ? LIMIT 1',
  ).bind(userId).first<{ display_name: string; is_verified: number; avatar_url: string | null }>();
  if (!author) throw new ApiError(404, 'USER_NOT_FOUND', 'Ce compte est introuvable.');
  const type = ALLOWED_MEDIA_TYPES[upload.content_type];
  if (!type) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Le format du média n’est pas accepté.');
  const publishedAt = new Date().toISOString();
  const expiresAt = new Date(Date.parse(publishedAt) + STORY_LIFETIME_MS).toISOString();
  const record = {
    id: storyId,
    user_id: userId,
    display_name: author.display_name,
    is_verified: author.is_verified,
    avatar_url: author.avatar_url,
    type,
    body: null,
    caption: upload.caption || null,
    media_key: upload.media_key,
    content_type: upload.content_type,
    media_size: upload.media_size,
    media_width: upload.media_width,
    media_height: upload.media_height,
    thumbnail_key: upload.thumbnail_key,
    thumbnail_size: upload.thumbnail_size,
    background_color: null,
    pattern: null,
    font: null,
    duration_seconds: upload.duration_seconds,
    created_at: publishedAt,
    expires_at: expiresAt,
    viewed: 0,
    view_count: 0,
  } satisfies StoryRecord;
  const results = await context.env.DB.batch([
    context.env.DB.prepare(
      `INSERT INTO stories (
         id, user_id, type, caption, media_key, content_type, duration_seconds,
         media_size, media_width, media_height, thumbnail_key, thumbnail_size,
         created_at, published_at, expires_at, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready')`,
    ).bind(
      storyId, userId, type, upload.caption || null, upload.media_key, upload.content_type,
      upload.duration_seconds, upload.media_size, upload.media_width, upload.media_height,
      upload.thumbnail_key, upload.thumbnail_size, publishedAt, publishedAt, expiresAt,
    ),
    context.env.DB.prepare(
      'DELETE FROM story_uploads WHERE story_id = ? AND user_id = ? AND status = ?',
    ).bind(storyId, userId, 'uploaded'),
  ]);
  if (results.some((result) => !result.success)) {
    const persisted = await context.env.DB.prepare(
      `SELECT 1 AS committed FROM stories
       WHERE id = ? AND user_id = ? AND media_key = ? AND status = 'ready' LIMIT 1`,
    ).bind(storyId, userId, upload.media_key).first();
    if (!persisted) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de finaliser cette story.');
  }
  logActionDiagnostic(context.env, requestId, 'story-publish', 'd1-write-committed', {
    storyType: type,
    publishedAt,
  });
  scheduleStoryFeedChanged(
    (promise) => context.executionCtx.waitUntil(promise),
    context.env,
    userId,
    requestId,
  );
  return context.json({ data: { story: await createStoryResponse(context, record) } }, 201);
});

storiesRoutes.get('/:storyId/views', async (context) => {
  const userId = context.get('authUserId');
  const storyId = context.req.param('storyId');
  const result = await context.env.DB.prepare(
    `SELECT s.id, sv.viewed_at, u.id AS viewer_id, u.display_name, u.is_verified, u.avatar_url
     FROM stories AS s
     LEFT JOIN story_views AS sv ON sv.story_id = s.id
     LEFT JOIN users AS u ON u.id = sv.user_id
     WHERE s.id = ? AND s.user_id = ? AND s.status = 'ready'
     ORDER BY sv.viewed_at DESC`,
  ).bind(storyId, userId).all<{ id: string; viewed_at: string | null; viewer_id: string | null; display_name: string | null; is_verified: number | null; avatar_url: string | null }>();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les vues de la story.');
  if (result.results.length === 0) throw new ApiError(404, 'STORY_NOT_FOUND', 'Cette story est introuvable.');
  const viewers = result.results.filter((row) => row.viewer_id !== null).map((row) => ({
    id: row.viewer_id,
    displayName: row.display_name,
    isVerified: row.is_verified === 1,
    avatarUrl: row.avatar_url,
    viewedAt: row.viewed_at,
  }));
  return context.json({ data: { storyId, count: viewers.length, viewers } });
});

storiesRoutes.post('/:storyId/view', async (context) => {
  const userId = context.get('authUserId');
  const storyId = context.req.param('storyId');
  const allowed = await findVisibleStory(context.env, storyId, userId);
  if (!allowed) {
    return context.json({ data: { storyId, viewed: true, newlyViewed: false } });
  }
  const result = await context.env.DB.prepare(
    'INSERT OR IGNORE INTO story_views (story_id, user_id) VALUES (?, ?)',
  ).bind(storyId, userId).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de marquer la story comme vue.');
  if (result.meta.changes === 1 && allowed.user_id !== userId) {
    scheduleStoryFeedChanged(
      (promise) => context.executionCtx.waitUntil(promise),
      context.env,
      allowed.user_id,
    );
  }
  return context.json({ data: { storyId, viewed: true, newlyViewed: result.meta.changes === 1 } });
});

storiesRoutes.delete('/:storyId', async (context) => {
  const userId = context.get('authUserId');
  const storyId = context.req.param('storyId');
  const story = await context.env.DB.prepare(
    'SELECT media_key, thumbnail_key FROM stories WHERE id = ? AND user_id = ? LIMIT 1',
  ).bind(storyId, userId).first<{ media_key: string | null; thumbnail_key: string | null }>();
  if (!story) return context.json({ data: { storyId, deleted: true } });
  const deleted = await context.env.DB.batch([
    ...(story.media_key ? [context.env.DB.prepare(
      'INSERT INTO media_cleanup (media_key, thumb_key) VALUES (?, ?)',
    ).bind(story.media_key, story.thumbnail_key)] : []),
    context.env.DB.prepare('DELETE FROM stories WHERE id = ? AND user_id = ?').bind(storyId, userId),
  ]);
  if (deleted.some((result) => !result.success) || deleted.at(-1)?.meta.changes !== 1) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de supprimer cette story.');
  }
  if (story.media_key) {
    const mediaKeys = [story.media_key, ...(story.thumbnail_key ? [story.thumbnail_key] : [])];
    context.executionCtx.waitUntil(context.env.STATUS_MEDIA.delete(mediaKeys).catch((error: unknown) => {
      console.error('Story media cleanup failed; deletion remains queued for retry.', {
        keys: mediaKeys,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }));
  }
  await publishStoryFeedChanged(context.env, userId);
  return context.json({ data: { storyId, deleted: true } });
});

storiesRoutes.get('/:storyId/media', async (context) => {
  const storyId = context.req.param('storyId');
  const thumbnailOnly = context.req.query('thumbnail') === '1';
  const expires = Number(context.req.query('expires'));
  const signature = context.req.query('signature') ?? '';
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expires) || expires <= now || expires > now + STORY_MEDIA_URL_MAX_LIFETIME_SECONDS
    || !await verifyStatusMediaSignature(storyId, expires, signature, context.env.JWT_SECRET)) {
    throw new ApiError(401, 'INVALID_MEDIA_URL', 'Le lien du média est invalide ou expiré.');
  }
  const story = await context.env.DB.prepare(
    `SELECT media_key, content_type, thumbnail_key FROM stories
     WHERE id = ? AND media_key IS NOT NULL
       AND status = 'ready'
       AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     LIMIT 1`,
  ).bind(storyId).first<{ media_key: string; content_type: string; thumbnail_key: string | null }>();
  if (!story) throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Le média est introuvable ou a expiré.');
  const mediaKey = thumbnailOnly ? story.thumbnail_key : story.media_key;
  if (!mediaKey) throw new ApiError(404, 'MEDIA_NOT_FOUND', 'La miniature est introuvable.');

  const rangeHeader = thumbnailOnly ? null : context.req.header('Range');
  let range: { offset: number; length: number } | undefined;
  let contentRange: string | undefined;
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!match || (!match[1] && !match[2])) return new Response(null, { status: 416 });
    const head = await context.env.STATUS_MEDIA.head(mediaKey);
    if (!head) throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Le média est introuvable ou a expiré.');
    const size = head.size;
    const suffixLength = match[1] ? null : Number(match[2]);
    const start = suffixLength === null ? Number(match[1]) : Math.max(0, size - suffixLength);
    const end = suffixLength !== null ? size - 1 : match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }
    range = { offset: start, length: end - start + 1 };
    contentRange = `bytes ${start}-${end}/${size}`;
  }
  const object = await context.env.STATUS_MEDIA.get(mediaKey, range ? { range } : undefined);
  if (!object) throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Le média est introuvable ou a expiré.');
  return new Response(object.body, {
    status: range ? 206 : 200,
    headers: {
      'Content-Type': thumbnailOnly ? 'image/jpeg' : object.httpMetadata?.contentType ?? story.content_type,
      'Content-Length': String(range?.length ?? object.size),
      'Cache-Control': 'private, max-age=60',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
      ...(contentRange ? { 'Content-Range': contentRange } : {}),
    },
  });
});

async function readLimitedBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  const reader = request.body?.getReader();
  if (!reader) throw new ApiError(400, 'EMPTY_STORY_MEDIA', 'Le média envoyé est vide.');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new ApiError(413, 'STORY_MEDIA_TOO_LARGE', 'Le média dépasse la limite autorisée.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (size === 0) throw new ApiError(400, 'EMPTY_STORY_MEDIA', 'Le média envoyé est vide.');
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function purgeExpiredStories(env: WorkerBindings): Promise<void> {
  const expired = await env.DB.prepare(
    `SELECT id, user_id, media_key, thumbnail_key FROM stories
     WHERE status = 'ready' AND expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     ORDER BY expires_at LIMIT 100`,
  ).all<{ id: string; user_id: string; media_key: string | null; thumbnail_key: string | null }>();
  if (!expired.success) throw new Error('Impossible de charger les stories expirées.');
  if (expired.results.length) {
    const ids = expired.results.map((story) => story.id);
    const placeholders = ids.map(() => '?').join(', ');
    const deleted = await env.DB.batch([
      ...expired.results.flatMap((story) => story.media_key ? [env.DB.prepare(
        'INSERT INTO media_cleanup (media_key, thumb_key) VALUES (?, ?)',
      ).bind(story.media_key, story.thumbnail_key)] : []),
      env.DB.prepare(`DELETE FROM stories WHERE id IN (${placeholders})`).bind(...ids),
    ]);
    if (deleted.some((result) => !result.success)) throw new Error('Impossible de supprimer les stories expirées.');
    await Promise.all([...new Set(expired.results.map((story) => story.user_id))]
      .filter(Boolean)
      .map((userId) => publishStoryFeedChanged(env, userId)));
  }
  const staleUploads = await env.DB.prepare(
    `SELECT upload.story_id, upload.media_key, upload.thumbnail_key
     FROM story_uploads AS upload
     WHERE upload.expires_at <= ?
       AND NOT EXISTS (
         SELECT 1 FROM stories AS story
         WHERE story.id = upload.story_id AND story.status = 'ready'
       )
     ORDER BY upload.expires_at LIMIT 100`,
  ).bind(Date.now() - 24 * 60 * 60 * 1000).all<{
    story_id: string;
    media_key: string;
    thumbnail_key: string | null;
  }>();
  if (!staleUploads.success) throw new Error('Impossible de charger les envois de stories expirés.');
  if (staleUploads.results.length > 0) {
    const ids = staleUploads.results.map((upload) => upload.story_id);
    const placeholders = ids.map(() => '?').join(', ');
    const deleted = await env.DB.prepare(
      `DELETE FROM story_uploads
       WHERE story_id IN (${placeholders})
         AND NOT EXISTS (
           SELECT 1 FROM stories AS story
           WHERE story.id = story_uploads.story_id AND story.status = 'ready'
         )`,
    ).bind(...ids).run();
    if (!deleted.success) throw new Error('Impossible de supprimer les envois de stories expirés.');
    const removed = staleUploads.results.flatMap((upload) => [
      upload.media_key,
      ...(upload.thumbnail_key ? [upload.thumbnail_key] : []),
    ]);
    if (removed.length > 0) await env.STATUS_MEDIA.delete(removed);
  }
}

export default storiesRoutes;
