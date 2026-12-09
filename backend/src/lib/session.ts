import type { Bindings } from '../env';
import { verifyAccessTokenClaims, type AccessTokenClaims } from './jwt';

export async function verifyUserSessionClaims(
  token: string,
  secret: string | undefined,
  db: Bindings['DB'],
): Promise<AccessTokenClaims | null> {
  const claims = await verifyAccessTokenClaims(token, secret);
  if (!claims) return null;
  const user = await db.prepare(
    'SELECT token_version, role, deleted_at FROM users WHERE id = ? LIMIT 1',
  ).bind(claims.userId).first<{
    token_version: number;
    role: 'user' | 'admin';
    deleted_at: string | null;
  }>();
  return user && user.deleted_at === null
    && user.token_version === claims.tokenVersion
    && user.role === claims.role
    ? claims
    : null;
}

export async function revokeUserWebSockets(env: Bindings, userId: string): Promise<void> {
  const namespace = env.CONVERSATIONS;
  if (!namespace) return;
  const conversations = await env.DB.prepare(
    'SELECT DISTINCT conversation_id FROM participants WHERE user_id = ?',
  ).bind(userId).all<{ conversation_id: string }>();
  if (!conversations.success) throw new Error('D1 could not list user conversations for revocation.');
  const objectNames = [
    `user:${userId}`,
    ...conversations.results.map(({ conversation_id }) => conversation_id),
  ];
  const results = await Promise.allSettled(objectNames.map(async (name) => {
    const id = namespace.idFromName(name);
    const response = await namespace.get(id).fetch(
      new Request('https://conversation-hub/api/conversations/revoke-user', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId }),
      }),
    );
    if (!response.ok) throw new Error('Durable Object rejected session revocation.');
  }));
  if (results.some((result) => result.status === 'rejected')) {
    throw new Error('Some Durable Objects could not revoke the user sockets.');
  }
}
