const CODE_DIGITS = 6;
const CODE_RANGE = 10 ** CODE_DIGITS;
const MAX_RANDOM_VALUE = 0x1_0000_0000;
const ACCEPTED_RANDOM_RANGE = Math.floor(MAX_RANDOM_VALUE / CODE_RANGE) * CODE_RANGE;

export const AUTH_CODE_LIFETIME_MS = 10 * 60 * 1000;
export const AUTH_CODE_RESEND_DELAY_MS = 60 * 1000;
export const AUTH_CODE_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

export function generateAuthCode(): string {
  const randomValue = new Uint32Array(1);
  do {
    crypto.getRandomValues(randomValue);
  } while (randomValue[0] >= ACCEPTED_RANDOM_RANGE);
  return String(randomValue[0] % CODE_RANGE).padStart(CODE_DIGITS, '0');
}

export async function hashAuthCode(
  secret: string,
  purpose: 'verification' | 'password-reset',
  id: string,
  code: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${purpose}:${id}:${code}`),
  );
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function generateAuthCodeSalt(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
}

export async function hashPasswordResetCode(code: string, salt: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`password-reset:${salt}:${code}`),
  );
  return bytesToHex(new Uint8Array(digest));
}

export function generatePasswordResetToken(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function hashPasswordResetToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return bytesToHex(new Uint8Array(digest));
}

export function constantTimeHexEqual(left: string, right: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(left) || !/^[0-9a-f]{64}$/.test(right)) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

export function maskEmail(email: string | null): string | null {
  if (!email) return null;
  const separator = email.lastIndexOf('@');
  if (separator <= 0) return null;
  return `${email.slice(0, 1)}***${email.slice(separator)}`;
}
