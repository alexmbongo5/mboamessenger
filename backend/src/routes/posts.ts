import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables, WorkerBindings } from '../env';
import { ApiError } from '../errors';
import { hasBlockRelation } from '../lib/blocks';
import { sendPostActivityPushNotification } from '../lib/push-notifications';
import { requireAuthentication } from './auth';
import { recordPostReport } from './reports';

const MiB = 1024 * 1024;
const MAX_IMAGE_BYTES = 16 * MiB;
const MAX_VIDEO_BYTES = 100 * MiB;
const MAX_VIDEO_SECONDS = 180;
const UPLOAD_LIFETIME_MS = 15 * 60 * 1000;
const MAX_ORPHAN_SCAN = 2_000;
const MAX_ORPHAN_DELETIONS = 100;
const ORPHAN_MEDIA_GRACE_MS = 24 * 60 * 60 * 1000;
const feedLimitSchema = z.coerce.number().int().min(1).max(30).default(20);
const uploadSchema = z.object({
  type: z.enum(['image', 'video']),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime', 'video/webm']),
  size: z.number().int().positive(),
  width: z.number().int().positive().max(20_000),
  height: z.number().int().positive().max(20_000),
  durationSeconds: z.number().int().min(1).max(MAX_VIDEO_SECONDS).optional(),
}).strict().superRefine((input, ctx) => {
  if ((input.type === 'image') !== input.mimeType.startsWith('image/')) {
    ctx.addIssue({ code: 'custom', message: 'Le type MIME ne correspond pas au média.' });
  }
  if (input.size > (input.type === 'image' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES)) {
    ctx.addIssue({ code: 'custom', message: 'Le fichier dépasse la limite autorisée.' });
  }
  if (input.type === 'video' && input.durationSeconds === undefined) {
    ctx.addIssue({ code: 'custom', message: 'La durée de la vidéo est requise.' });
  }
  if (input.type === 'image' && input.durationSeconds !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'Une image ne peut pas avoir de durée.' });
  }
});
const createPostSchema = z.object({
  body: z.string().trim().max(5000).default(''),
  caption: z.string().trim().max(300).default(''),
  mediaId: z.string().uuid().nullable().default(null),
  originalPostId: z.string().uuid().nullable().optional().default(null),
  idempotencyKey: z.string().uuid(),
}).strict();
const commentSchema = z.object({
  body: z.string().trim().min(1).max(2000),
  idempotencyKey: z.string().uuid(),
}).strict();
const postDeletionSchema = z.object({ idempotencyKey: z.string().uuid() }).strict();
const postShareSchema = z.object({
  comment: z.string().trim().max(5000).default(''),
  idempotencyKey: z.string().uuid(),
}).strict();
const reportSchema = z.object({
  reason: z.string().trim().min(1).max(500),
  platform: z.enum(['android', 'ios', 'web']).default('web'),
  appVersion: z.string().trim().max(50).default(''),
}).strict();

type PostRecord = {
  id: string;
  author_id: string;
  body: string | null;
  caption: string | null;
  original_post_id: string | null;
  share_count: number;
  created_at: string;
  updated_at: string;
  display_name: string;
  username: string;
  avatar_url: string | null;
  is_verified: number;
  is_official: number;
  like_count: number;
  comment_count: number;
  is_liked: number;
};
type MediaRecord = {
  id: string;
  post_id: string;
  media_type: 'image' | 'video';
  media_key: string;
  thumbnail_key: string | null;
  mime_type: string;
  size: number;
  width: number;
  height: number;
  duration_seconds: number | null;
};

const postsRoutes = new Hono<{ Bindings: WorkerBindings; Variables: AuthVariables }>();

async function readJson<Schema extends z.ZodType>(context: {
  req: { json: () => Promise<unknown> };
}, schema: Schema): Promise<z.output<Schema>> {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, 'INVALID_JSON', 'Le corps de la requête est invalide.');
    throw error;
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiError(400, 'INVALID_REQUEST', 'Vérifie les informations envoyées.');
  return parsed.data;
}

function parseCursor(value: string | undefined): { createdAt: string; id: string } | null {
  if (!value) return null;
  const separator = value.indexOf('|');
  if (separator <= 0 || separator === value.length - 1 || value.length > 180) {
    throw new ApiError(400, 'INVALID_CURSOR', 'Le curseur du fil est invalide.');
  }
  const createdAt = value.slice(0, separator);
  const id = value.slice(separator + 1);
  if (!Number.isFinite(Date.parse(createdAt)) || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    throw new ApiError(400, 'INVALID_CURSOR', 'Le curseur du fil est invalide.');
  }
  return { createdAt, id };
}

const postSelect = `
  SELECT p.id, p.author_id, p.body, p.caption, p.original_post_id, p.share_count,
         p.created_at, p.updated_at,
         u.display_name, u.username, u.avatar_url, u.is_verified,
         CASE WHEN u.username = 'mboa.messenger' AND u.role = 'admin' THEN 1 ELSE 0 END AS is_official,
         (SELECT COUNT(*) FROM post_likes AS l JOIN users AS lu ON lu.id = l.user_id
          WHERE l.post_id = p.id AND lu.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM blocks AS b
              WHERE (b.blocker_id = ? AND b.blocked_id = l.user_id)
                 OR (b.blocked_id = ? AND b.blocker_id = l.user_id))) AS like_count,
         (SELECT COUNT(*) FROM post_comments AS c JOIN users AS cu ON cu.id = c.author_id
          WHERE c.post_id = p.id AND cu.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM blocks AS b
              WHERE (b.blocker_id = ? AND b.blocked_id = c.author_id)
                 OR (b.blocked_id = ? AND b.blocker_id = c.author_id))) AS comment_count,
         EXISTS (SELECT 1 FROM post_likes AS mine WHERE mine.post_id = p.id AND mine.user_id = ?) AS is_liked
  FROM posts AS p JOIN users AS u ON u.id = p.author_id
  WHERE p.deleted_at IS NULL AND u.deleted_at IS NULL
    AND (u.username = 'mboa.messenger' AND u.role = 'admin' OR NOT EXISTS (
      SELECT 1 FROM blocks AS b
      WHERE (b.blocker_id = ? AND b.blocked_id = p.author_id)
         OR (b.blocked_id = ? AND b.blocker_id = p.author_id)
    ))`;

