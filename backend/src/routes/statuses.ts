import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables, WorkerBindings } from '../env';
import { ApiError } from '../errors';
import { signStatusMedia, verifyStatusMediaSignature } from '../lib/status-signature';
import { requireAuthentication } from './auth';

const textStatusSchema = z.object({
  text: z.string().trim().min(1).max(700),
});

const STATUS_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MEDIA_URL_LIFETIME_SECONDS = 10 * 60;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const ALLOWED_MEDIA_TYPES: Record<string, { type: 'image' | 'video'; extension: string }> = {
  'image/jpeg': { type: 'image', extension: 'jpg' },
  'image/png': { type: 'image', extension: 'png' },
  'image/webp': { type: 'image', extension: 'webp' },
  'video/mp4': { type: 'video', extension: 'mp4' },
  'video/quicktime': { type: 'video', extension: 'mov' },
  'video/webm': { type: 'video', extension: 'webm' },
};

type StatusRecord = {
  id: string;
  user_id: string;
  display_name: string;
  is_verified: number;
  avatar_url: string | null;
  body: string | null;
  media_type: 'image' | 'video' | null;
  media_key: string | null;
  created_at: string;
  expires_at: string;
};

const statusRoutes = new Hono<{
  Bindings: WorkerBindings;
  Variables: AuthVariables;
}>();

async function createStatusResponse(
  context: {
    env: WorkerBindings;
    req: { url: string };
  },
  record: StatusRecord,
) {
  let mediaUrl: string | null = null;
  if (record.media_key) {
    const expires = Math.floor(Date.now() / 1000) + MEDIA_URL_LIFETIME_SECONDS;
    const signature = await signStatusMedia(record.id, expires, context.env.JWT_SECRET);
    const url = new URL(
      `/api/statuses/${encodeURIComponent(record.id)}/media?expires=${expires}&signature=${signature}`,
      context.req.url,
    );
    mediaUrl = url.toString();
  }

  return {
    id: record.id,
    userId: record.user_id,
    displayName: record.display_name,
    isVerified: record.is_verified === 1,
    avatarUrl: record.avatar_url,
    text: record.body,
    mediaType: record.media_type,
    mediaUrl,
    createdAt: record.created_at,
    expiresAt: record.expires_at,
  };
}

function hasValidStatusSignatureInput(expires: number, signature: string): boolean {
  const now = Math.floor(Date.now() / 1000);
  return Number.isSafeInteger(expires)
    && expires > now
    && expires <= now + MEDIA_URL_LIFETIME_SECONDS
    && /^[A-Za-z0-9_-]{43}$/.test(signature);
}

statusRoutes.get('/', requireAuthentication, async (context) => {
  const userId = context.get('authUserId');
  const result = await context.env.DB.prepare(
    `SELECT s.id, s.user_id, u.display_name, u.is_verified, u.avatar_url, s.body, s.media_type,
            s.media_key, s.created_at, s.expires_at
     FROM status_updates AS s
     JOIN users AS u ON u.id = s.user_id
     WHERE s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND u.deleted_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM blocks AS block
         WHERE (block.blocker_id = s.user_id AND block.blocked_id = ?)
            OR (block.blocker_id = ? AND block.blocked_id = s.user_id)
       )
     ORDER BY s.created_at DESC, s.id DESC
     LIMIT 500`,
  ).bind(userId, userId).all<StatusRecord>();
  if (!result.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les statuts.');
  }

  const statusPayloads = await Promise.all(
    result.results.map((record) => createStatusResponse(context, record)),
  );
  const groups = new Map<string, {
    id: string;
    displayName: string;
    isVerified: boolean;
    avatarUrl: string | null;
    statuses: typeof statusPayloads;
  }>();
  for (const status of statusPayloads) {
    let group = groups.get(status.userId);
    if (!group) {
      group = {
        id: status.userId,
        displayName: status.displayName,
        isVerified: status.isVerified,
        avatarUrl: status.avatarUrl,
        statuses: [],
      };
      groups.set(status.userId, group);
    }
    group.statuses.push(status);
  }

  return context.json({
    data: {
      myStatuses: groups.get(userId)?.statuses ?? [],
      users: [...groups.values()].filter((group) => group.id !== userId),
    },
  });
});

