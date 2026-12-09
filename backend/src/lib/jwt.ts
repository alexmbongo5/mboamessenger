import { errors, jwtVerify, SignJWT } from 'jose';
import { ApiError } from '../errors';

const ISSUER = 'mboa-messenger';
const AUDIENCE = 'mboa-mobile';
const TOKEN_LIFETIME = '7d';
const encoder = new TextEncoder();

function getSigningKey(secret: string | undefined): Uint8Array {
  if (!secret || encoder.encode(secret).byteLength < 32) {
    throw new ApiError(500, 'AUTH_NOT_CONFIGURED', 'Le service d’authentification est indisponible.');
  }
  return encoder.encode(secret);
}

export function assertJwtConfiguration(secret: string | undefined): void {
  getSigningKey(secret);
}

export async function createAccessToken(
  userId: string,
  secret: string | undefined,
  tokenVersion = 0,
  role: 'user' | 'admin' = 'user',
): Promise<string> {
  return new SignJWT({ token_version: tokenVersion, role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(TOKEN_LIFETIME)
    .sign(getSigningKey(secret));
}

export type AccessTokenClaims = {
  userId: string;
  tokenVersion: number;
  role: 'user' | 'admin';
};

export async function verifyAccessTokenClaims(
  token: string,
  secret: string | undefined,
): Promise<AccessTokenClaims | null> {
  const key = getSigningKey(secret);
  try {
    const { payload } = await jwtVerify(token, key, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['HS256'],
    });
    if (typeof payload.sub !== 'string') return null;
    const tokenVersion = payload.token_version ?? 0;
    if (!Number.isSafeInteger(tokenVersion) || Number(tokenVersion) < 0) return null;
    const role = payload.role ?? 'user';
    if (role !== 'user' && role !== 'admin') return null;
    return { userId: payload.sub, tokenVersion: Number(tokenVersion), role };
  } catch (error) {
    if (error instanceof errors.JOSEError) return null;
    throw error;
  }
}

export async function verifyAccessToken(
  token: string,
  secret: string | undefined,
): Promise<string | null> {
  return (await verifyAccessTokenClaims(token, secret))?.userId ?? null;
}
