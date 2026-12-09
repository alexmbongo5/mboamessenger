const encoder = new TextEncoder();

async function signingKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  try {
    return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

type MediaUrlPurpose = 'upload' | 'read' | 'thumbnail-upload';

function payload(purpose: MediaUrlPurpose, mediaId: string, userId: string, expiresAt: number): Uint8Array {
  return encoder.encode([purpose, mediaId, userId, expiresAt].join('\n'));
}

export async function signMediaUrl(
  purpose: MediaUrlPurpose,
  mediaId: string,
  userId: string,
  expiresAt: number,
  secret: string,
): Promise<string> {
  const signature = await crypto.subtle.sign(
    'HMAC',
    await signingKey(secret),
    payload(purpose, mediaId, userId, expiresAt),
  );
  return encodeBase64Url(new Uint8Array(signature));
}

export async function verifyMediaUrl(
  purpose: MediaUrlPurpose,
  mediaId: string,
  userId: string,
  expiresAt: number,
  signature: string,
  secret: string,
): Promise<boolean> {
  const bytes = decodeBase64Url(signature);
  if (!bytes) return false;
  return crypto.subtle.verify(
    'HMAC',
    await signingKey(secret),
    bytes,
    payload(purpose, mediaId, userId, expiresAt),
  );
}
