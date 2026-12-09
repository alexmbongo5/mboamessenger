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