statusRoutes.post('/', requireAuthentication, async (context) => {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new ApiError(400, 'INVALID_JSON', 'Le corps de la requête doit être un JSON valide.');
    }
    throw error;
  }
  const input = textStatusSchema.safeParse(body);
  if (!input.success) {
    throw new ApiError(400, 'INVALID_REQUEST', 'Le statut texte doit contenir entre 1 et 700 caractères.');
  }

  const userId = context.get('authUserId');
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + STATUS_LIFETIME_MS).toISOString();
  const result = await context.env.DB.prepare(
    `INSERT INTO status_updates (id, user_id, body, expires_at)
     VALUES (?, ?, ?, ?)`,
  )
    .bind(id, userId, input.data.text, expiresAt)
    .run();
  if (!result.success || result.meta.changes !== 1) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de publier ce statut.');
  }

  const created = await context.env.DB.prepare(
    `SELECT s.id, s.user_id, u.display_name, u.is_verified, u.avatar_url, s.body, s.media_type,
            s.media_key, s.created_at, s.expires_at
     FROM status_updates AS s
     JOIN users AS u ON u.id = s.user_id
     WHERE s.id = ? AND s.user_id = ?`,
  )
    .bind(id, userId)
    .first<StatusRecord>();
  if (!created) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Le statut publié est introuvable.');
  }

  return context.json({ data: { status: await createStatusResponse(context, created) } }, 201);
});

