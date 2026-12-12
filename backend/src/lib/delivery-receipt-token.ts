import { z } from 'zod';

const receiptClaimsSchema = z.object({
  version: z.literal(1),
  conversationId: z.string().min(1).max(100),
  messageId: z.string().min(1).max(100),
  recipientId: z.string().min(1).max(100),
  sequence: z.number().int().positive().safe(),
  issuedAt: z.number().int().positive().safe(),
  issuedAtMs: z.number().int().positive().safe(),
  expiresAt: z.number().int().positive().safe(),
});

export type DeliveryReceiptClaims = z.infer<typeof receiptClaimsSchema>;

const maximumLifetimeSeconds = 7 * 24 * 60 * 60;
const encoder = new TextEncoder();

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

async function getSigningKey(secret: string): Promise<CryptoKey> {
  if (secret.length < 32) throw new Error('DELIVERY_RECEIPT_SECRET must contain at least 32 characters.');
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function createDeliveryReceiptToken(
  secret: string,
  input: Omit<DeliveryReceiptClaims, 'version' | 'issuedAt' | 'issuedAtMs' | 'expiresAt'>,
  nowSeconds?: number,
): Promise<{ token: string; claims: DeliveryReceiptClaims }> {
  const issuedAtMs = nowSeconds === undefined ? Date.now() : nowSeconds * 1000;
  const issuedAt = Math.floor(issuedAtMs / 1000);
  const claims = receiptClaimsSchema.parse({
    ...input,
    version: 1,
    issuedAt,
    issuedAtMs,
    expiresAt: issuedAt + maximumLifetimeSeconds,
  });
  const payload = encodeBase64Url(encoder.encode(JSON.stringify(claims)));
  const key = await getSigningKey(secret);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return { token: `${payload}.${encodeBase64Url(new Uint8Array(signature))}`, claims };
}

export async function verifyDeliveryReceiptToken(
  secret: string,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<DeliveryReceiptClaims | null> {
  if (token.length > 4096) return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const signatureBytes = decodeBase64Url(signature);
  if (!signatureBytes) return null;
  const key = await getSigningKey(secret);
  const valid = await crypto.subtle.verify('HMAC', key, signatureBytes, encoder.encode(payload));
  if (!valid) return null;

  const payloadBytes = decodeBase64Url(payload);
  if (!payloadBytes) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = receiptClaimsSchema.safeParse(parsedJson);
  if (!parsed.success) return null;
  if (
    parsed.data.issuedAt > nowSeconds + 60 ||
    parsed.data.issuedAtMs > (nowSeconds + 60) * 1000 ||
    parsed.data.issuedAtMs < parsed.data.issuedAt * 1000 ||
    parsed.data.issuedAtMs >= (parsed.data.issuedAt + 1) * 1000 ||
    parsed.data.expiresAt <= nowSeconds ||
    parsed.data.expiresAt <= parsed.data.issuedAt ||
    parsed.data.expiresAt - parsed.data.issuedAt > maximumLifetimeSeconds
  ) return null;
  return parsed.data;
}
