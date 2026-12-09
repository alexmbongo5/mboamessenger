import type { Bindings } from '../env';

export const WEB_COOKIE_SESSION_MARKER = '__mboa_cookie_session__';
export const SESSION_COOKIE_NAME = '__Host-mboa-session';
export const CSRF_COOKIE_NAME = '__Host-mboa-csrf';
export const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

export function getCookieValue(request: Request, name: string): string | null {
  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return null;

  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

export function isFirstPartyWebSessionRequest(
  request: Request,
  env: Pick<Bindings, 'WEB_SESSION_ORIGIN' | 'WEB_API_ORIGIN'> | undefined,
): boolean {
  if (!env?.WEB_SESSION_ORIGIN || !env.WEB_API_ORIGIN) return false;
  return request.headers.get('Origin') === env.WEB_SESSION_ORIGIN
    && new URL(request.url).origin === env.WEB_API_ORIGIN;
}

export function createCsrfToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function cookie(name: string, value: string, maxAge: number): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export function sessionCookie(token: string): string {
  return cookie(SESSION_COOKIE_NAME, token, SESSION_MAX_AGE_SECONDS);
}

export function csrfCookie(token: string): string {
  return cookie(CSRF_COOKIE_NAME, token, SESSION_MAX_AGE_SECONDS);
}

export function clearedSessionCookies(): [string, string] {
  return [cookie(SESSION_COOKIE_NAME, '', 0), cookie(CSRF_COOKIE_NAME, '', 0)];
}

export function clearedSessionCookie(): string {
  return cookie(SESSION_COOKIE_NAME, '', 0);
}

