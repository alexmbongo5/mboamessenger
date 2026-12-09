const HASH_ALGORITHM = 'pbkdf2-sha256';
// Cloudflare Workers WebCrypto supports at most 100,000 PBKDF2 iterations.
const ITERATIONS = 100_000;
const SALT_LENGTH = 16;
const HASH_LENGTH = 32;
const encoder = new TextEncoder();

function encodeBase64Url(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('Invalid password hash encoding.');
  }
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function derivePassword(password: string, salt: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt,
      iterations: ITERATIONS,
    },
    key,
    HASH_LENGTH * 8,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
  const hash = await derivePassword(password, salt);
  return `${HASH_ALGORITHM}$${ITERATIONS}$${encodeBase64Url(salt)}$${encodeBase64Url(hash)}`;
}

export async function verifyPassword(password: string, encodedHash: string): Promise<boolean> {
  const [algorithm, iterationText, saltText, hashText, ...extraParts] = encodedHash.split('$');
  const iterations = Number(iterationText);
  if (
    algorithm !== HASH_ALGORITHM ||
    iterationText !== String(ITERATIONS) ||
    iterations !== ITERATIONS ||
    !saltText ||
    !hashText ||
    extraParts.length > 0
  ) {
    throw new Error('Invalid stored password hash.');
  }

  const salt = decodeBase64Url(saltText);
  const expectedHash = decodeBase64Url(hashText);
  if (salt.length !== SALT_LENGTH || expectedHash.length !== HASH_LENGTH) {
    throw new Error('Invalid stored password hash.');
  }

  const actualHash = await derivePassword(password, salt);
  let difference = 0;
  for (let index = 0; index < HASH_LENGTH; index += 1) {
    difference |= actualHash[index] ^ expectedHash[index];
  }
  return difference === 0;
}
