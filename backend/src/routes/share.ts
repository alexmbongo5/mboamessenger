import { Hono } from 'hono';
import type { WorkerBindings } from '../env';

const usernamePattern = /^[a-z0-9._]{3,20}$/i;
const downloadObjectKey = 'downloads/mboa-messenger.apk';
const shareLimitWindowMs = 60_000;
const shareLimitRequests = 60;
const shareRateBuckets = new Map<string, { startedAt: number; count: number }>();

const shareRoutes = new Hono<{ Bindings: WorkerBindings }>();

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character] ?? character);
}

function isRateLimited(ipAddress: string): boolean {
  const now = Date.now();
  for (const [key, bucket] of shareRateBuckets) {
    if (bucket.startedAt + shareLimitWindowMs <= now) shareRateBuckets.delete(key);
  }
  const bucket = shareRateBuckets.get(ipAddress);
  if (!bucket || bucket.startedAt + shareLimitWindowMs <= now) {
    if (shareRateBuckets.size >= 2_000) {
      const oldest = shareRateBuckets.keys().next().value;
      if (oldest) shareRateBuckets.delete(oldest);
    }
    shareRateBuckets.set(ipAddress, { startedAt: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > shareLimitRequests;
}

function shareErrorPage(title: string, message: string, status: number): Response {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  return new Response(
    `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle} · Mboa</title><meta name="robots" content="noindex"></head><body style="margin:0;background:#f4f7f4;color:#163b28;font:16px system-ui,sans-serif"><main style="box-sizing:border-box;max-width:520px;margin:12vh auto;padding:32px;text-align:center;background:#fff;border-radius:20px"><h1>${safeTitle}</h1><p>${safeMessage}</p><a href="https://mboamessenger.com" style="display:inline-flex;min-height:52px;align-items:center;padding:0 24px;border-radius:12px;background:#14532d;color:#fff;text-decoration:none">Mboa Messenger</a></main></body></html>`,
    {
      status,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    },
  );
}

function signingFingerprints(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((fingerprint) => fingerprint.trim().replace(/:/g, '').toUpperCase())
    .filter((fingerprint) => /^[A-F0-9]{64}$/.test(fingerprint))
    .map((fingerprint) => fingerprint.match(/.{2}/g)?.join(':') ?? fingerprint);
}

shareRoutes.get('/.well-known/apple-app-site-association', (context) => {
  const teamId = (context.env.IOS_TEAM_ID ?? '').trim().replace(/[^A-Z0-9]/gi, '').toUpperCase();
  if (!teamId) return context.json({ applinks: { apps: [], details: [] } }, 200, { 'Cache-Control': 'no-store' });
  return context.json(
    {
      applinks: {
        apps: [],
        details: [{
          appID: `${teamId}.com.mboa.messenger`,
          paths: ['/u/*', '/p/*'],
        }],
      },
      webcredentials: { apps: [`${teamId}.com.mboa.messenger`] },
    },
    200,
    { 'Cache-Control': 'public, max-age=3600' },
  );
});

shareRoutes.get('/.well-known/assetlinks.json', (context) => {
  const fingerprints = signingFingerprints(context.env.ANDROID_SHA256_CERT_FINGERPRINT);
  return context.json(
    fingerprints.length
      ? [{
          relation: ['delegate_permission/common.handle_all_urls'],
          target: {
            namespace: 'android_app',
            package_name: 'com.mboa.messenger',
            sha256_cert_fingerprints: fingerprints,
          },
        }]
      : [],
    200,
    {
      'Cache-Control': fingerprints.length ? 'public, max-age=3600' : 'no-store',
    },
  );
});

shareRoutes.get('/download/android/file', async (context) => {
  const object = await context.env.STATUS_MEDIA.get(downloadObjectKey);
  if (!object) {
    return shareErrorPage(
      'Téléchargement bientôt disponible',
      'La version Android n’est pas encore publiée en téléchargement direct. Réessaie plus tard ou demande le lien d’installation à la personne qui t’a partagé son compte.',
      503,
    );
  }
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('Content-Type', 'application/vnd.android.package-archive');
  headers.set('Content-Disposition', 'attachment; filename="mboa-messenger.apk"');
  headers.set('Cache-Control', 'public, max-age=3600');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(object.body, { headers });
});

shareRoutes.get('/download/android', (context) => {
  const fileUrl = `${new URL(context.req.url).origin}/download/android/file`;
  return new Response(
    `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Télécharger Mboa Messenger</title><meta name="robots" content="noindex"></head><body style="margin:0;background:#f4f7f4;color:#173c29;font:16px system-ui,sans-serif"><main style="box-sizing:border-box;max-width:520px;margin:12vh auto;padding:32px;text-align:center;background:#fff;border-radius:20px"><h1>Télécharger Mboa Messenger</h1><p>Après le téléchargement, Android peut demander d’autoriser temporairement l’installation d’applications depuis cette source. Active cette autorisation dans les réglages affichés, installe Mboa, puis désactive-la si tu le souhaites.</p><a href="${escapeHtml(fileUrl)}" style="display:inline-flex;min-height:56px;align-items:center;padding:0 24px;border-radius:12px;background:#14532d;color:#fff;text-decoration:none">Télécharger l’APK Android</a></main></body></html>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
});

shareRoutes.get('/p/:postId', async (context) => {
  const postId = context.req.param('postId');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(postId)) {
    return shareErrorPage('Lien Mboa invalide', 'Vérifie le lien reçu et réessaie.', 404);
  }
  const url = new URL(context.req.url);
  const cacheKey = new Request(`${url.origin}/__mboa_share_cache/p/${encodeURIComponent(postId.toLowerCase())}`);
  const cache = typeof caches === 'undefined' ? undefined : caches.default;
  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }
  const post = await context.env.DB.prepare(
    `SELECT p.id, p.body, p.caption, p.deleted_at, u.display_name
     FROM posts AS p JOIN users AS u ON u.id = p.author_id
     WHERE p.id = ? AND p.deleted_at IS NULL AND u.deleted_at IS NULL LIMIT 1`,
  ).bind(postId).first<{ id: string; body: string | null; caption: string | null; deleted_at: string | null; display_name: string }>();
  if (!post) {
    const notFound = shareErrorPage('Publication introuvable', 'Cette publication n’est plus disponible.', 404);
    if (cache) context.executionCtx.waitUntil(cache.put(cacheKey, notFound.clone()));
    return notFound;
  }
  const media = await context.env.DB.prepare(
    `SELECT id, media_type, thumbnail_key
     FROM post_media WHERE post_id = ? ORDER BY id LIMIT 1`,
  ).bind(post.id).first<{ id: string; media_type: 'image' | 'video'; thumbnail_key: string | null }>();
  const title = `${post.display_name} sur Mboa`;
  const description = (post.body || post.caption || 'Publication partagée sur Mboa').slice(0, 300);
  const publicUrl = `https://mboamessenger.com/p/${encodeURIComponent(post.id)}`;
  const appUrl = `mboa://p/${encodeURIComponent(post.id)}`;
  const imageUrl = media
    ? `${url.origin}/api/posts/media/${encodeURIComponent(media.id)}${media.thumbnail_key ? '?thumbnail=1' : ''}`
    : `${url.origin}/mboa-logo.png`;
  const androidDownloadUrl = context.env.ANDROID_DOWNLOAD_URL || 'https://mboamessenger.com/download/android';
  const iosStoreUrl = context.env.IOS_APP_STORE_URL ?? '';
  const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><meta name="description" content="${escapeHtml(description)}"><meta property="og:type" content="article"><meta property="og:title" content="${escapeHtml(title)}"><meta property="og:description" content="${escapeHtml(description)}"><meta property="og:url" content="${escapeHtml(publicUrl)}"><meta property="og:image" content="${escapeHtml(imageUrl)}"><meta name="twitter:card" content="${media ? 'summary_large_image' : 'summary'}"></head><body style="margin:0;background:#f4f7f4;color:#173c29;font:16px system-ui,sans-serif"><main style="max-width:520px;margin:12vh auto;padding:32px;text-align:center;background:#fff;border-radius:24px"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p><a id="download" href="${escapeHtml(androidDownloadUrl)}" style="display:inline-flex;min-height:56px;align-items:center;padding:0 24px;border-radius:14px;background:#14532d;color:#fff;text-decoration:none">Ouvrir Mboa</a></main><script>if(!sessionStorage.getItem('mboa-post-open-attempted')){sessionStorage.setItem('mboa-post-open-attempted','1');location.href=${JSON.stringify(appUrl)};}const store=${JSON.stringify(iosStoreUrl)};if(/iPhone|iPad|iPod/i.test(navigator.userAgent)&&store){const button=document.getElementById('download');button.href=store;button.textContent='Télécharger sur l’App Store';}</script></body></html>`;
  const response = new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=60',
      'X-Content-Type-Options': 'nosniff',
    },
  });
  if (cache) context.executionCtx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
});

shareRoutes.get('/u/:username', async (context) => {
  const ipAddress = context.req.header('cf-connecting-ip') ?? 'unknown';
  if (isRateLimited(ipAddress)) {
    return shareErrorPage('Réessaie plus tard', 'Trop de demandes. Réessaie dans une minute.', 429);
  }

  const username = context.req.param('username');
  if (!usernamePattern.test(username)) {
    return shareErrorPage('Lien Mboa invalide', 'Vérifie le lien reçu et réessaie.', 404);
  }

  const url = new URL(context.req.url);
  const cacheKey = new Request(`${url.origin}/__mboa_share_cache/u/${encodeURIComponent(username.toLowerCase())}`);
  const cache = typeof caches === 'undefined' ? undefined : caches.default;
  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }

  const user = await context.env.DB.prepare(
    `SELECT username, display_name, avatar_url
     FROM users
     WHERE username = ? COLLATE NOCASE AND deleted_at IS NULL
     LIMIT 1`,
  ).bind(username).first<{
    username: string;
    display_name: string;
    avatar_url: string | null;
  }>();

  if (!user) {
    const notFound = shareErrorPage(
      'Compte introuvable',
      'Ce compte Mboa est introuvable. Vérifie le nom d’utilisateur dans le lien.',
      404,
    );
    const cachedNotFound = new Response(notFound.body, {
      status: notFound.status,
      headers: {
        ...Object.fromEntries(notFound.headers),
        'Cache-Control': 'public, max-age=30',
      },
    });
    if (cache) context.executionCtx.waitUntil(cache.put(cacheKey, cachedNotFound.clone()));
    return cachedNotFound;
  }

  const safeUsername = escapeHtml(user.username);
  const safeName = escapeHtml(user.display_name);
  const profileUrl = user.avatar_url && /^https:\/\//i.test(user.avatar_url)
    ? user.avatar_url
    : `${url.origin}/mboa-logo.png`;
  const safeProfileUrl = escapeHtml(profileUrl);
  const publicUrl = `https://mboamessenger.com/u/${encodeURIComponent(user.username)}`;
  const appUrl = `mboa://u/${encodeURIComponent(user.username)}`;
  const androidDownloadUrl = context.env.ANDROID_DOWNLOAD_URL
    || 'https://play.google.com/store/apps/details?id=com.mboa.messenger';
  const iosStoreUrl = context.env.IOS_APP_STORE_URL ?? '';
  const androidIntent = `intent://u/${encodeURIComponent(user.username)}#Intent;scheme=https;package=com.mboa.messenger;S.browser_fallback_url=${encodeURIComponent(`${publicUrl}?install=1`)};end`;
  const html = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeName} (@${safeUsername}) · Mboa</title>
<meta name="description" content="Installe Mboa pour discuter avec ${safeName}.">
<meta name="robots" content="noindex, nofollow">
<meta property="og:type" content="profile">
<meta property="og:title" content="${safeName} (@${safeUsername}) sur Mboa">
<meta property="og:description" content="Installe Mboa pour discuter avec ${safeName}.">
<meta property="og:url" content="${escapeHtml(publicUrl)}">
<meta property="og:image" content="${safeProfileUrl}">
<meta property="og:image:alt" content="Photo de profil de ${safeName}">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${safeName} (@${safeUsername}) sur Mboa">
<meta name="twitter:description" content="Installe Mboa pour discuter avec ${safeName}.">
<meta name="twitter:image" content="${safeProfileUrl}">
<meta name="theme-color" content="#14532d">
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#f4f7f4;color:#173c29;font:16px system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:grid;place-items:center;padding:24px}.card{width:min(100%,440px);padding:36px 28px;background:#fff;border:1px solid #dce7df;border-radius:24px;box-shadow:0 12px 40px #173c2912;text-align:center}.avatar{width:112px;height:112px;border-radius:50%;object-fit:cover;background:#e6efe8}.name{margin:20px 0 4px;font-size:26px;line-height:1.2}.username{margin:0;color:#53705e;font-size:17px}.message{margin:24px 0;color:#395b45;font-size:18px}.button{display:flex;min-height:58px;align-items:center;justify-content:center;padding:0 24px;border-radius:14px;background:#14532d;color:#fff;font-weight:700;text-decoration:none}.hint{min-height:24px;margin-top:18px;color:#657b6a;font-size:14px}
</style>
</head>
<body>
<main class="card">
<img class="avatar" src="${safeProfileUrl}" alt="Photo de profil de ${safeName}" width="112" height="112">
<h1 class="name">${safeName}</h1>
<p class="username">@${safeUsername}</p>
<p class="message">Installe Mboa pour discuter avec ${safeName}</p>
<a class="button" id="download" href="${escapeHtml(androidDownloadUrl)}">Télécharger Mboa</a>
<p class="hint" id="platform-hint"></p>
</main>
<script>
(()=>{const profile=${JSON.stringify(publicUrl)},app=${JSON.stringify(appUrl)},intent=${JSON.stringify(androidIntent)},store=${JSON.stringify(iosStoreUrl)},download=${JSON.stringify(androidDownloadUrl)};const params=new URLSearchParams(location.search),hint=document.getElementById('platform-hint'),button=document.getElementById('download');const android=/Android/i.test(navigator.userAgent),ios=/iPhone|iPad|iPod/i.test(navigator.userAgent);if(ios){if(store){button.href=store;button.textContent='Télécharger sur l’App Store';}else{button.hidden=true;hint.textContent='Mboa n’est pas encore disponible sur l’App Store. Demande à la personne de partager le lien à nouveau après la publication iOS.';}}else if(!android){hint.textContent='Ouvre ce lien sur un téléphone pour installer Mboa et discuter.';}if(params.get('install')!=='1'&&!sessionStorage.getItem('mboa-open-attempted')){sessionStorage.setItem('mboa-open-attempted','1');if(android){location.href=intent;setTimeout(()=>{location.href=app;},700);}else{location.href=app;}}button.addEventListener('click',()=>{if(!button.href)button.href=download;});})();
</script>
</body>
</html>`;
  const response = new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=60',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
  if (cache) context.executionCtx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
});

export default shareRoutes;
