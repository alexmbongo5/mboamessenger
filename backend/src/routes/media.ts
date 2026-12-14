import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables, WorkerBindings } from '../env';
import { ApiError } from '../errors';
import { signMediaUrl, verifyMediaUrl } from '../lib/media-signature';
import { requireAuthentication } from './auth';

const MiB = 1024 * 1024;
const UPLOAD_URL_LIFETIME_MS = 15 * 60 * 1000;
const DOWNLOAD_URL_LIFETIME_MS = 10 * 60 * 1000;
const DAILY_UPLOAD_LIMIT = 100;
const ROLLING_STORAGE_QUOTA = 1024 * MiB;
const MAX_BYTES = {
  image: 16 * MiB,
  video: 64 * MiB,
  audio: 10 * MiB,
  document: 50 * MiB,
} as const;

const MIME_EXTENSIONS: Record<string, readonly string[]> = {
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/webp': ['webp'],
  'image/heic': ['heic'],
  'image/heif': ['heif'],
  'video/mp4': ['mp4'],
  'video/quicktime': ['mov'],
  'video/webm': ['webm'],
  'audio/mp4': ['m4a', 'mp4'],
  'audio/aac': ['aac'],
  'audio/mpeg': ['mp3'],
  'audio/ogg': ['ogg', 'opus'],
  'audio/webm': ['webm'],
  'audio/wav': ['wav'],
  'application/pdf': ['pdf'],
  'application/msword': ['doc'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.ms-excel': ['xls'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.ms-powerpoint': ['ppt'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
  'text/plain': ['txt', 'log'],
  'text/csv': ['csv'],
  'application/zip': ['zip'],
  'application/x-zip-compressed': ['zip'],
};
const DANGEROUS_EXTENSIONS = new Set([
  'apk', 'app', 'bat', 'bin', 'cab', 'cmd', 'com', 'command', 'dll', 'dmg', 'exe', 'hta',
  'iso', 'jar', 'js', 'jse', 'lnk', 'msi', 'msp', 'pif', 'ps1', 'reg', 'scr', 'sh', 'vbs',
]);

const signSchema = z.object({
  conversationId: z.string().min(1).max(128),
  type: z.enum(['image', 'video', 'audio', 'document']),
  mimeType: z.string().trim().toLowerCase().max(128),
  fileName: z.string().trim().min(1).max(255),
  size: z.number().int().positive(),
  width: z.number().int().positive().max(20_000).optional(),
  height: z.number().int().positive().max(20_000).optional(),
  durationSeconds: z.number().int().positive().max(300).optional(),
  waveform: z.array(z.number().min(0).max(1)).length(40).optional(),
  caption: z.string().max(2000).optional().default(''),
}).strict();
const parsedSignSchema = signSchema.superRefine((input, context) => {
  if (input.type === 'audio' && (input.durationSeconds === undefined || input.durationSeconds > 300)) {
    context.addIssue({ code: 'custom', message: 'Un message vocal ne peut pas dépasser cinq minutes.' });
  }
  if (input.type === 'audio' && input.waveform === undefined) {
    context.addIssue({ code: 'custom', message: 'La forme d’onde du message vocal est requise.' });
  }
  if (input.type === 'video' && (input.durationSeconds === undefined || input.durationSeconds > 180)) {
    context.addIssue({ code: 'custom', message: 'Une vidéo ne peut pas dépasser trois minutes.' });
  }
  if (input.type !== 'audio' && input.type !== 'video' && input.durationSeconds !== undefined) {
    context.addIssue({ code: 'custom', message: 'La durée est réservée aux messages audio et vidéo.' });
  }
  if (input.type !== 'audio' && input.waveform) {
    context.addIssue({ code: 'custom', message: 'La forme d’onde est réservée aux messages audio.' });
  }
  if (input.type !== 'image' && input.type !== 'video' && (input.width !== undefined || input.height !== undefined)) {
    context.addIssue({ code: 'custom', message: 'Les dimensions sont réservées aux images et aux vidéos.' });
  }
});

const uploadRoutes = new Hono<{ Bindings: WorkerBindings; Variables: AuthVariables }>();
const mediaRoutes = new Hono<{ Bindings: WorkerBindings; Variables: AuthVariables }>();

async function readJsonBody(context: { req: { json: () => Promise<unknown> } }) {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, 'INVALID_JSON', 'Le JSON envoyé est invalide.');
    throw error;
  }

  const parsed = parsedSignSchema.safeParse(body);
  if (!parsed.success) throw new ApiError(400, 'INVALID_MEDIA', 'Vérifie le type et les informations du fichier.');
  return parsed.data;
}

