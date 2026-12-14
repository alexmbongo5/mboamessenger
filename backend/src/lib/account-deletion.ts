import type { WorkerBindings } from '../env';
import { invalidateConversationRecipientCache, invalidateUserContactCache } from './realtime-cache';
import { revokeUserWebSockets } from './session';

type AccountDeletionJob = {
  user_id: string;
  avatar_key: string | null;
  attempts: number;
};

export async function purgeAccountPushDeliveryState(
  env: WorkerBindings,
  userId: string,
): Promise<void> {
  const namespace = env.PUSH_DELIVERIES;
  if (!namespace) return;
  const response = await namespace.get(namespace.idFromName(userId)).fetch(
    new Request('https://push-delivery-registry/purge', { method: 'DELETE' }),
  );
  if (!response.ok) throw new Error('Push delivery registry rejected account purge.');
}

async function processAccountDeletion(
  env: WorkerBindings,
  userId: string,
  avatarKey: string | null,
): Promise<void> {
  const user = await env.DB.prepare(
    'SELECT 1 AS pending FROM users WHERE id = ? AND deleted_at IS NOT NULL LIMIT 1',
  ).bind(userId).first<{ pending: number }>();
  if (!user) {
    const completed = await env.DB.prepare(
      'UPDATE account_deletion_jobs SET completed_at = COALESCE(completed_at, ?) WHERE user_id = ?',
    ).bind(new Date().toISOString(), userId).run();
    if (!completed.success) throw new Error('D1 could not complete a missing-account deletion.');
    return;
  }

  const [
    memberships,
    directContacts,
    statuses,
    stories,
    storyUploads,
    postMedia,
    postUploads,
    messageMedia,
    avatarUploads,
  ] =
    await Promise.all([
      env.DB.prepare('SELECT conversation_id FROM participants WHERE user_id = ?')
        .bind(userId).all<{ conversation_id: string }>(),
      env.DB.prepare(
        `SELECT DISTINCT peer.user_id
         FROM participants AS mine
         JOIN conversations AS conversation
           ON conversation.id = mine.conversation_id AND conversation.type = 'direct'
         JOIN participants AS peer
           ON peer.conversation_id = conversation.id AND peer.user_id != mine.user_id
         WHERE mine.user_id = ?`,
      ).bind(userId).all<{ user_id: string }>(),
      env.DB.prepare('SELECT media_key FROM status_updates WHERE user_id = ? AND media_key IS NOT NULL')
        .bind(userId).all<{ media_key: string }>(),
      env.DB.prepare('SELECT media_key FROM stories WHERE user_id = ? AND media_key IS NOT NULL')
        .bind(userId).all<{ media_key: string }>(),
      env.DB.prepare('SELECT media_key, thumbnail_key FROM story_uploads WHERE user_id = ?')
        .bind(userId).all<{ media_key: string; thumbnail_key: string | null }>(),
      env.DB.prepare(
        `SELECT media.media_key, media.thumbnail_key
         FROM post_media AS media
         JOIN posts ON posts.id = media.post_id
         WHERE posts.author_id = ?`,
      ).bind(userId).all<{ media_key: string; thumbnail_key: string | null }>(),
      env.DB.prepare(
        'SELECT media_key, thumbnail_key FROM post_media_uploads WHERE owner_id = ?',
      ).bind(userId).all<{ media_key: string; thumbnail_key: string | null }>(),
      env.DB.prepare('SELECT media_key, thumb_key FROM media WHERE owner_id = ?')
        .bind(userId).all<{ media_key: string; thumb_key: string | null }>(),
      env.DB.prepare('SELECT avatar_key FROM profile_avatar_uploads WHERE user_id = ?')
        .bind(userId).all<{ avatar_key: string }>(),
    ]);

  if (
    !memberships.success || !directContacts.success || !statuses.success || !stories.success
    || !storyUploads.success || !postMedia.success || !postUploads.success
    || !messageMedia.success || !avatarUploads.success
  ) {
    throw new Error('D1 could not list account deletion data.');
  }

  await revokeUserWebSockets(env, userId, { code: 4004, reason: 'Account deleted' });
  await purgeAccountPushDeliveryState(env, userId);
  const invalidations: Array<() => Promise<void>> = [
    () => invalidateUserContactCache(env, userId),
    ...memberships.results.map(({ conversation_id }) =>
      () => invalidateConversationRecipientCache(env, conversation_id)),
    ...directContacts.results.map(({ user_id }) =>
      () => invalidateUserContactCache(env, user_id)),
  ];
  for (let index = 0; index < invalidations.length; index += 25) {
    await Promise.all(invalidations.slice(index, index + 25).map((invalidate) => invalidate()));
  }

  const mediaKeys = new Set([
    ...statuses.results.map(({ media_key }) => media_key),
    ...stories.results.map(({ media_key }) => media_key),
    ...storyUploads.results.flatMap(({ media_key, thumbnail_key }) =>
      thumbnail_key ? [media_key, thumbnail_key] : [media_key]),
    ...postMedia.results.flatMap(({ media_key, thumbnail_key }) =>
      thumbnail_key ? [media_key, thumbnail_key] : [media_key]),
    ...postUploads.results.flatMap(({ media_key, thumbnail_key }) =>
      thumbnail_key ? [media_key, thumbnail_key] : [media_key]),
    ...messageMedia.results.flatMap(({ media_key, thumb_key }) =>
      thumb_key ? [media_key, thumb_key] : [media_key]),
    ...avatarUploads.results.map(({ avatar_key }) => avatar_key),
    ...(avatarKey ? [avatarKey] : []),
  ]);
  const mediaKeyList = [...mediaKeys];
  for (let index = 0; index < mediaKeyList.length; index += 100) {
    await env.STATUS_MEDIA.delete(mediaKeyList.slice(index, index + 100));
  }

  const results = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM conversations
       WHERE created_by = ?
         AND NOT EXISTS (
           SELECT 1 FROM participants AS peer
           WHERE peer.conversation_id = conversations.id AND peer.user_id != ?
         )`,
    ).bind(userId, userId),
    env.DB.prepare(
      `UPDATE conversations
       SET created_by = (
         SELECT peer.user_id FROM participants AS peer
         WHERE peer.conversation_id = conversations.id AND peer.user_id != ?
         ORDER BY CASE peer.role WHEN 'admin' THEN 0 ELSE 1 END, peer.joined_at
         LIMIT 1
       )
       WHERE created_by = ?
         AND EXISTS (
           SELECT 1 FROM participants AS peer
           WHERE peer.conversation_id = conversations.id AND peer.user_id != ?
         )`,
    ).bind(userId, userId, userId),
    env.DB.prepare('DELETE FROM messages WHERE sender_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM participants WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM users WHERE id = ? AND deleted_at IS NOT NULL').bind(userId),
    env.DB.prepare(
      'UPDATE account_deletion_jobs SET completed_at = ?, last_error = NULL WHERE user_id = ?',
    ).bind(new Date().toISOString(), userId),
  ]);
  if (results.some((result) => !result.success)) {
    throw new Error('D1 could not finish deleting the account data.');
  }
}

export async function processPendingAccountDeletions(env: WorkerBindings): Promise<void> {
  const now = Date.now();
  const jobs = await env.DB.prepare(
    `SELECT user_id, avatar_key, attempts FROM account_deletion_jobs
     WHERE completed_at IS NULL AND next_attempt_at <= ?
     ORDER BY created_at LIMIT 5`,
  ).bind(now).all<AccountDeletionJob>();
  if (!jobs.success) throw new Error('D1 could not list pending account deletion jobs.');

  for (const job of jobs.results) {
    try {
      await processAccountDeletion(env, job.user_id, job.avatar_key);
    } catch (error) {
      const attempts = job.attempts + 1;
      const retryAt = Date.now() + Math.min(60 * 60_000, 1000 * 2 ** Math.min(attempts, 12));
      const result = await env.DB.prepare(
        `UPDATE account_deletion_jobs
         SET attempts = ?, next_attempt_at = ?, last_error = ?
         WHERE user_id = ? AND completed_at IS NULL`,
      ).bind(
        attempts,
        retryAt,
        error instanceof Error ? error.message.slice(0, 500) : 'Unknown cleanup failure.',
        job.user_id,
      ).run();
      if (!result.success) throw new Error('D1 could not schedule an account deletion retry.');
      console.error('Account deletion cleanup will be retried.', {
        userId: job.user_id,
        attempt: attempts,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }
}
