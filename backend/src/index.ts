import { Hono, type Handler } from 'hono';
import { cors } from 'hono/cors';
import { ApiError } from './errors';
import { purgeExpiredAuthCodes } from './lib/auth-code-cleanup';
import { constantTimeHexEqual } from './lib/auth-codes';
import { getAllowedOrigins } from './lib/origins';
import { EXPECTED_SCHEMA_VERSION } from './lib/schema-version';
import {
  CSRF_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  clearedSessionCookies,
  getCookieValue,
  isFirstPartyWebSessionRequest,
} from './lib/web-session';
import type { Bindings, WorkerBindings } from './env';
import authRoutes from './routes/auth';
import adminRoutes from './routes/admin';
import conversationRoutes, {
  purgeExpiredGroupAvatarUploads,
  purgeExpiredWebSocketTickets,
} from './routes/conversations';
import statusRoutes, { purgeExpiredStatuses } from './routes/statuses';
import usersRoutes from './routes/users';
import groupAvatarRoutes from './routes/group-avatars';
import profileRoutes, { avatarRoutes } from './routes/profile';
import storiesRoutes, { purgeExpiredStories } from './routes/stories';
import syncRoutes from './routes/sync';
import mediaRoutes, { purgeOrphanedMedia, uploadRoutes } from './routes/media';
import messageRoutes from './routes/messages';
import blocksRoutes from './routes/blocks';
import postsRoutes, { purgeExpiredPostUploads, purgeOrphanedSocialMedia } from './routes/posts';
import pushRoutes from './routes/push';
import receiptRoutes from './routes/receipts';
import shareRoutes from './routes/share';
import reportsRoutes, { retryPendingReportEmails } from './routes/reports';
import { ConversationHub } from './durable-objects/ConversationHub';
import { PushDeliveryRegistry } from './durable-objects/PushDeliveryRegistry';
import { purgeExpiredAdminAccounts } from './lib/admin-account-cleanup';
import { processPendingAccountDeletions } from './lib/account-deletion';

type AppEnvironment = {
  Bindings: WorkerBindings;
  Variables: { requestId: string; requestStartedAt: number };
};

const app = new Hono<AppEnvironment>();

function diagnosticPath(url: string): string {
  return new URL(url).pathname
    .replace(/(\/api\/me\/avatar-upload\/)[^/]+/i, '$1[token]')
    .replace(/(\/api\/stories\/upload\/)[^/]+/i, '$1[story-id]');
}

app.use(
  '*',
  cors({
    origin: (origin, context) =>
      getAllowedOrigins(context.env).includes(origin) ? origin : null,
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'Accept-Language', 'X-CSRF-Token'],
    exposeHeaders: ['X-Request-ID'],
    credentials: true,
  }),
);

app.use('*', async (context, next) => {
  const requestStartedAt = Date.now();
  const requestId = context.req.header('cf-ray') ?? crypto.randomUUID();
  context.set('requestId', requestId);
  context.set('requestStartedAt', requestStartedAt);
  context.header('X-Request-ID', requestId);
  let failed = false;
  try {
    await next();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (!failed && context.res.status < 400) {
      console.info('API request completed', {
        requestId,
        method: context.req.method,
        path: diagnosticPath(context.req.url),
        status: context.res.status,
        durationMs: Date.now() - requestStartedAt,
      });
    }
  }
});

app.use('*', async (context, next) => {
  const origin = context.req.header('Origin');
  const isSafeMethod = ['GET', 'HEAD', 'OPTIONS'].includes(context.req.method);
  const sessionCookie = getCookieValue(context.req.raw, SESSION_COOKIE_NAME);
  if (origin && sessionCookie && !getAllowedOrigins(context.env).includes(origin)) {
    throw new ApiError(403, 'ORIGIN_NOT_ALLOWED', 'Cette origine n’est pas autorisée.');
  }

  if (
    !isSafeMethod
    && isFirstPartyWebSessionRequest(context.req.raw, context.env)
    && sessionCookie
  ) {
    const csrfCookie = getCookieValue(context.req.raw, CSRF_COOKIE_NAME);
    const csrfHeader = context.req.header('X-CSRF-Token');
    if (
      !csrfCookie
      || !csrfHeader
      || !/^[a-f\d]{64}$/i.test(csrfCookie)
      || !constantTimeHexEqual(csrfCookie, csrfHeader)
    ) {
      throw new ApiError(403, 'CSRF_INVALID', 'La session doit être renouvelée avant de continuer.');
    }
  }

  await next();
});

