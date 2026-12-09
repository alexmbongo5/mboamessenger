import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables, WorkerBindings } from '../env';
import { ApiError } from '../errors';
import { invalidateBlockCache } from '../lib/blocks';
import {
  invalidateBlockRelationshipCaches,
  invalidateUserContactCache,
} from '../lib/realtime-cache';
import { requireAuthentication } from './auth';

const blockInputSchema = z.object({
  userId: z.string().trim().min(1).max(100),
});

const blocksRoutes = new Hono<{
  Bindings: WorkerBindings;
  Variables: AuthVariables;
}>();

blocksRoutes.use('*', requireAuthentication);

async function consumeBlockRateLimit(env: WorkerBindings, userId: string): Promise<void> {
  const now = Date.now();
  const result = await env.DB.prepare(
    `INSERT INTO block_rate_limits (user_id, window_started_at, request_count)
     VALUES (?, ?, 1)
     ON CONFLICT(user_id) DO UPDATE SET
       window_started_at = CASE
         WHEN block_rate_limits.window_started_at <= ? THEN excluded.window_started_at
         ELSE block_rate_limits.window_started_at
       END,
       request_count = CASE
         WHEN block_rate_limits.window_started_at <= ? THEN 1
         ELSE block_rate_limits.request_count + 1
       END
     WHERE block_rate_limits.window_started_at <= ?
        OR block_rate_limits.request_count < 20`,
  ).bind(userId, now, now - 60_000, now - 60_000, now - 60_000).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier la limite de blocage.');
  if (result.meta.changes !== 1) {
    throw new ApiError(429, 'BLOCK_RATE_LIMITED', 'Trop de changements de blocage. Réessaie dans une minute.');
  }
}

async function readBlockInput(context: {
  req: { json: () => Promise<unknown> };
}): Promise<z.output<typeof blockInputSchema>> {
  let raw: unknown;
  try {
    raw = await context.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, 'INVALID_JSON', 'Le JSON envoyé est invalide.');
    throw error;
  }
  const parsed = blockInputSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, 'INVALID_REQUEST', 'L’utilisateur à bloquer est invalide.');
  return parsed.data;
}

async function publishBlockUpdate(
  env: WorkerBindings,
  userId: string,
  blockedUserId: string,
  action: 'blocked' | 'unblocked',
): Promise<void> {
  const id = env.CONVERSATIONS.idFromName(`user:${userId}`);
  const response = await env.CONVERSATIONS.get(id).fetch(
    new Request('https://conversation-hub/api/conversations/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'blocks_updated',
        data: { userId, blockedUserId, action },
      }),
    }),
  );
  if (!response.ok) {
    throw new ApiError(500, 'BLOCK_EVENT_UNAVAILABLE', 'Le blocage est enregistré, mais sa synchronisation temps réel est en attente.');
  }
}

blocksRoutes.get('/', async (context) => {
  const userId = context.get('authUserId');
  const rawLimit = context.req.query('limit');
  const limit = rawLimit === undefined ? 100 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ApiError(400, 'INVALID_LIMIT', 'La limite doit être comprise entre 1 et 100.');
  }
  const cursor = context.req.query('cursor') ?? '';
  if (cursor.length > 100) throw new ApiError(400, 'INVALID_CURSOR', 'Le curseur des blocages est invalide.');
  const result = await context.env.DB.prepare(
    `SELECT blocked.id AS user_id, blocked.display_name, blocked.is_verified, blocked.avatar_url, blocks.created_at
     FROM blocks
     JOIN users AS blocked ON blocked.id = blocks.blocked_id
     WHERE blocks.blocker_id = ? AND blocks.blocked_id > ? AND blocked.deleted_at IS NULL
     ORDER BY blocks.blocked_id
     LIMIT ?`,
  ).bind(userId, cursor, limit + 1).all<{
    user_id: string;
    display_name: string;
    is_verified: number;
    avatar_url: string | null;
    created_at: string;
  }>();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de charger les contacts bloqués.');
  const hasMore = result.results.length > limit;
  const page = result.results.slice(0, limit);
  return context.json({
    data: {
      blocks: page.map((block) => ({
        userId: block.user_id,
        displayName: block.display_name,
        isVerified: block.is_verified === 1,
        avatarUrl: block.avatar_url,
        createdAt: block.created_at,
      })),
      nextCursor: hasMore ? page.at(-1)?.user_id ?? null : null,
    },
  });
});

blocksRoutes.post('/', async (context) => {
  const input = await readBlockInput(context);
  const userId = context.get('authUserId');
  if (input.userId === userId) {
    throw new ApiError(400, 'INVALID_BLOCK_TARGET', 'Tu ne peux pas bloquer ton propre compte.');
  }
  await consumeBlockRateLimit(context.env, userId);
  const target = await context.env.DB.prepare(
    'SELECT id FROM users WHERE id = ? LIMIT 1',
  ).bind(input.userId).first<{ id: string }>();
  if (!target) throw new ApiError(404, 'USER_NOT_FOUND', 'Cet utilisateur est introuvable.');

  const result = await context.env.DB.prepare(
    'INSERT OR IGNORE INTO blocks (blocker_id, blocked_id) VALUES (?, ?)',
  ).bind(userId, target.id).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de bloquer cet utilisateur.');
  invalidateBlockCache(userId, target.id);
  try {
    await Promise.all([
      invalidateUserContactCache(context.env, userId),
      invalidateUserContactCache(context.env, target.id),
      invalidateBlockRelationshipCaches(context.env, userId, target.id),
    ]);
  } catch (error) {
    console.error('A block change was saved but contact caches could not be invalidated.', error);
    throw new ApiError(
      500,
      'BLOCK_CACHE_INVALIDATION_FAILED',
      'Le blocage est enregistré, mais la présence des contacts n’a pas pu être actualisée.',
    );
  }
  await publishBlockUpdate(context.env, userId, target.id, 'blocked');
  return context.json({ data: { userId: target.id, blocked: true } }, 201);
});

blocksRoutes.delete('/:userId', async (context) => {
  const userId = context.get('authUserId');
  const blockedUserId = context.req.param('userId');
  if (!blockedUserId || blockedUserId.length > 100 || blockedUserId === userId) {
    throw new ApiError(400, 'INVALID_BLOCK_TARGET', 'L’utilisateur à débloquer est invalide.');
  }
  await consumeBlockRateLimit(context.env, userId);
  const result = await context.env.DB.prepare(
    'DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?',
  ).bind(userId, blockedUserId).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de débloquer cet utilisateur.');
  invalidateBlockCache(userId, blockedUserId);
  try {
    await Promise.all([
      invalidateUserContactCache(context.env, userId),
      invalidateUserContactCache(context.env, blockedUserId),
      invalidateBlockRelationshipCaches(context.env, userId, blockedUserId),
    ]);
  } catch (error) {
    console.error('An unblock change was saved but contact caches could not be invalidated.', error);
    throw new ApiError(
      500,
      'BLOCK_CACHE_INVALIDATION_FAILED',
      'Le déblocage est enregistré, mais la présence des contacts n’a pas pu être actualisée.',
    );
  }
  await publishBlockUpdate(context.env, userId, blockedUserId, 'unblocked');
  return context.json({ data: { userId: blockedUserId, unblocked: true } });
});

export default blocksRoutes;
