const usernamePattern = /^[a-z0-9._]{3,20}$/i;
const publicHost = 'mboamessenger.com';

export function normalizeSharedUsername(value: string): string | null {
  let username: string;
  try {
    username = decodeURIComponent(value);
  } catch {
    return null;
  }
  return usernamePattern.test(username) ? username.toLowerCase() : null;
}

export function parseSharedAccountUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (url.protocol === 'https:' && url.hostname.toLowerCase() === publicHost) {
    const match = url.pathname.match(/^\/u\/([^/]+)\/?$/);
    return match ? normalizeSharedUsername(match[1]) : null;
  }

  if (url.protocol !== 'mboa:') return null;
  const pathParts = url.pathname.split('/').filter(Boolean);
  if (url.hostname.toLowerCase() === 'u' && pathParts.length === 1) {
    return normalizeSharedUsername(pathParts[0]);
  }
  if (!url.hostname && pathParts.length === 2 && pathParts[0].toLowerCase() === 'u') {
    return normalizeSharedUsername(pathParts[1]);
  }
  return null;
}

export function getPublicAccountUrl(username: string): string {
  const normalized = normalizeSharedUsername(username);
  if (!normalized) throw new Error('Invalid Mboa username.');
  return `https://${publicHost}/u/${encodeURIComponent(normalized)}`;
}

export function getAppAccountUrl(username: string): string {
  const normalized = normalizeSharedUsername(username);
  if (!normalized) throw new Error('Invalid Mboa username.');
  return `mboa://u/${encodeURIComponent(normalized)}`;
}

export function normalizePostId(value: string): string | null {
  try {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
      ? value.toLowerCase()
      : null;
  } catch {
    return null;
  }
}

export function parseSharedPostUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol === 'https:' && url.hostname.toLowerCase() === publicHost) {
    const match = url.pathname.match(/^\/p\/([^/]+)\/?$/);
    return match ? normalizePostId(match[1]) : null;
  }
  if (url.protocol !== 'mboa:') return null;
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.hostname.toLowerCase() === 'p' && parts.length === 1) return normalizePostId(parts[0]);
  if (!url.hostname && parts.length === 2 && parts[0].toLowerCase() === 'p') return normalizePostId(parts[1]);
  return null;
}

export function getPublicPostUrl(postId: string): string {
  const normalized = normalizePostId(postId);
  if (!normalized) throw new Error('Invalid Mboa post id.');
  return `https://${publicHost}/p/${normalized}`;
}