app.route('/api/auth', authRoutes);
app.route('/auth', authRoutes);
app.route('/api/admin', adminRoutes);
app.route('/admin', adminRoutes);
app.route('/api/me/avatar-upload', avatarRoutes);
app.route('/me/avatar-upload', avatarRoutes);
app.route('/api/profile-avatars', avatarRoutes);
app.route('/api/me', profileRoutes);
app.route('/api/push', pushRoutes);
app.route('/push', pushRoutes);
app.route('/api/receipts', receiptRoutes);
app.route('/me', profileRoutes);
app.route('/api/conversations', conversationRoutes);
app.route('/conversations', conversationRoutes);
app.route('/api/messages', messageRoutes);
app.route('/messages', messageRoutes);
app.route('/api/blocks', blocksRoutes);
app.route('/blocks', blocksRoutes);
app.route('/api/posts', postsRoutes);
app.route('/api/reports', reportsRoutes);
app.route('/reports', reportsRoutes);
app.route('/api/statuses', statusRoutes);
app.route('/api/stories', storiesRoutes);
app.route('/api/users', usersRoutes);
app.route('/users', usersRoutes);
app.route('/api/group-avatars', groupAvatarRoutes);
app.route('/api/sync', syncRoutes);
app.route('/sync', syncRoutes);
app.route('/api/uploads', uploadRoutes);
app.route('/api/media', mediaRoutes);
app.route('/', shareRoutes);

const healthHandler: Handler<AppEnvironment> = async (context) => {
  const env = context.env;
  let d1Status: 'ok' | 'unavailable' = 'unavailable';
  let appliedSchemaVersion: string | null = null;
  let schemaStatus: 'ok' | 'missing' | 'unavailable' = 'unavailable';

  if (env?.DB) {
    try {
      const probe = await env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>();
      if (probe?.ok !== 1) {
        throw new Error('D1 health probe returned no result.');
      }
      d1Status = 'ok';
    } catch (error) {
      console.error('Health D1 probe failed', {
        requestId: context.get('requestId'),
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }

    if (d1Status === 'ok') {
      try {
        const migration = await env.DB
          .prepare('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1')
          .first<{ name: string }>();
        appliedSchemaVersion = migration?.name ?? null;
        schemaStatus =
          appliedSchemaVersion === EXPECTED_SCHEMA_VERSION ? 'ok' : 'missing';
      } catch (error) {
        console.error('Health schema probe failed', {
          requestId: context.get('requestId'),
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      }
    }
  }

  const bindings = {
    r2: Boolean(env?.STATUS_MEDIA),
    durable_objects: Boolean(env?.CONVERSATIONS),
    push_delivery_registry: Boolean(env?.PUSH_DELIVERIES),
  };
  const healthy =
    d1Status === 'ok' &&
    schemaStatus === 'ok' &&
    bindings.r2 &&
    bindings.durable_objects &&
    bindings.push_delivery_registry;

  return context.json(
    {
      data: {
        status: healthy ? 'ok' : 'degraded',
        version: env?.CF_VERSION_METADATA
          ? {
              id: env.CF_VERSION_METADATA.id,
              tag: env.CF_VERSION_METADATA.tag,
              timestamp: env.CF_VERSION_METADATA.timestamp,
            }
          : null,
        d1: { status: d1Status },
        schema_version: {
          expected: EXPECTED_SCHEMA_VERSION,
          applied: appliedSchemaVersion,
          status: schemaStatus,
        },
        bindings,
        server_time: new Date().toISOString(),
      },
    },
    healthy ? 200 : 503,
  );
};

app.get('/api/health', healthHandler);
app.get('/health', healthHandler);

app.notFound((context) =>
  context.json(
    {
      error: {
        code: 'NOT_FOUND',
        message: 'Cette ressource est introuvable.',
      },
      request_id: context.get('requestId'),
    },
    404,
  ),
);

app.onError((error, context) => {
  if (error instanceof ApiError) {
    if (
      error.code === 'ACCOUNT_DELETED'
      && isFirstPartyWebSessionRequest(context.req.raw, context.env)
    ) {
      for (const cookie of clearedSessionCookies()) {
        context.header('Set-Cookie', cookie, { append: true });
      }
    }
    console.warn('API request rejected', {
      requestId: context.get('requestId'),
      method: context.req.method,
      path: diagnosticPath(context.req.url),
      status: error.status,
      code: error.code,
      durationMs: Date.now() - context.get('requestStartedAt'),
    });
    return context.json(
      {
        error: {
          code: error.code,
          message: error.message,
        },
        request_id: context.get('requestId'),
      },
      error.status,
    );
  }

  console.error('Unhandled request error', {
    requestId: context.get('requestId'),
    method: context.req.method,
    path: diagnosticPath(context.req.url),
    status: 500,
    durationMs: Date.now() - context.get('requestStartedAt'),
    error,
  });

  return context.json(
    {
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Une erreur inattendue est survenue.',
      },
      request_id: context.get('requestId'),
    },
    500,
  );
});

export { ConversationHub };
export { PushDeliveryRegistry };
export { app };

export default {
  fetch(request: Request, env: WorkerBindings, executionContext: ExecutionContext) {
    return app.fetch(request, env, executionContext);
  },
  scheduled(_controller: ScheduledController, env: WorkerBindings, executionContext: ExecutionContext) {
    executionContext.waitUntil(Promise.all([
      purgeExpiredStatuses(env),
      purgeExpiredPostUploads(env),
      purgeOrphanedSocialMedia(env),
      purgeExpiredStories(env),
      purgeOrphanedMedia(env),
      purgeExpiredGroupAvatarUploads(env),
      purgeExpiredWebSocketTickets(env),
      purgeExpiredAuthCodes(env),
      purgeExpiredAdminAccounts(env),
      retryPendingReportEmails(env),
      processPendingAccountDeletions(env),
    ]));
  },
};
