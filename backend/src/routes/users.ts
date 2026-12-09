import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables, Bindings } from '../env';
import { ApiError } from '../errors';
import { hasBlockRelation } from '../lib/blocks';
import { requireAuthentication } from './auth';

const usersRoutes = new Hono<{
  Bindings: Bindings;
  Variables: AuthVariables;
}>();

usersRoutes.use('*', requireAuthentication);

usersRoutes.get('/username/:username', async (context) => {
  const username = context.req.param('username');
  if (!/^[a-z0-9._]{3,20}$/i.test(username)) {
    throw new ApiError(404, 'USER_NOT_FOUND', 'Cet utilisateur est introuvable.');
  }
  const result = await context.env.DB.prepare(
    `SELECT id, username, display_name, avatar_url, is_verified, role
     FROM users
     WHERE username = ? COLLATE NOCASE
       AND deleted_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM blocks
         WHERE (blocker_id = ? AND blocked_id = users.id)
            OR (blocker_id = users.id AND blocked_id = ?)
       )
     LIMIT 1`,
  ).bind(username, context.get('authUserId'), context.get('authUserId')).first<{
    id: string;
    username: string;
    display_name: string;
    avatar_url: string | null;
    is_verified: number;
    role: 'user' | 'admin';
  }>();
  if (!result) throw new ApiError(404, 'USER_NOT_FOUND', 'Cet utilisateur est introuvable.');
  return context.json({
    data: {
      user: {
        id: result.id,
        username: result.username,
        displayName: result.display_name,
        avatarUrl: result.avatar_url,
        isVerified: result.is_verified === 1,
        role: result.role,
      },
    },
  });
});

usersRoutes.get('/search', async (context) => {
  const query = context.req.query('q')?.trim() ?? '';
  if (query.length < 2 || query.length > 32) {
    throw new ApiError(400, 'INVALID_SEARCH', 'Saisis au moins 2 caractères pour rechercher.');
  }
  const rawLimit = context.req.query('limit');
  const limit = rawLimit === undefined ? 20 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new ApiError(400, 'INVALID_LIMIT', 'La limite doit être comprise entre 1 et 50.');
  }

  const escapedQuery = query.replace(/[\\%_]/g, '\\$&');
  const result = await context.env.DB.prepare(
    `SELECT id, username, display_name, avatar_url, is_verified, role
     FROM users
     WHERE id != ? AND deleted_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM blocks
         WHERE (blocker_id = ? AND blocked_id = users.id)
            OR (blocker_id = users.id AND blocked_id = ?)
       )
       AND (username LIKE ? ESCAPE '\\' COLLATE NOCASE
         OR display_name LIKE ? ESCAPE '\\' COLLATE NOCASE)
     ORDER BY
       CASE WHEN username = ? COLLATE NOCASE THEN 0 ELSE 1 END,
       username COLLATE NOCASE
     LIMIT ?`,
  )
    .bind(
      context.get('authUserId'),
      context.get('authUserId'),
      context.get('authUserId'),
      `%${escapedQuery}%`,
      `%${escapedQuery}%`,
      query.toLowerCase(),
      limit,
    )
    .all<{
      id: string;
      username: string;
      display_name: string;
      avatar_url: string | null;
      is_verified: number;
      role: 'user' | 'admin';
    }>();
  if (!result.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de rechercher les utilisateurs.');
  }

  const users = z.array(z.object({
    id: z.string().min(1),
    username: z.string().min(3),
    displayName: z.string().min(1),
    isVerified: z.boolean(),
    role: z.enum(['user', 'admin']),
    avatarUrl: z.string().url().nullable(),
  })).parse(result.results.map((user) => ({
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    isVerified: user.is_verified === 1,
    role: user.role,
    avatarUrl: user.avatar_url,
  })));
  return context.json({ data: { users } });
});

export default usersRoutes;
