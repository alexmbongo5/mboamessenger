const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  try {
    const binary = atob(base64);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

async function getSigningKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function signStatusMedia(
  statusId: string,
  expiresAt: number,
  secret: string,
): Promise<string> {
  const key = await getSigningKey(secret);
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${statusId}\n${expiresAt}`),
  );
  return toBase64Url(new Uint8Array(signature));
}

export async function verifyStatusMediaSignature(
  statusId: string,
  expiresAt: number,
  signature: string,
  secret: string,
): Promise<boolean> {
  const decodedSignature = fromBase64Url(signature);
  if (!decodedSignature) return false;
  const key = await getSigningKey(secret);
  return crypto.subtle.verify(
    'HMAC',
    key,
    decodedSignature,
    encoder.encode(`${statusId}\n${expiresAt}`),
  );
}
