import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables, WorkerBindings } from '../env';
import { ApiError } from '../errors';
import { requireAuthentication } from './auth';

const pushRoutes = new Hono<{ Bindings: WorkerBindings; Variables: AuthVariables }>();

const registerSchema = z.object({
  token: z.string().regex(/^(Expo|Exponent)PushToken\[[A-Za-z0-9_-]+\]$/),
  installationId: z.string().uuid().optional(),
  previousToken: z.string().regex(/^(Expo|Exponent)PushToken\[[A-Za-z0-9_-]+\]$/).optional(),
  platform: z.enum(['android', 'ios', 'unknown']).default('unknown'),
  showPreview: z.boolean().default(true),
  sound: z.boolean().default(true),
  vibration: z.boolean().default(true),
});

const unregisterSchema = z.object({
  installationId: z.string().uuid().optional(),
  token: z.string().regex(/^(Expo|Exponent)PushToken\[[A-Za-z0-9_-]+\]$/).optional(),
}).refine((value) => value.installationId || value.token);

pushRoutes.use('*', requireAuthentication);

pushRoutes.post('/register', async (context) => {
  const input = registerSchema.safeParse(await context.req.json());
  if (!input.success) {
    throw new ApiError(400, 'INVALID_PUSH_TOKEN', 'Le jeton de notification est invalide.');
  }
  const userId = context.get('authUserId');
  const installationId = input.data.installationId ?? `legacy-${input.data.token}`;
  const statements = [
    context.env.DB.prepare('DELETE FROM push_tokens WHERE installation_id = ?')
      .bind(installationId),
  ];
  if (input.data.previousToken) {
    statements.push(context.env.DB.prepare('DELETE FROM push_tokens WHERE token = ?')
      .bind(input.data.previousToken));
  }
  statements.push(context.env.DB.prepare(
    `INSERT INTO push_tokens (
       token, user_id, installation_id, platform, show_preview, sound, vibration, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     ON CONFLICT(token) DO UPDATE SET
       user_id = excluded.user_id,
       installation_id = excluded.installation_id,
       platform = excluded.platform,
       show_preview = excluded.show_preview,
       sound = excluded.sound,
       vibration = excluded.vibration,
       updated_at = excluded.updated_at`,
  ).bind(
    input.data.token,
    userId,
    installationId,
    input.data.platform,
    Number(input.data.showPreview),
    Number(input.data.sound),
    Number(input.data.vibration),
  ));
  const results = await context.env.DB.batch(statements);
  if (results.some((result) => !result.success)) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer ce jeton de notification.');
  }
  return context.json({ data: { registered: true } });
});

pushRoutes.delete('/register', async (context) => {
  const input = unregisterSchema.safeParse(await context.req.json());
  if (!input.success) {
    throw new ApiError(400, 'INVALID_PUSH_TOKEN', 'Le jeton de notification est invalide.');
  }
  const result = input.data.installationId
    ? await context.env.DB.prepare(
        'DELETE FROM push_tokens WHERE installation_id = ?',
      ).bind(input.data.installationId).run()
    : await context.env.DB.prepare(
        'DELETE FROM push_tokens WHERE token = ? AND user_id = ?',
      ).bind(input.data.token, context.get('authUserId')).run();
  if (!result.success) {
    throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de désactiver les notifications sur cet appareil.');
  }
  return context.json({ data: { registered: false } });
});

export default pushRoutes;