async function getVisiblePost(
  env: WorkerBindings,
  postId: string,
  viewerId: string,
): Promise<PostRecord | null> {
  return env.DB.prepare(`${postSelect} AND p.id = ? LIMIT 1`)
    .bind(viewerId, viewerId, viewerId, viewerId, viewerId, viewerId, viewerId, postId)
    .first<PostRecord>();
}

async function postResponses(
  env: WorkerBindings,
  requestUrl: string,
  viewerId: string,
  posts: PostRecord[],
) {
  if (!posts.length) return [];
  const originalIds = [...new Set(posts
    .map((post) => post.original_post_id)
    .filter((id): id is string => Boolean(id)))];
  const originalsById = new Map<string, any>();
  if (originalIds.length) {
    const placeholders = originalIds.map(() => '?').join(', ');
    const originalResult = await env.DB.prepare(
      `${postSelect} AND p.id IN (${placeholders})`,
    ).bind(
      viewerId, viewerId, viewerId, viewerId, viewerId, viewerId, viewerId,
      ...originalIds,
    ).all<PostRecord>();
    if (!originalResult.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les publications originales.');
    const originalResponses = await postResponses(env, requestUrl, viewerId, originalResult.results);
    for (const original of originalResponses) originalsById.set(original.id, original);
  }
  const placeholders = posts.map(() => '?').join(', ');
  const mediaResult = await env.DB.prepare(
    `SELECT id, post_id, media_type, media_key, thumbnail_key, mime_type,
            size, width, height, duration_seconds
     FROM post_media WHERE post_id IN (${placeholders}) ORDER BY post_id, id`,
  ).bind(...posts.map((post) => post.id)).all<MediaRecord>();
  if (!mediaResult.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les médias des publications.');
  const mediaByPost = new Map<string, MediaRecord[]>();
  for (const media of mediaResult.results) {
    const records = mediaByPost.get(media.post_id) ?? [];
    records.push(media);
    mediaByPost.set(media.post_id, records);
  }
  return posts.map((post) => ({
    id: post.id,
    authorId: post.author_id,
    displayName: post.display_name,
    username: post.username,
    avatarUrl: post.avatar_url,
    isVerified: post.is_verified === 1,
    isOfficial: post.is_official === 1,
    body: post.body,
    caption: post.caption,
    createdAt: post.created_at,
    updatedAt: post.updated_at,
    likeCount: post.like_count,
    commentCount: post.comment_count,
    shareCount: post.share_count,
    originalPostId: post.original_post_id,
    originalPost: post.original_post_id ? originalsById.get(post.original_post_id) ?? null : null,
    isLiked: post.is_liked === 1,
    media: (mediaByPost.get(post.id) ?? []).map((media) => ({
      id: media.id,
      type: media.media_type,
      mimeType: media.mime_type,
      size: media.size,
      width: media.width,
      height: media.height,
      durationSeconds: media.duration_seconds,
      url: new URL(`/api/posts/media/${encodeURIComponent(media.id)}`, requestUrl).toString(),
      thumbnailUrl: media.thumbnail_key
        ? new URL(`/api/posts/media/${encodeURIComponent(media.id)}?thumbnail=1`, requestUrl).toString()
        : null,
    })),
  }));
}

async function requireVisiblePost(env: WorkerBindings, postId: string, viewerId: string): Promise<PostRecord> {
  const post = await getVisiblePost(env, postId, viewerId);
  if (!post) throw new ApiError(404, 'POST_NOT_FOUND', 'Cette publication est introuvable.');
  return post;
}

function mediaSignature(type: string, mimeType: string, bytes: Uint8Array): boolean {
  if (type === 'image' && mimeType === 'image/jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (type === 'image' && mimeType === 'image/png') return bytes.slice(0, 8).join(',') === '137,80,78,71,13,10,26,10';
  if (type === 'image' && mimeType === 'image/webp') return String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP';
  if (type === 'video' && mimeType === 'video/webm') return bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  if (type === 'video' && (mimeType === 'video/mp4' || mimeType === 'video/quicktime')) {
    const brand = String.fromCharCode(...bytes.slice(4, 8));
    return brand === 'ftyp';
  }
  return false;
}

async function readPostMediaBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  const reader = request.body?.getReader();
  if (!reader) throw new ApiError(400, 'EMPTY_POST_MEDIA', 'Le média envoyé est vide.');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new ApiError(413, 'POST_MEDIA_TOO_LARGE', 'Le média dépasse la limite autorisée.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (size === 0) throw new ApiError(400, 'EMPTY_POST_MEDIA', 'Le média envoyé est vide.');
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

postsRoutes.get('/', requireAuthentication, async (context) => {
  const viewerId = context.get('authUserId');
  const limit = feedLimitSchema.safeParse(context.req.query('limit') ?? 20);
  if (!limit.success) throw new ApiError(400, 'INVALID_LIMIT', 'La page doit contenir de 1 à 30 publications.');
  const cursor = parseCursor(context.req.query('cursor'));
  const result = await context.env.DB.prepare(
    `${postSelect}
     AND (? IS NULL OR p.created_at < ? OR (p.created_at = ? AND p.id < ?))
     ORDER BY p.created_at DESC, p.id DESC LIMIT ?`,
  ).bind(
    viewerId, viewerId, viewerId, viewerId, viewerId, viewerId, viewerId,
    cursor?.createdAt ?? null, cursor?.createdAt ?? null, cursor?.createdAt ?? null,
    cursor?.id ?? '', limit.data + 1,
  ).all<PostRecord>();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger le fil.');
  const hasMore = result.results.length > limit.data;
  const page = result.results.slice(0, limit.data);
  const last = page.at(-1);
  return context.json({ data: {
    posts: await postResponses(context.env, context.req.url, viewerId, page),
    nextCursor: hasMore && last ? `${last.created_at}|${last.id}` : null,
  } });
});

postsRoutes.get('/media/:mediaId', async (context) => {
  const mediaId = context.req.param('mediaId');
  const thumbnail = context.req.query('thumbnail') === '1';
  const media = await context.env.DB.prepare(
    'SELECT media_key, thumbnail_key, mime_type FROM post_media WHERE id = ? LIMIT 1',
  ).bind(mediaId).first<{ media_key: string; thumbnail_key: string | null; mime_type: string }>();
  if (!media) throw new ApiError(404, 'POST_MEDIA_NOT_FOUND', 'Ce média est introuvable.');
  const key = thumbnail ? media.thumbnail_key : media.media_key;
  if (!key) throw new ApiError(404, 'POST_MEDIA_NOT_FOUND', 'La miniature est introuvable.');
  const rangeHeader = thumbnail ? null : context.req.header('Range');
  let range: { offset: number; length: number } | undefined;
  let contentRange: string | undefined;
  if (rangeHeader) {
    const head = await context.env.STATUS_MEDIA.head(key);
    if (!head) throw new ApiError(404, 'POST_MEDIA_NOT_FOUND', 'Ce média est introuvable.');
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!match || (!match[1] && !match[2])) {
      context.header('Content-Range', `bytes */${head.size}`);
      return context.body(null, 416);
    }
    const suffixLength = match[1] ? null : Number(match[2]);
    const start = suffixLength === null ? Number(match[1]) : Math.max(0, head.size - suffixLength);
    const end = suffixLength !== null
      ? head.size - 1
      : match[2] ? Math.min(Number(match[2]), head.size - 1) : head.size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= head.size) {
      context.header('Content-Range', `bytes */${head.size}`);
      return context.body(null, 416);
    }
    range = { offset: start, length: end - start + 1 };
    contentRange = `bytes ${start}-${end}/${head.size}`;
  }
  const object = await context.env.STATUS_MEDIA.get(key, range ? { range } : undefined);
  if (!object) throw new ApiError(404, 'POST_MEDIA_NOT_FOUND', 'Ce média est introuvable.');
  context.header('Content-Type', thumbnail ? 'image/jpeg' : media.mime_type);
  context.header('Cache-Control', 'public, max-age=31536000, immutable');
  context.header('X-Content-Type-Options', 'nosniff');
  context.header('Content-Length', String(range?.length ?? object.size));
  if (!thumbnail) context.header('Accept-Ranges', 'bytes');
  if (contentRange) context.header('Content-Range', contentRange);
  return context.body(object.body, range ? 206 : 200);
});

postsRoutes.post('/uploads', requireAuthentication, async (context) => {
  const input = await readJson(context, uploadSchema);
  const uploadId = crypto.randomUUID();
  const mediaKey = `posts/${crypto.randomUUID()}`;
  const thumbnailKey = input.type === 'video' ? `posts/${crypto.randomUUID()}.thumb.jpg` : null;
  const createdAt = new Date().toISOString();
  const expiresAt = Date.now() + UPLOAD_LIFETIME_MS;
  const result = await context.env.DB.prepare(
    `INSERT INTO post_media_uploads (
       id, owner_id, media_key, thumbnail_key, media_type, mime_type, size,
       width, height, duration_seconds, created_at, expires_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    uploadId, context.get('authUserId'), mediaKey, thumbnailKey, input.type, input.mimeType,
    input.size, input.width, input.height, input.durationSeconds ?? null, createdAt, expiresAt,
  ).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de préparer le média.');
  const uploadUrl = new URL(`/api/posts/uploads/${uploadId}`, context.req.url).toString();
  const thumbnailUrl = thumbnailKey ? new URL(`/api/posts/uploads/${uploadId}/thumbnail`, context.req.url).toString() : null;
  return context.json({ data: { mediaId: uploadId, uploadUrl, thumbnailUrl, expiresAt: new Date(expiresAt).toISOString() } }, 201);
});

postsRoutes.put('/uploads/:mediaId', requireAuthentication, async (context) => {
  const userId = context.get('authUserId');
  const uploadId = context.req.param('mediaId');
  const upload = await context.env.DB.prepare(
    `SELECT media_key, media_type, mime_type, size, expires_at
     FROM post_media_uploads WHERE id = ? AND owner_id = ? LIMIT 1`,
  ).bind(uploadId, userId).first<{ media_key: string; media_type: string; mime_type: string; size: number; expires_at: number }>();
  if (!upload || upload.expires_at <= Date.now()) throw new ApiError(404, 'UPLOAD_NOT_FOUND', 'Cette préparation d’envoi a expiré.');
  const contentType = context.req.header('Content-Type')?.split(';')[0].trim().toLowerCase();
  const contentLengthHeader = context.req.header('Content-Length');
  const contentLength = contentLengthHeader === undefined ? undefined : Number(contentLengthHeader);
  const maxBytes = upload.media_type === 'image' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
  if (contentType !== upload.mime_type || (contentLength !== undefined
    && (!Number.isSafeInteger(contentLength) || contentLength !== upload.size || contentLength > maxBytes))) {
    throw new ApiError(415, 'INVALID_UPLOAD', 'Le type ou la taille du fichier ne correspond pas à la préparation.');
  }
  const bytes = await readPostMediaBody(context.req.raw, maxBytes);
  if (bytes.byteLength !== upload.size || !mediaSignature(upload.media_type, upload.mime_type, bytes)) {
    throw new ApiError(415, 'INVALID_MEDIA_SIGNATURE', 'Le contenu du fichier ne correspond pas à son type annoncé.');
  }
  await context.env.STATUS_MEDIA.put(upload.media_key, bytes, {
    httpMetadata: { contentType: upload.mime_type, cacheControl: 'public, max-age=31536000, immutable' },
  });
  const stored = await context.env.STATUS_MEDIA.head(upload.media_key);
  if (!stored || stored.size !== bytes.byteLength) {
    await context.env.STATUS_MEDIA.delete(upload.media_key);
    throw new ApiError(500, 'POST_MEDIA_STORAGE_FAILED', 'Le serveur n’a pas pu vérifier le fichier envoyé.');
  }
  const result = await context.env.DB.prepare(
    'UPDATE post_media_uploads SET uploaded_at = ? WHERE id = ? AND owner_id = ?',
  ).bind(new Date().toISOString(), uploadId, userId).run();
  if (!result.success || result.meta.changes !== 1) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de confirmer le média envoyé.');
  return context.body(null, 204);
});

postsRoutes.put('/uploads/:mediaId/thumbnail', requireAuthentication, async (context) => {
  const userId = context.get('authUserId');
  const uploadId = context.req.param('mediaId');
  const upload = await context.env.DB.prepare(
    `SELECT thumbnail_key, expires_at FROM post_media_uploads
     WHERE id = ? AND owner_id = ? AND media_type = 'video' LIMIT 1`,
  ).bind(uploadId, userId).first<{ thumbnail_key: string | null; expires_at: number }>();
  if (!upload?.thumbnail_key || upload.expires_at <= Date.now()) throw new ApiError(404, 'UPLOAD_NOT_FOUND', 'Cette miniature ne peut plus être envoyée.');
  const contentLengthHeader = context.req.header('Content-Length');
  const contentLength = contentLengthHeader === undefined ? undefined : Number(contentLengthHeader);
  const contentType = context.req.header('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'image/jpeg' || (contentLength !== undefined
    && (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > MiB))) {
    throw new ApiError(415, 'INVALID_THUMBNAIL', 'La miniature doit être un JPEG de 1 Mo maximum.');
  }
  const bytes = await readPostMediaBody(context.req.raw, MiB);
  if ((contentLength !== undefined && bytes.byteLength !== contentLength)
    || !mediaSignature('image', 'image/jpeg', bytes)) {
    throw new ApiError(415, 'INVALID_THUMBNAIL', 'La miniature JPEG est invalide.');
  }
  await context.env.STATUS_MEDIA.put(upload.thumbnail_key, bytes, {
    httpMetadata: { contentType: 'image/jpeg', cacheControl: 'public, max-age=31536000, immutable' },
  });
  const stored = await context.env.STATUS_MEDIA.head(upload.thumbnail_key);
  if (!stored || stored.size !== bytes.byteLength) {
    await context.env.STATUS_MEDIA.delete(upload.thumbnail_key);
    throw new ApiError(500, 'POST_MEDIA_STORAGE_FAILED', 'Le serveur n’a pas pu vérifier la miniature envoyée.');
  }
  const updated = await context.env.DB.prepare(
    'UPDATE post_media_uploads SET thumbnail_size = ? WHERE id = ? AND owner_id = ?',
  ).bind(bytes.byteLength, uploadId, userId).run();
  if (!updated.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de confirmer la miniature.');
  return context.body(null, 204);
});

postsRoutes.post('/', requireAuthentication, async (context) => {
  const authorId = context.get('authUserId');
  const input = await readJson(context, createPostSchema);
  const existing = await context.env.DB.prepare(
    `${postSelect} AND p.author_id = ? AND p.idempotency_key = ? LIMIT 1`,
  ).bind(authorId, authorId, authorId, authorId, authorId, authorId, authorId, authorId, input.idempotencyKey).first<PostRecord>();
  if (existing) {
    return context.json({ data: { post: (await postResponses(context.env, context.req.url, authorId, [existing]))[0] } });
  }
  if (!input.body && !input.caption && !input.mediaId && !input.originalPostId) {
    throw new ApiError(400, 'EMPTY_POST', 'Ajoute un texte ou un média avant de publier.');
  }
  if (input.originalPostId) {
    if (input.mediaId) throw new ApiError(400, 'INVALID_REPOST', 'Un repost ne peut pas contenir de nouveau média.');
    const original = await requireVisiblePost(context.env, input.originalPostId, authorId);
    if (original.original_post_id) {
      // Reposting a repost always points to the root publication.
      input.originalPostId = original.original_post_id;
    }
  }
  let upload: {
    id: string; media_key: string; thumbnail_key: string | null; media_type: 'image' | 'video';
    mime_type: string; size: number; width: number; height: number; duration_seconds: number | null;
    thumbnail_size: number | null; uploaded_at: string | null;
  } | null = null;
  if (input.mediaId) {
    upload = await context.env.DB.prepare(
      `SELECT id, media_key, thumbnail_key, media_type, mime_type, size, width, height,
              duration_seconds, thumbnail_size, uploaded_at
       FROM post_media_uploads WHERE id = ? AND owner_id = ? AND expires_at > ? LIMIT 1`,
    ).bind(input.mediaId, authorId, Date.now()).first<{
      id: string; media_key: string; thumbnail_key: string | null; media_type: 'image' | 'video';
      mime_type: string; size: number; width: number; height: number; duration_seconds: number | null;
      thumbnail_size: number | null; uploaded_at: string | null;
    }>();
    if (!upload || !upload.uploaded_at || (upload.media_type === 'video' && !upload.thumbnail_size)) {
      throw new ApiError(409, 'MEDIA_UPLOAD_INCOMPLETE', 'Le média ou sa miniature n’a pas fini d’être envoyé.');
    }
    const stored = await context.env.STATUS_MEDIA.head(upload.media_key);
    if (!stored || stored.size !== upload.size) throw new ApiError(409, 'MEDIA_UPLOAD_INCOMPLETE', 'Le média envoyé est incomplet.');
    if (upload.thumbnail_key) {
      const thumbnail = await context.env.STATUS_MEDIA.head(upload.thumbnail_key);
      if (!thumbnail || thumbnail.size !== upload.thumbnail_size) throw new ApiError(409, 'MEDIA_UPLOAD_INCOMPLETE', 'La miniature vidéo est incomplète.');
    }
  }
  const postId = input.idempotencyKey;
  const mediaId = upload ? crypto.randomUUID() : null;
  const createdAt = new Date().toISOString();
  const statements = [
    context.env.DB.prepare(
      `INSERT INTO posts (id, author_id, body, caption, original_post_id, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(postId, authorId, input.body || null, input.caption || null,
      input.originalPostId, input.idempotencyKey, createdAt, createdAt),
    ...(upload && mediaId ? [
      context.env.DB.prepare(
        `INSERT INTO post_media (id, post_id, media_type, media_key, thumbnail_key, mime_type,
                                 size, width, height, duration_seconds, created_at)
         SELECT ?, ?, media_type, media_key, thumbnail_key, mime_type, size, width, height,
                duration_seconds, ? FROM post_media_uploads
         WHERE id = ? AND owner_id = ? AND uploaded_at IS NOT NULL`,
      ).bind(mediaId, postId, createdAt, upload.id, authorId),
      context.env.DB.prepare('DELETE FROM post_media_uploads WHERE id = ? AND owner_id = ?').bind(upload.id, authorId),
    ] : []),
  ];
  const saved = await context.env.DB.batch(statements);
  if (saved.some((result) => !result.success)) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer la publication.');
  const post = await getVisiblePost(context.env, postId, authorId);
  if (!post) throw new ApiError(500, 'DATABASE_ERROR', 'La publication enregistrée est introuvable.');
  return context.json({ data: { post: (await postResponses(context.env, context.req.url, authorId, [post]))[0] } }, 201);
});

postsRoutes.get('/:id', requireAuthentication, async (context) => {
  const viewerId = context.get('authUserId');
  const post = await requireVisiblePost(context.env, context.req.param('id'), viewerId);
  return context.json({ data: { post: (await postResponses(context.env, context.req.url, viewerId, [post]))[0] } });
});

postsRoutes.post('/:id/share', requireAuthentication, async (context) => {
  const userId = context.get('authUserId');
  const targetId = context.req.param('id');
  const input = await readJson(context, postShareSchema);
  const target = await requireVisiblePost(context.env, targetId, userId);
  const originalId = target.original_post_id ?? target.id;
  const original = await requireVisiblePost(context.env, originalId, userId);

  const now = Date.now();
  const rate = await context.env.DB.prepare(
    `INSERT INTO post_share_rate_limits (user_id, window_started_at, request_count)
     VALUES (?, ?, 1)
     ON CONFLICT(user_id) DO UPDATE SET
       window_started_at = CASE
         WHEN post_share_rate_limits.window_started_at <= ? THEN excluded.window_started_at
         ELSE post_share_rate_limits.window_started_at
       END,
       request_count = CASE
         WHEN post_share_rate_limits.window_started_at <= ? THEN 1
         ELSE post_share_rate_limits.request_count + 1
       END
     WHERE post_share_rate_limits.window_started_at <= ?
        OR post_share_rate_limits.request_count < 20`,
  ).bind(userId, now, now - 60_000, now - 60_000, now - 60_000).run();
  if (!rate.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier la limite de partage.');
  if (rate.meta.changes !== 1) throw new ApiError(429, 'POST_SHARE_RATE_LIMITED', 'Tu partage trop vite. Réessaie dans une minute.');

  const existing = await context.env.DB.prepare(
    `SELECT repost_post_id AS post_id FROM post_repost_shares
     WHERE shared_by = ? AND idempotency_key = ? LIMIT 1`,
  ).bind(userId, input.idempotencyKey).first<{ post_id: string }>();
  if (existing) {
    const repost = await getVisiblePost(context.env, existing.post_id, userId);
    if (repost) return context.json({ data: { post: (await postResponses(context.env, context.req.url, userId, [repost]))[0] } }, 200);
  }

  const createdAt = new Date().toISOString();
  const repostId = input.idempotencyKey;
  const saved = await context.env.DB.batch([
    context.env.DB.prepare(
      `INSERT INTO posts (id, author_id, body, caption, original_post_id, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?)`,
    ).bind(repostId, userId, input.comment || null, originalId, input.idempotencyKey, createdAt, createdAt),
    context.env.DB.prepare(
      `INSERT INTO post_repost_shares (id, original_post_id, repost_post_id, shared_by, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(crypto.randomUUID(), originalId, repostId, userId, input.idempotencyKey, createdAt),
    context.env.DB.prepare(
      'UPDATE posts SET share_count = share_count + 1, updated_at = ? WHERE id = ?',
    ).bind(createdAt, originalId),
  ]);
  if (saved.some((result) => !result.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer le repost.');
  }

  if (original.author_id !== userId) {
    const notification = await context.env.DB.prepare(
      `INSERT INTO post_notifications (id, recipient_id, actor_id, post_id, notification_type, created_at)
       SELECT ?, ?, ?, ?, 'share', ? WHERE NOT EXISTS (
         SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?)
           OR (blocker_id = ? AND blocked_id = ?)
       )`,
    ).bind(
      crypto.randomUUID(), original.author_id, userId, originalId, createdAt,
      original.author_id, userId, userId, original.author_id,
    ).run();
    if (!notification.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer la notification.');
    context.executionCtx.waitUntil(sendPostActivityPushNotification(context.env, {
      recipientId: original.author_id,
      actorId: userId,
      postId: originalId,
      kind: 'share',
    }).catch((error: unknown) => console.error('Post share notification failed.', error)));
  }

  const repost = await getVisiblePost(context.env, repostId, userId);
  if (!repost) throw new ApiError(500, 'DATABASE_ERROR', 'Le repost enregistré est introuvable.');
  return context.json({ data: { post: (await postResponses(context.env, context.req.url, userId, [repost]))[0] } }, 201);
});

postsRoutes.delete('/:id', requireAuthentication, async (context) => {
  const userId = context.get('authUserId');
  const { idempotencyKey } = await readJson(context, postDeletionSchema);
  const postId = context.req.param('id');
  const previous = await context.env.DB.prepare(
    'SELECT post_id, requested_by FROM post_deletion_requests WHERE idempotency_key = ? LIMIT 1',
  ).bind(idempotencyKey).first<{ post_id: string; requested_by: string }>();
  if (previous) {
    if (previous.post_id !== postId || previous.requested_by !== userId) {
      throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'Cette clé de suppression a déjà été utilisée.');
    }
    return context.json({ data: { postId, deleted: true } });
  }
  const post = await context.env.DB.prepare(
    `SELECT p.author_id FROM posts AS p WHERE p.id = ? AND p.deleted_at IS NULL
     AND (p.author_id = ? OR EXISTS (
       SELECT 1 FROM users AS official WHERE official.id = ?
         AND official.username = 'mboa.messenger' AND official.role = 'admin'
     )) LIMIT 1`,
  ).bind(postId, userId, userId).first<{ author_id: string; original_post_id: string | null }>();
  if (!post) throw new ApiError(404, 'POST_NOT_FOUND', 'Cette publication est introuvable.');
  const originalReference = await context.env.DB.prepare(
    'SELECT original_post_id FROM posts WHERE id = ? LIMIT 1',
  ).bind(postId).first<{ original_post_id: string | null }>();
  const originalPostId = originalReference?.original_post_id ?? null;
  const media = await context.env.DB.prepare(
    'SELECT media_key, thumbnail_key FROM post_media WHERE post_id = ?',
  ).bind(postId).all<{ media_key: string; thumbnail_key: string | null }>();
  if (!media.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de préparer la suppression.');
  const createdAt = new Date().toISOString();
  const deleted = await context.env.DB.batch([
    context.env.DB.prepare(
      'INSERT INTO post_deletion_requests (idempotency_key, post_id, requested_by, created_at) VALUES (?, ?, ?, ?)',
    ).bind(idempotencyKey, postId, userId, createdAt),
    ...media.results.map((item) => context.env.DB.prepare(
      'INSERT INTO media_cleanup (media_key, thumb_key) VALUES (?, ?)',
    ).bind(item.media_key, item.thumbnail_key)),
    ...(originalPostId
      ? [
          context.env.DB.prepare(
            'UPDATE posts SET share_count = MAX(0, share_count - 1), updated_at = ? WHERE id = ?',
          ).bind(createdAt, originalPostId),
          context.env.DB.prepare('DELETE FROM post_repost_shares WHERE repost_post_id = ?').bind(postId),
          context.env.DB.prepare('DELETE FROM posts WHERE id = ?').bind(postId),
        ]
      : [
          context.env.DB.prepare('DELETE FROM posts WHERE id = ?').bind(postId),
        ]
    ),
  ]);
  if (deleted.some((result) => !result.success) || deleted.at(-1)?.meta.changes !== 1) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de supprimer la publication.');
  }
  const mediaKeys = media.results.flatMap((item) => [item.media_key, ...(item.thumbnail_key ? [item.thumbnail_key] : [])]);
  if (mediaKeys.length) {
    context.executionCtx.waitUntil(context.env.STATUS_MEDIA.delete(mediaKeys).catch((error: unknown) => {
      console.error('Post media cleanup failed; deletion remains queued for retry.', {
        keys: mediaKeys,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }));
  }
  return context.json({ data: { postId, deleted: true } });
});

postsRoutes.post('/:id/like', requireAuthentication, async (context) => {
  const userId = context.get('authUserId');
  const post = await requireVisiblePost(context.env, context.req.param('id'), userId);
  const createdAt = new Date().toISOString();
  const result = await context.env.DB.prepare(
    'INSERT OR IGNORE INTO post_likes (post_id, user_id, created_at) VALUES (?, ?, ?)',
  ).bind(post.id, userId, createdAt).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’aimer cette publication.');
  if (result.meta.changes === 1 && post.author_id !== userId) {
    const notification = await context.env.DB.prepare(
      `INSERT INTO post_notifications (id, recipient_id, actor_id, post_id, notification_type, created_at)
       SELECT ?, ?, ?, ?, 'like', ? WHERE NOT EXISTS (
         SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?)
           OR (blocker_id = ? AND blocked_id = ?)
       )`,
    ).bind(crypto.randomUUID(), post.author_id, userId, post.id, createdAt, post.author_id, userId, userId, post.author_id).run();
    if (!notification.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer la notification.');
    context.executionCtx.waitUntil(sendPostActivityPushNotification(context.env, {
      recipientId: post.author_id, actorId: userId, postId: post.id, kind: 'like',
    }).catch((error: unknown) => console.error('Post like notification failed.', error)));
  }
  const current = await requireVisiblePost(context.env, post.id, userId);
  return context.json({ data: { liked: true, likeCount: current.like_count } });
});

postsRoutes.delete('/:id/like', requireAuthentication, async (context) => {
  const userId = context.get('authUserId');
  const post = await requireVisiblePost(context.env, context.req.param('id'), userId);
  const deleted = await context.env.DB.prepare('DELETE FROM post_likes WHERE post_id = ? AND user_id = ?').bind(post.id, userId).run();
  if (!deleted.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de retirer le J’aime.');
  const current = await requireVisiblePost(context.env, post.id, userId);
  return context.json({ data: { liked: false, likeCount: current.like_count } });
});

postsRoutes.get('/:id/likes', requireAuthentication, async (context) => {
  const viewerId = context.get('authUserId');
  const post = await requireVisiblePost(context.env, context.req.param('id'), viewerId);
  const result = await context.env.DB.prepare(
    `SELECT u.id, u.display_name, u.username, u.avatar_url, u.is_verified
     FROM post_likes AS l JOIN users AS u ON u.id = l.user_id
     WHERE l.post_id = ? AND u.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM blocks AS b
         WHERE (b.blocker_id = ? AND b.blocked_id = u.id)
            OR (b.blocked_id = ? AND b.blocker_id = u.id))
     ORDER BY l.created_at DESC, l.user_id LIMIT 100`,
  ).bind(post.id, viewerId, viewerId).all<{ id: string; display_name: string; username: string; avatar_url: string | null; is_verified: number }>();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les mentions J’aime.');
  return context.json({ data: { users: result.results.map((user) => ({
    id: user.id, displayName: user.display_name, username: user.username,
    avatarUrl: user.avatar_url, isVerified: user.is_verified === 1,
  })) } });
});

postsRoutes.get('/:id/comments', requireAuthentication, async (context) => {
  const viewerId = context.get('authUserId');
  const post = await requireVisiblePost(context.env, context.req.param('id'), viewerId);
  const result = await context.env.DB.prepare(
    `SELECT c.id, c.author_id, c.body, c.created_at, u.display_name, u.username,
            u.avatar_url, u.is_verified
     FROM post_comments AS c JOIN users AS u ON u.id = c.author_id
     WHERE c.post_id = ? AND u.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM blocks AS b
         WHERE (b.blocker_id = ? AND b.blocked_id = c.author_id)
            OR (b.blocked_id = ? AND b.blocker_id = c.author_id))
     ORDER BY c.created_at ASC, c.id ASC LIMIT 200`,
  ).bind(post.id, viewerId, viewerId).all<{
    id: string; author_id: string; body: string; created_at: string; display_name: string;
    username: string; avatar_url: string | null; is_verified: number;
  }>();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les commentaires.');
  return context.json({ data: { comments: result.results.map((comment) => ({
    id: comment.id, authorId: comment.author_id, body: comment.body, createdAt: comment.created_at,
    displayName: comment.display_name, username: comment.username, avatarUrl: comment.avatar_url,
    isVerified: comment.is_verified === 1,
  })) } });
});

postsRoutes.post('/:id/comments', requireAuthentication, async (context) => {
  const userId = context.get('authUserId');
  const post = await requireVisiblePost(context.env, context.req.param('id'), userId);
  const input = await readJson(context, commentSchema);
  const existing = await context.env.DB.prepare(
    'SELECT id FROM post_comments WHERE author_id = ? AND idempotency_key = ? LIMIT 1',
  ).bind(userId, input.idempotencyKey).first<{ id: string }>();
  const commentId = existing?.id ?? crypto.randomUUID();
  const createdAt = new Date().toISOString();
  if (!existing) {
    const inserted = await context.env.DB.prepare(
      `INSERT INTO post_comments (id, post_id, author_id, body, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(commentId, post.id, userId, input.body, input.idempotencyKey, createdAt).run();
    if (!inserted.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’ajouter le commentaire.');
    if (post.author_id !== userId && !await hasBlockRelation(context.env, post.author_id, userId)) {
      const notification = await context.env.DB.prepare(
        `INSERT INTO post_notifications (id, recipient_id, actor_id, post_id, notification_type, created_at)
         VALUES (?, ?, ?, ?, 'comment', ?)`,
      ).bind(crypto.randomUUID(), post.author_id, userId, post.id, createdAt).run();
      if (!notification.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer la notification.');
      context.executionCtx.waitUntil(sendPostActivityPushNotification(context.env, {
        recipientId: post.author_id, actorId: userId, postId: post.id, kind: 'comment',
      }).catch((error: unknown) => console.error('Post comment notification failed.', error)));
    }
  }
  return context.json({ data: { comment: { id: commentId, authorId: userId, body: input.body, createdAt } } }, existing ? 200 : 201);
});

postsRoutes.delete('/:id/comments/:commentId', requireAuthentication, async (context) => {
  const userId = context.get('authUserId');
  const isOfficial = await context.env.DB.prepare(
    `SELECT 1 FROM users WHERE id = ? AND username = 'mboa.messenger' AND role = 'admin' LIMIT 1`,
  ).bind(userId).first();
  if (isOfficial) {
    const exists = await context.env.DB.prepare(
      'SELECT 1 FROM posts WHERE id = ? AND deleted_at IS NULL LIMIT 1',
    ).bind(context.req.param('id')).first();
    if (!exists) throw new ApiError(404, 'POST_NOT_FOUND', 'Cette publication est introuvable.');
  } else {
    await requireVisiblePost(context.env, context.req.param('id'), userId);
  }
  const result = await context.env.DB.prepare(
    `DELETE FROM post_comments WHERE id = ? AND post_id = ? AND (
       author_id = ? OR EXISTS (SELECT 1 FROM users WHERE id = ? AND username = 'mboa.messenger' AND role = 'admin')
     )`,
  ).bind(context.req.param('commentId'), context.req.param('id'), userId, userId).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de supprimer le commentaire.');
  if (result.meta.changes !== 1) throw new ApiError(404, 'COMMENT_NOT_FOUND', 'Ce commentaire est introuvable.');
  return context.json({ data: { commentId: context.req.param('commentId'), deleted: true } });
});

postsRoutes.post('/:id/report', requireAuthentication, async (context) => {
  const userId = context.get('authUserId');
  const post = await requireVisiblePost(context.env, context.req.param('id'), userId);
  if (post.author_id === userId) throw new ApiError(400, 'REPORT_OWN_POST', 'Tu ne peux pas signaler ta propre publication.');
  const input = await readJson(context, reportSchema);
  const reporter = await context.env.DB.prepare(
    'SELECT username FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
  ).bind(userId).first<{ username: string }>();
  if (!reporter) throw new ApiError(401, 'UNAUTHORIZED', 'Reconnecte-toi pour envoyer ce signalement.');
  await recordPostReport(
    context.env,
    context.executionCtx,
    userId,
    reporter.username,
    {
      userId: post.author_id,
      username: post.username,
      displayName: post.display_name,
      avatarUrl: post.avatar_url,
      postId: post.id,
    },
    input.reason,
    input.platform,
    input.appVersion,
  );
  return context.json({ data: { reported: true } }, 201);
});

export async function purgeExpiredPostUploads(env: WorkerBindings): Promise<void> {
  const expired = await env.DB.prepare(
    `SELECT id, media_key, thumbnail_key FROM post_media_uploads
     WHERE expires_at <= ? ORDER BY expires_at LIMIT 100`,
  ).bind(Date.now()).all<{ id: string; media_key: string; thumbnail_key: string | null }>();
  if (!expired.success) throw new Error('D1 could not list expired Post media uploads.');
  for (const upload of expired.results) {
    try {
      await env.STATUS_MEDIA.delete(upload.media_key);
      if (upload.thumbnail_key) await env.STATUS_MEDIA.delete(upload.thumbnail_key);
      const deleted = await env.DB.prepare('DELETE FROM post_media_uploads WHERE id = ? AND expires_at <= ?')
        .bind(upload.id, Date.now()).run();
      if (!deleted.success) throw new Error('D1 could not remove an expired Post upload record.');
    } catch (error) {
      console.error('Expired Post upload cleanup failed.', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }
  const oldDeletionRequests = await env.DB.prepare(
    `DELETE FROM post_deletion_requests
     WHERE created_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')`,
  ).run();
  if (!oldDeletionRequests.success) throw new Error('D1 could not purge old Post deletion keys.');
}

export async function purgeOrphanedSocialMedia(env: WorkerBindings): Promise<void> {
  const now = Date.now();
  const references = await env.DB.prepare(
    `SELECT media_key FROM post_media
     UNION SELECT thumbnail_key AS media_key FROM post_media WHERE thumbnail_key IS NOT NULL
     UNION SELECT media_key FROM post_media_uploads WHERE expires_at > ?
     UNION SELECT thumbnail_key AS media_key FROM post_media_uploads WHERE thumbnail_key IS NOT NULL AND expires_at > ?
     UNION SELECT media_key FROM stories WHERE media_key IS NOT NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      UNION SELECT thumbnail_key AS media_key FROM stories WHERE thumbnail_key IS NOT NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      UNION SELECT media_key FROM story_uploads WHERE expires_at > ?
      UNION SELECT thumbnail_key AS media_key FROM story_uploads WHERE thumbnail_key IS NOT NULL AND expires_at > ?`,
    ).bind(now, now, now, now).all<{ media_key: string }>();
  if (!references.success) throw new Error('D1 could not list social media references.');
  const referencedKeys = new Set(references.results.map((row) => row.media_key));
  const orphanKeys: string[] = [];
  let scanned = 0;

  for (const prefix of ['posts/', 'stories/']) {
    let cursor: string | undefined;
    while (scanned < MAX_ORPHAN_SCAN && orphanKeys.length < MAX_ORPHAN_DELETIONS) {
      const page = await env.STATUS_MEDIA.list({
        prefix,
        limit: Math.min(1000, MAX_ORPHAN_SCAN - scanned),
        ...(cursor ? { cursor } : {}),
      });
      for (const object of page.objects) {
        scanned += 1;
        if (
          orphanKeys.length < MAX_ORPHAN_DELETIONS
          && !referencedKeys.has(object.key)
          && now - object.uploaded.getTime() >= ORPHAN_MEDIA_GRACE_MS
        ) orphanKeys.push(object.key);
      }
      if (!page.truncated || !page.cursor) break;
      cursor = page.cursor;
    }
  }

  if (!orphanKeys.length) return;
  try {
    await env.STATUS_MEDIA.delete(orphanKeys);
    console.info('Orphan social media deleted.', { count: orphanKeys.length, keys: orphanKeys });
  } catch (error) {
    console.error('Orphan social media cleanup failed.', {
      count: orphanKeys.length,
      keys: orphanKeys,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
  }
}

export default postsRoutes;