function extensionOf(fileName: string): string {
  const finalPart = fileName.split(/[\\/]/).pop() ?? '';
  const dot = finalPart.lastIndexOf('.');
  return dot > 0 ? finalPart.slice(dot + 1).toLowerCase() : '';
}

function validateMedia(type: keyof typeof MAX_BYTES, mimeType: string, fileName: string, size: number): void {
  const extension = extensionOf(fileName);
  if (DANGEROUS_EXTENSIONS.has(extension)) {
    throw new ApiError(415, 'DANGEROUS_FILE_TYPE', 'Ce type de fichier peut être dangereux et ne peut pas être envoyé.');
  }
  const allowed = MIME_EXTENSIONS[mimeType];
  if (!allowed || !allowed.includes(extension)) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Le type MIME et l’extension du fichier ne correspondent pas à un format accepté.');
  }
  const matchesCategory = type === 'image' ? mimeType.startsWith('image/')
    : type === 'video' ? mimeType.startsWith('video/')
      : type === 'audio' ? mimeType.startsWith('audio/')
        : !mimeType.startsWith('image/') && !mimeType.startsWith('video/') && !mimeType.startsWith('audio/');
  if (!matchesCategory) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Le fichier ne correspond pas à la catégorie choisie.');
  if (size > MAX_BYTES[type]) {
    const maxMiB = MAX_BYTES[type] / MiB;
    throw new ApiError(413, 'MEDIA_TOO_LARGE', `Ce fichier dépasse la limite de ${maxMiB} Mo.`);
  }
  if (type === 'audio' && mimeType === 'audio/webm' && extension !== 'webm') {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'L’extension doit correspondre au format audio.');
  }
}

async function consumeUploadRateLimit(env: WorkerBindings, userId: string): Promise<void> {
  const now = Date.now();
  const result = await env.DB.prepare(
    `INSERT INTO media_upload_rate_limits (user_id, window_started_at, request_count)
     VALUES (?, ?, 1)
     ON CONFLICT(user_id) DO UPDATE SET
       window_started_at = CASE WHEN media_upload_rate_limits.window_started_at <= ? THEN excluded.window_started_at
                                ELSE media_upload_rate_limits.window_started_at END,
       request_count = CASE WHEN media_upload_rate_limits.window_started_at <= ? THEN 1
                            ELSE media_upload_rate_limits.request_count + 1 END
     WHERE media_upload_rate_limits.window_started_at <= ? OR media_upload_rate_limits.request_count < ?`,
  ).bind(userId, now, now - 24 * 60 * 60 * 1000, now - 24 * 60 * 60 * 1000, now - 24 * 60 * 60 * 1000, DAILY_UPLOAD_LIMIT).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier la limite d’envoi.');
  if (result.meta.changes !== 1) throw new ApiError(429, 'UPLOAD_RATE_LIMITED', 'Tu as atteint la limite de 100 envois sur 24 heures.');
}

