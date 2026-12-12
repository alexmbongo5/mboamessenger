import { Hono } from 'hono';
import { z } from 'zod';
import type { WorkerBindings } from '../env';
import { ApiError } from '../errors';
import { verifyDeliveryReceiptToken } from '../lib/delivery-receipt-token';

const receiptRoutes = new Hono<{ Bindings: WorkerBindings }>();

const requestSchema = z.object({
  token: z.string().min(1).max(4096),
  channel: z.enum(['android_data', 'ios_extension', 'ios_silent']),
});

receiptRoutes.post('/delivered', async (context) => {
  const input = requestSchema.safeParse(await context.req.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) return null;
    throw error;
  }));
  if (!input.success) {
    throw new ApiError(400, 'INVALID_RECEIPT', 'Le reçu de livraison est invalide.');
  }

  const secret = context.env.DELIVERY_RECEIPT_SECRET;
  if (!secret) {
    throw new ApiError(503, 'RECEIPTS_UNAVAILABLE', 'Les reçus de livraison ne sont pas configurés.');
  }
  const claims = await verifyDeliveryReceiptToken(secret, input.data.token);
  if (!claims) {
    throw new ApiError(404, 'RECEIPT_NOT_ACCEPTED', 'Le reçu de livraison n’a pas été accepté.');
  }

  const namespace = context.env.CONVERSATIONS;
  const id = namespace.idFromName(claims.conversationId);
  const response = await namespace.get(id, { locationHint: 'afr' }).fetch(
    new Request(
      `https://conversation-hub/api/conversations/${encodeURIComponent(claims.conversationId)}/record-signed-receipt`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...claims, channel: input.data.channel }),
      },
    ),
  );
  if (response.status === 429) {
    throw new ApiError(429, 'RECEIPT_RATE_LIMITED', 'Le reçu de livraison sera réessayé.');
  }
  if (!response.ok) {
    throw new ApiError(404, 'RECEIPT_NOT_ACCEPTED', 'Le reçu de livraison n’a pas été accepté.');
  }

  const result = z.object({ recorded: z.boolean() }).safeParse(await response.json());
  if (!result.success) throw new Error('The signed receipt response is invalid.');
  return context.json({ data: { recorded: result.data.recorded } });
});

export default receiptRoutes;
