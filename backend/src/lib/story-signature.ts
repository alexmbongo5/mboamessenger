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

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  try {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/') + '=';
    return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function uploadPayload(
  storyId: string,
  userId: string,
  mediaKey: string,
  contentType: string,
  expiresAt: number,
): Uint8Array {
  return encoder.encode([storyId, userId, mediaKey, contentType, expiresAt].join('\n'));
}

export async function signStoryUpload(
  storyId: string,
  userId: string,
  mediaKey: string,
  contentType: string,
  expiresAt: number,
  secret: string,
): Promise<string> {
  const signature = await crypto.subtle.sign(
    'HMAC',
    await signingKey(secret),
    uploadPayload(storyId, userId, mediaKey, contentType, expiresAt),
  );
  return base64Url(new Uint8Array(signature));
}

export async function verifyStoryUploadSignature(
  storyId: string,
  userId: string,
  mediaKey: string,
  contentType: string,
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
    uploadPayload(storyId, userId, mediaKey, contentType, expiresAt),
  );
}