uploadRoutes.post('/sign', requireAuthentication, async (context) => {
  const input = await readJsonBody(context);
  validateMedia(input.type, input.mimeType, input.fileName, input.size);
  const userId = context.get('authUserId');
  const participant = await context.env.DB.prepare(
    'SELECT 1 AS allowed FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1',
  ).bind(input.conversationId, userId).first<{ allowed: number }>();
  if (!participant) throw new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Cette discussion est introuvable.');

  const quota = await context.env.DB.prepare(
    `SELECT COALESCE(SUM(size), 0) AS used
     FROM media WHERE owner_id = ? AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')`,
  ).bind(userId).first<{ used: number }>();
  if (!quota) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier le quota de stockage.');
  if (quota.used + input.size > ROLLING_STORAGE_QUOTA) {
    throw new ApiError(413, 'MEDIA_QUOTA_EXCEEDED', 'Le quota d’envoi sur 30 jours est atteint (1 Go).');
  }
  await consumeUploadRateLimit(context.env, userId);

  const mediaId = crypto.randomUUID();
  const expiresAt = Date.now() + UPLOAD_URL_LIFETIME_MS;
  const mediaKey = `messages/${userId}/${mediaId}`;
  const thumbKey = input.type === 'video' ? `messages/${userId}/${mediaId}.thumb.jpg` : null;
  const inserted = await context.env.DB.prepare(
    `INSERT INTO media (
       id, owner_id, conversation_id, type, media_key, mime_type, size,
       width, height, duration_seconds, waveform, file_name, caption, thumb_key, upload_expires_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    mediaId, userId, input.conversationId, input.type, mediaKey,
    input.mimeType, input.size, input.width ?? null, input.height ?? null,
    input.durationSeconds ?? null, input.waveform ? JSON.stringify(input.waveform) : null,
    input.fileName, input.caption, thumbKey, expiresAt,
  ).run();
  if (!inserted.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de préparer l’envoi du fichier.');

  const signature = await signMediaUrl('upload', mediaId, userId, expiresAt, context.env.JWT_SECRET);
  const uploadUrl = new URL(
    `/api/uploads/${encodeURIComponent(mediaId)}?user=${encodeURIComponent(userId)}&expires=${expiresAt}&signature=${signature}`,
    context.req.url,
  ).toString();
  const thumbnailSignature = thumbKey
    ? await signMediaUrl('thumbnail-upload', mediaId, userId, expiresAt, context.env.JWT_SECRET)
    : null;
  const thumbnailUploadUrl = thumbnailSignature
    ? new URL(
        `/api/uploads/${encodeURIComponent(mediaId)}/thumbnail?user=${encodeURIComponent(userId)}&expires=${expiresAt}&signature=${thumbnailSignature}`,
        context.req.url,
      ).toString()
    : null;
  return context.json({
    data: {
      mediaId,
      uploadUrl,
      method: 'PUT',
      contentType: input.mimeType,
      size: input.size,
      maxBytes: MAX_BYTES[input.type],
      expiresAt: new Date(expiresAt).toISOString(),
      ...(thumbnailUploadUrl ? { thumbnailUploadUrl, thumbnailContentType: 'image/jpeg' } : {}),
    },
  }, 201);
});

uploadRoutes.put('/:mediaId', async (context) => {
  const mediaId = context.req.param('mediaId');
  const expiresAt = Number(context.req.query('expires'));
  const signature = context.req.query('signature') ?? '';
  const userId = context.req.query('user') ?? '';
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + UPLOAD_URL_LIFETIME_MS) {
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien d’envoi est invalide ou expiré.');
  }
  const media = await context.env.DB.prepare(
    `SELECT owner_id, media_key, mime_type, size, upload_expires_at, type
     FROM media WHERE id = ? AND message_id IS NULL LIMIT 1`,
  ).bind(mediaId).first<{
    owner_id: string; media_key: string; mime_type: string; size: number; upload_expires_at: number; type: keyof typeof MAX_BYTES;
  }>();
  if (!media || media.owner_id !== userId || media.upload_expires_at !== expiresAt
    || !await verifyMediaUrl('upload', mediaId, userId, expiresAt, signature, context.env.JWT_SECRET)) {
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien d’envoi est invalide ou expiré.');
  }
  const contentLength = Number(context.req.header('Content-Length'));
  if (!Number.isSafeInteger(contentLength) || contentLength !== media.size) {
    throw new ApiError(400, 'INVALID_CONTENT_LENGTH', 'La taille réelle du fichier ne correspond pas aux informations annoncées.');
  }
  if (context.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== media.mime_type) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Le type MIME ne correspond pas au lien d’envoi.');
  }
  if (!context.req.raw.body) throw new ApiError(400, 'EMPTY_MEDIA', 'Le fichier envoyé est vide.');
  await context.env.STATUS_MEDIA.put(media.media_key, context.req.raw.body, {
    httpMetadata: { contentType: media.mime_type, cacheControl: 'private, max-age=60' },
    customMetadata: { mediaId, ownerId: userId },
  });
  const stored = await context.env.STATUS_MEDIA.head(media.media_key);
  if (!stored || stored.size !== media.size) {
    await context.env.STATUS_MEDIA.delete(media.media_key);
    throw new ApiError(400, 'INVALID_MEDIA_SIZE', 'Le fichier reçu ne correspond pas à la taille attendue.');
  }
  return context.body(null, 204);
});

uploadRoutes.put('/:mediaId/thumbnail', async (context) => {
  const mediaId = context.req.param('mediaId');
  const expiresAt = Number(context.req.query('expires'));
  const signature = context.req.query('signature') ?? '';
  const userId = context.req.query('user') ?? '';
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + UPLOAD_URL_LIFETIME_MS) {
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien d’envoi de la miniature est invalide ou expiré.');
  }
  const media = await context.env.DB.prepare(
    `SELECT owner_id, conversation_id, thumb_key, upload_expires_at
     FROM media WHERE id = ? AND type = 'video' AND message_id IS NULL LIMIT 1`,
  ).bind(mediaId).first<{
    owner_id: string;
    conversation_id: string;
    thumb_key: string | null;
    upload_expires_at: number;
  }>();
  if (!media || media.owner_id !== userId || !media.thumb_key || media.upload_expires_at !== expiresAt
    || !await verifyMediaUrl('thumbnail-upload', mediaId, userId, expiresAt, signature, context.env.JWT_SECRET)) {
    throw new ApiError(401, 'INVALID_UPLOAD_URL', 'Le lien d’envoi de la miniature est invalide ou expiré.');
  }
  const contentLength = Number(context.req.header('Content-Length'));
  const contentType = context.req.header('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'image/jpeg') {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'La miniature doit être une image JPEG.');
  }
  if (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > 2 * MiB) {
    throw new ApiError(413, 'THUMBNAIL_TOO_LARGE', 'La miniature doit peser 2 Mo ou moins.');
  }
  if (!context.req.raw.body) throw new ApiError(400, 'EMPTY_MEDIA', 'La miniature vidéo est vide.');
  await context.env.STATUS_MEDIA.put(media.thumb_key, context.req.raw.body, {
    httpMetadata: { contentType: 'image/jpeg', cacheControl: 'private, max-age=60' },
    customMetadata: { mediaId, ownerId: userId, thumbnail: 'true' },
  });
  const stored = await context.env.STATUS_MEDIA.head(media.thumb_key);
  if (!stored || stored.size !== contentLength) {
    await context.env.STATUS_MEDIA.delete(media.thumb_key);
    throw new ApiError(400, 'INVALID_MEDIA_SIZE', 'La miniature reçue ne correspond pas à la taille annoncée.');
  }
  return context.body(null, 204);
});

uploadRoutes.delete('/:mediaId', requireAuthentication, async (context) => {
  const mediaId = context.req.param('mediaId');
  const userId = context.get('authUserId');
  const result = await context.env.DB.batch([
    context.env.DB.prepare(
      `INSERT INTO media_cleanup (media_key, thumb_key)
       SELECT media_key, thumb_key FROM media
       WHERE id = ? AND owner_id = ? AND message_id IS NULL`,
    ).bind(mediaId, userId),
    context.env.DB.prepare(
      'DELETE FROM media WHERE id = ? AND owner_id = ? AND message_id IS NULL',
    ).bind(mediaId, userId),
  ]);
  if (result.some((item) => !item.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’annuler l’envoi du fichier.');
  }
  if (result[1].meta.changes !== 1) {
    throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Ce fichier est introuvable ou a déjà été joint à un message.');
  }
  return context.body(null, 204);
});

mediaRoutes.get('/:mediaId/content', async (context) => {
  const mediaId = context.req.param('mediaId');
  const userId = context.req.query('user') ?? '';
  const expiresAt = Number(context.req.query('expires'));
  const signature = context.req.query('signature') ?? '';
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + DOWNLOAD_URL_LIFETIME_MS
    || !await verifyMediaUrl('read', mediaId, userId, expiresAt, signature, context.env.JWT_SECRET)) {
    throw new ApiError(401, 'INVALID_MEDIA_URL', 'Le lien de lecture est invalide ou expiré.');
  }
  const media = await context.env.DB.prepare(
    `SELECT media_key, mime_type, size, file_name, type
     FROM media WHERE id = ? AND message_id IS NOT NULL LIMIT 1`,
  ).bind(mediaId).first<{
    media_key: string;
    mime_type: string;
    size: number;
    file_name: string | null;
    type: 'image' | 'video' | 'audio' | 'document';
  }>();
  if (!media) throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Ce média est introuvable.');
  const membership = await context.env.DB.prepare(
    `SELECT 1 AS allowed FROM media
     WHERE id = ? AND EXISTS (
       SELECT 1 FROM participants WHERE conversation_id = media.conversation_id AND user_id = ?
     ) LIMIT 1`,
  ).bind(mediaId, userId).first<{ allowed: number }>();
  if (!membership) throw new ApiError(403, 'FORBIDDEN', 'Tu ne fais pas partie de cette discussion.');
  const rangeHeader = media.type === 'video' ? context.req.header('Range') : undefined;
  let range: { offset: number; length: number } | undefined;
  let contentRange: string | undefined;
  if (rangeHeader) {
    const head = await context.env.STATUS_MEDIA.head(media.media_key);
    if (!head) throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Le fichier média est introuvable.');
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!match || (!match[1] && !match[2])) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${head.size}` },
      });
    }
    const suffixLength = match[1] ? null : Number(match[2]);
    const start = suffixLength === null ? Number(match[1]) : Math.max(0, head.size - suffixLength);
    const end = suffixLength !== null
      ? head.size - 1
      : match[2] ? Math.min(Number(match[2]), head.size - 1) : head.size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= head.size) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${head.size}` },
      });
    }
    range = { offset: start, length: end - start + 1 };
    contentRange = `bytes ${start}-${end}/${head.size}`;
  }
  const object = await context.env.STATUS_MEDIA.get(media.media_key, range ? { range } : undefined);
  if (!object) throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Le fichier média est introuvable.');
  return new Response(object.body, {
    headers: {
      'Content-Type': media.mime_type,
      'Content-Length': String(range?.length ?? media.size),
      'Content-Disposition': `${media.type === 'video' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(media.file_name ?? 'media')}`,
      'Cache-Control': 'private, max-age=60',
      'X-Content-Type-Options': 'nosniff',
      ...(media.type === 'video' ? { 'Accept-Ranges': 'bytes' } : {}),
      ...(contentRange ? { 'Content-Range': contentRange } : {}),
    },
    status: range ? 206 : 200,
  });
});

mediaRoutes.get('/:mediaId/thumbnail-content', async (context) => {
  const mediaId = context.req.param('mediaId');
  const userId = context.req.query('user') ?? '';
  const expiresAt = Number(context.req.query('expires'));
  const signature = context.req.query('signature') ?? '';
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + DOWNLOAD_URL_LIFETIME_MS
    || !await verifyMediaUrl('read', mediaId, userId, expiresAt, signature, context.env.JWT_SECRET)) {
    throw new ApiError(401, 'INVALID_MEDIA_URL', 'Le lien de la miniature est invalide.');
  }
  const media = await context.env.DB.prepare(
    `SELECT thumb_key, conversation_id FROM media
     WHERE id = ? AND type = 'video' AND message_id IS NOT NULL LIMIT 1`,
  ).bind(mediaId).first<{ thumb_key: string | null; conversation_id: string }>();
  if (!media?.thumb_key) throw new ApiError(404, 'MEDIA_NOT_FOUND', 'La miniature vidéo est introuvable.');
  const membership = await context.env.DB.prepare(
    'SELECT 1 AS allowed FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1',
  ).bind(media.conversation_id, userId).first<{ allowed: number }>();
  if (!membership) throw new ApiError(403, 'FORBIDDEN', 'Tu ne fais pas partie de cette discussion.');
  const object = await context.env.STATUS_MEDIA.get(media.thumb_key);
  if (!object) throw new ApiError(404, 'MEDIA_NOT_FOUND', 'La miniature vidéo est introuvable.');
  return new Response(object.body, {
    headers: {
      'Content-Type': 'image/jpeg',
      'Content-Length': String(object.size),
      'Cache-Control': 'private, max-age=60',
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

mediaRoutes.use('*', requireAuthentication);

mediaRoutes.get('/:mediaId', async (context) => {
  const mediaId = context.req.param('mediaId');
  const userId = context.get('authUserId');
  const media = await context.env.DB.prepare(
    `SELECT conversation_id, thumb_key FROM media WHERE id = ? AND message_id IS NOT NULL LIMIT 1`,
  ).bind(mediaId).first<{ conversation_id: string; thumb_key: string | null }>();
  if (!media) throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Ce média est introuvable.');
  const membership = await context.env.DB.prepare(
    'SELECT 1 AS allowed FROM participants WHERE conversation_id = ? AND user_id = ? LIMIT 1',
  ).bind(media.conversation_id, userId).first<{ allowed: number }>();
  if (!membership) throw new ApiError(403, 'FORBIDDEN', 'Tu ne fais pas partie de cette discussion.');
  const expiresAt = Date.now() + DOWNLOAD_URL_LIFETIME_MS;
  const signature = await signMediaUrl('read', mediaId, userId, expiresAt, context.env.JWT_SECRET);
  return context.json({
    data: {
      mediaUrl: new URL(`/api/media/${encodeURIComponent(mediaId)}/content?user=${encodeURIComponent(userId)}&expires=${expiresAt}&signature=${signature}`, context.req.url).toString(),
      ...(media.thumb_key
        ? {
            thumbnailUrl: new URL(
              `/api/media/${encodeURIComponent(mediaId)}/thumbnail-content?user=${encodeURIComponent(userId)}&expires=${expiresAt}&signature=${signature}`,
              context.req.url,
            ).toString(),
          }
        : {}),
      expiresAt: new Date(expiresAt).toISOString(),
    },
  });
});

export async function purgeOrphanedMedia(env: WorkerBindings): Promise<void> {
  while (true) {
    const queued = await env.DB.prepare(
      `SELECT cleanup.id, cleanup.media_id, cleanup.media_key, cleanup.thumb_key
       FROM media_cleanup AS cleanup
       WHERE NOT EXISTS (
         SELECT 1
         FROM reports AS report,
              json_each(report.evidence_messages) AS message,
              json_each(message.value, '$.media') AS evidence
         WHERE report.status != 'treated'
           AND (
             json_extract(evidence.value, '$.id') = cleanup.media_id
             OR
             json_extract(evidence.value, '$.mediaKey') = cleanup.media_key
             OR json_extract(evidence.value, '$.thumbnailKey') = cleanup.media_key
             OR json_extract(evidence.value, '$.mediaKey') = cleanup.thumb_key
             OR json_extract(evidence.value, '$.thumbnailKey') = cleanup.thumb_key
           )
       )
       ORDER BY cleanup.id LIMIT 500`,
    ).all<{ id: number; media_id: string | null; media_key: string; thumb_key: string | null }>();
    if (!queued.success) throw new Error('Impossible de charger les fichiers média à nettoyer.');
    if (queued.results.length === 0) break;
    const keys = queued.results.flatMap((row) => [row.media_key, ...(row.thumb_key ? [row.thumb_key] : [])]);
    await env.STATUS_MEDIA.delete(keys);
    const ids = queued.results.map((row) => row.id);
    const placeholders = ids.map(() => '?').join(', ');
    const deleted = await env.DB.prepare(
      `DELETE FROM media_cleanup WHERE id IN (${placeholders})`,
    ).bind(...ids).run();
    if (!deleted.success) throw new Error('Impossible de finaliser le nettoyage des fichiers média.');
  }
  while (true) {
    const expired = await env.DB.prepare(
      `SELECT id, media_key, thumb_key FROM media
       WHERE message_id IS NULL AND upload_expires_at <= ?
       ORDER BY upload_expires_at LIMIT 500`,
    ).bind(Date.now()).all<{ id: string; media_key: string; thumb_key: string | null }>();
    if (!expired.success) throw new Error('Impossible de charger les fichiers média temporaires expirés.');
    if (expired.results.length === 0) return;
    const keys = expired.results.flatMap((row) => [row.media_key, ...(row.thumb_key ? [row.thumb_key] : [])]);
    await env.STATUS_MEDIA.delete(keys);
    const ids = expired.results.map((row) => row.id);
    const placeholders = ids.map(() => '?').join(', ');
    const deleted = await env.DB.prepare(
      `DELETE FROM media WHERE message_id IS NULL AND id IN (${placeholders})`,
    ).bind(...ids).run();
    if (!deleted.success) throw new Error('Impossible de supprimer les fichiers média temporaires expirés.');
  }
}

export { uploadRoutes };
export default mediaRoutes;
