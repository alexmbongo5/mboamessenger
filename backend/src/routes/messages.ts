import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables, WorkerBindings } from '../env';
import { ApiError } from '../errors';
import { deleteMessages } from '../lib/message-deletion';
import { authenticationMiddleware } from './auth';

const deletionScopeSchema = z.enum(['me', 'all']);
const bulkDeleteSchema = z.object({
  ids: z.array(z.string().min(1).max(100)).min(1).max(100)
    .refine((ids) => new Set(ids).size === ids.length, 'Les identifiants doivent être uniques.'),
  scope: deletionScopeSchema,
});

const messageRoutes = new Hono<{
  Bindings: WorkerBindings;
  Variables: AuthVariables;
}>();

messageRoutes.use('*', authenticationMiddleware<WorkerBindings>());

messageRoutes.delete('/:messageId', async (context) => {
  const rawScope = context.req.query('scope');
  const scope = deletionScopeSchema.safeParse(rawScope);
  if (!scope.success) {
    throw new ApiError(400, 'INVALID_DELETE_SCOPE', 'La portée doit être « me » ou « all ».');
  }
  const expectedConversationId = context.req.query('conversationId');
  const result = await deleteMessages(
    context.env,
    context.executionCtx,
    context.get('authUserId'),
    [context.req.param('messageId')],
    scope.data,
    expectedConversationId,
  );
  if (result.refused.length) {
    const refusal = result.refused[0];
    throw new ApiError(
      refusal.reason === 'MESSAGE_NOT_FOUND' ? 404 : 403,
      refusal.reason,
      refusal.reason === 'DELETE_WINDOW_EXPIRED'
        ? 'Le délai pour supprimer ce message pour tous est dépassé.'
        : 'Tu ne peux pas supprimer ce message avec cette portée.',
    );
  }
  return context.json({
    data: { messageIds: result.deleted, scope: result.scope, deleted: true, refused: [] },
  });
});

messageRoutes.post('/bulk-delete', async (context) => {
  let rawBody: unknown;
  try {
    rawBody = await context.req.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ApiError(400, 'INVALID_REQUEST', 'Le corps de la requête est invalide.');
  }
  const input = bulkDeleteSchema.safeParse(rawBody);
  if (!input.success) {
    throw new ApiError(400, 'INVALID_REQUEST', 'Choisis entre 1 et 100 messages et une portée de suppression valide.');
  }
  const result = await deleteMessages(
    context.env,
    context.executionCtx,
    context.get('authUserId'),
    input.data.ids,
    input.data.scope,
  );
  return context.json({
    data: {
      messageIds: result.deleted,
      scope: result.scope,
      deleted: true,
      refused: result.refused,
    },
  });
});

export default messageRoutes;
