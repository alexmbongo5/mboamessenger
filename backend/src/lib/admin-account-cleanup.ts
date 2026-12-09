import type { WorkerBindings } from '../env';

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export async function purgeExpiredAdminAccounts(env: WorkerBindings): Promise<void> {
  const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
  const expired = await env.DB.prepare(
    `SELECT id, username, avatar_url
     FROM users
     WHERE deleted_at IS NOT NULL AND deleted_at <= ?
       AND username != 'mboa.messenger'
     ORDER BY deleted_at LIMIT 25`,
  ).bind(cutoff).all<{ id: string; username: string; avatar_url: string | null }>();
  if (!expired.success) throw new Error('D1 could not list expired administrator account deletions.');

  for (const user of expired.results) {
    const [stories, statuses, postMedia, postUploads] = await Promise.all([
      env.DB.prepare('SELECT media_key FROM stories WHERE user_id = ? AND media_key IS NOT NULL')
        .bind(user.id).all<{ media_key: string }>(),
      env.DB.prepare('SELECT media_key FROM status_updates WHERE user_id = ? AND media_key IS NOT NULL')
        .bind(user.id).all<{ media_key: string }>(),
      env.DB.prepare(
        'SELECT media_key, thumbnail_key FROM post_media WHERE post_id IN (SELECT id FROM posts WHERE author_id = ?)',
      ).bind(user.id).all<{ media_key: string; thumbnail_key: string | null }>(),
      env.DB.prepare('SELECT media_key, thumbnail_key FROM post_media_uploads WHERE owner_id = ?')
        .bind(user.id).all<{ media_key: string; thumbnail_key: string | null }>(),
    ]);
    if (!stories.success || !statuses.success || !postMedia.success || !postUploads.success) {
      throw new Error('D1 could not list account media for permanent deletion.');
    }
    const avatarId = user.avatar_url?.match(/\/api\/profile-avatars\/[^/]+\/([0-9a-f-]{36})$/)?.[1];
    const mediaKeys = [
      ...stories.results.map((row) => row.media_key),
      ...statuses.results.map((row) => row.media_key),
      ...postMedia.results.flatMap((row) => [row.media_key, ...(row.thumbnail_key ? [row.thumbnail_key] : [])]),
      ...postUploads.results.flatMap((row) => [row.media_key, ...(row.thumbnail_key ? [row.thumbnail_key] : [])]),
      ...(avatarId ? [`profile-avatars/${user.id}/${avatarId}`] : []),
    ];
    await Promise.all(mediaKeys.map((key) => env.STATUS_MEDIA.delete(key)));

    const tombstoneUsername = `deleted.${user.id.replace(/-/g, '')}`;
    const randomBytes = crypto.getRandomValues(new Uint8Array(48));
    const invalidatedHash = `pbkdf2-sha256$100000$${btoa(String.fromCharCode(...randomBytes.slice(0, 16))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')}$${btoa(String.fromCharCode(...randomBytes.slice(16))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')}`;
    const results = await env.DB.batch([
      env.DB.prepare('DELETE FROM stories WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM story_uploads WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM story_views WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM status_updates WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM posts WHERE author_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM post_comments WHERE author_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM post_likes WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM post_reports WHERE reporter_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM post_shares WHERE shared_by = ?').bind(user.id),
      env.DB.prepare('DELETE FROM post_notifications WHERE recipient_id = ? OR actor_id = ?').bind(user.id, user.id),
      env.DB.prepare('DELETE FROM post_media_uploads WHERE owner_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM blocks WHERE blocker_id = ? OR blocked_id = ?').bind(user.id, user.id),
      env.DB.prepare('DELETE FROM push_tokens WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM story_privacy WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM story_privacy_members WHERE user_id = ? OR member_id = ?').bind(user.id, user.id),
      env.DB.prepare(
        `UPDATE users SET username = ?, display_name = 'Compte supprimé', phone_number = ?,
           email = NULL, email_verifie = 0, avatar_url = NULL, about = NULL,
           password_hash = ?, is_verified = 0, role = 'user'
         WHERE id = ? AND deleted_at IS NOT NULL`,
      ).bind(tombstoneUsername, `internal:deleted:${user.id}`, invalidatedHash, user.id),
    ]);
    if (results.some((result) => !result.success)) {
      throw new Error('D1 could not permanently anonymize an expired account.');
    }
  }
}