statusRoutes.post('/media', requireAuthentication, async (context) => {
  let form: FormData;
  try {
    form = await context.req.formData();
  } catch (error) {
    if (error instanceof TypeError) {
      throw new ApiError(400, 'INVALID_UPLOAD', 'Le fichier envoyé est invalide.');
    }
    throw error;
  }

  const file = form.get('media');
  const textValue = form.get('text');
  const text = typeof textValue === 'string' ? textValue.trim() : '';
  if (!(file instanceof File)) {
    throw new ApiError(400, 'MEDIA_REQUIRED', 'Choisis une photo ou une vidéo à publier.');
  }
  if (file.size === 0 || file.size > MAX_MEDIA_BYTES) {
    throw new ApiError(413, 'MEDIA_SIZE_LIMIT', 'Le fichier doit peser moins de 20 Mo.');
  }
  if (text.length > 300) {
    throw new ApiError(400, 'INVALID_CAPTION', 'La légende ne peut pas dépasser 300 caractères.');
  }
  const media = ALLOWED_MEDIA_TYPES[file.type];
  if (!media) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Choisis une image JPEG, PNG, WebP ou une vidéo MP4, MOV ou WebM.');
  }

  const userId = context.get('authUserId');
  const id = crypto.randomUUID();
  const mediaKey = `statuses/${userId}/${id}.${media.extension}`;
  const expiresAt = new Date(Date.now() + STATUS_LIFETIME_MS).toISOString();
  await context.env.STATUS_MEDIA.put(mediaKey, file.stream(), {
    httpMetadata: { contentType: file.type },
  });

  let result: D1Result;
  try {
    result = await context.env.DB.prepare(
      `INSERT INTO status_updates (id, user_id, body, media_type, media_key, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, userId, text || null, media.type, mediaKey, expiresAt)
      .run();
  } catch (error) {
    try {
      await context.env.STATUS_MEDIA.delete(mediaKey);
    } catch (cleanupError) {
      console.error('Impossible de nettoyer le média après un échec D1.', cleanupError);
    }
    throw error;
  }
  if (!result.success || result.meta.changes !== 1) {
    await context.env.STATUS_MEDIA.delete(mediaKey);
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de publier ce média.');
  }

  const created = await context.env.DB.prepare(
    `SELECT s.id, s.user_id, u.display_name, u.avatar_url, s.body, s.media_type,
            s.media_key, s.created_at, s.expires_at
     FROM status_updates AS s
     JOIN users AS u ON u.id = s.user_id
     WHERE s.id = ? AND s.user_id = ?`,
  )
    .bind(id, userId)
    .first<StatusRecord>();
  if (!created) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Le statut publié est introuvable.');
  }
  return context.json({ data: { status: await createStatusResponse(context, created) } }, 201);
});

statusRoutes.delete('/:statusId', requireAuthentication, async (context) => {
  const userId = context.get('authUserId');
  const statusId = context.req.param('statusId');
  const status = await context.env.DB.prepare(
    'SELECT media_key FROM status_updates WHERE id = ? AND user_id = ? LIMIT 1',
  )
    .bind(statusId, userId)
    .first<{ media_key: string | null }>();
  if (!status) {
    throw new ApiError(404, 'STATUS_NOT_FOUND', 'Ce statut est introuvable.');
  }

  const result = await context.env.DB.prepare(
    'DELETE FROM status_updates WHERE id = ? AND user_id = ?',
  )
    .bind(statusId, userId)
    .run();
  if (!result.success || result.meta.changes !== 1) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de supprimer ce statut.');
  }
  if (status.media_key) await context.env.STATUS_MEDIA.delete(status.media_key);
  return context.json({ data: { id: statusId, deleted: true } });
});

statusRoutes.get('/:statusId/media', async (context) => {
  const statusId = context.req.param('statusId');
  const expires = Number(context.req.query('expires'));
  const signature = context.req.query('signature') ?? '';
  if (!hasValidStatusSignatureInput(expires, signature)
    || !await verifyStatusMediaSignature(statusId, expires, signature, context.env.JWT_SECRET)) {
    throw new ApiError(401, 'INVALID_MEDIA_URL', 'Le lien du média est invalide ou expiré.');
  }

  const status = await context.env.DB.prepare(
    `SELECT media_key, media_type
     FROM status_updates
     WHERE id = ? AND media_key IS NOT NULL
       AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     LIMIT 1`,
  )
    .bind(statusId)
    .first<{ media_key: string; media_type: 'image' | 'video' }>();
  if (!status) {
    throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Ce média est introuvable ou a expiré.');
  }

  const rangeHeader = context.req.header('Range');
  let range: { offset: number; length: number } | undefined;
  let contentRange: string | undefined;
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!match || (!match[1] && !match[2])) {
      return new Response(null, { status: 416 });
    }
    const head = await context.env.STATUS_MEDIA.head(status.media_key);
    if (!head) {
      throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Ce média est introuvable ou a expiré.');
    }
    const size = head.size;
    const suffixLength = match[1] ? null : Number(match[2]);
    const start = suffixLength === null
      ? Number(match[1])
      : Math.max(0, size - suffixLength);
    const end = suffixLength !== null
      ? size - 1
      : match[2]
        ? Math.min(Number(match[2]), size - 1)
        : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${size}` },
      });
    }
    range = { offset: start, length: end - start + 1 };
    contentRange = `bytes ${start}-${end}/${size}`;
  }

  const object = await context.env.STATUS_MEDIA.get(
    status.media_key,
    range ? { range } : undefined,
  );
  if (!object) {
    throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Ce média est introuvable ou a expiré.');
  }
  const contentType = object.httpMetadata?.contentType
    ?? (status.media_type === 'image' ? 'image/jpeg' : 'video/mp4');
  return new Response(object.body, {
    status: range ? 206 : 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(range?.length ?? object.size),
      'Cache-Control': 'private, max-age=60',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
      ...(contentRange ? { 'Content-Range': contentRange } : {}),
    },
  });
});

export async function purgeExpiredStatuses(env: WorkerBindings): Promise<void> {
  while (true) {
    const expired = await env.DB.prepare(
      `SELECT media_key FROM status_updates
       WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       ORDER BY expires_at LIMIT 1000`,
    ).all<{ media_key: string | null }>();
    if (!expired.success) {
      throw new Error('Impossible de charger les statuts expirés pour le nettoyage.');
    }
    if (expired.results.length === 0) return;

    const mediaKeys = expired.results
      .map((status) => status.media_key)
      .filter((key): key is string => key !== null);
    if (mediaKeys.length > 0) await env.STATUS_MEDIA.delete(mediaKeys);

    const result = await env.DB.prepare(
      `DELETE FROM status_updates
       WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       AND id IN (
         SELECT id FROM status_updates
         WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         ORDER BY expires_at LIMIT 1000
       )`,
    ).run();
    if (!result.success || result.meta.changes === 0) {
      throw new Error('Impossible de supprimer les statuts expirés.');
    }
  }
}

export default statusRoutes;
