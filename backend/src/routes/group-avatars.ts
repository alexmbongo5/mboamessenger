import { Hono } from 'hono';
import type { WorkerBindings } from '../env';

const groupAvatarRoutes = new Hono<{ Bindings: WorkerBindings }>();

groupAvatarRoutes.get('/:key', async (context) => {
  const key = context.req.param('key');
  if (!/^[0-9a-f-]{36}$/.test(key)) return context.notFound();
  const object = await context.env.STATUS_MEDIA.get(`group-avatars/${key}`);
  if (!object) return context.notFound();
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('ETag', object.httpEtag);
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(object.body, { headers });
});

export default groupAvatarRoutes;
