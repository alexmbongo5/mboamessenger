import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables, WorkerBindings } from '../env';
import { ApiError } from '../errors';
import { deliverReportEmail } from '../lib/email';
import { requireAuthentication } from './auth';

const reportInputSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(100),
  targetType: z.enum(['user', 'post', 'comment', 'story', 'message']),
  targetId: z.string().trim().min(1).max(100),
  reason: z.enum([
    'spam',
    'harassment_threats',
    'inappropriate_sexual',
    'scam_fraud',
    'impersonation',
    'illegal_content',
    'other',
  ]),
  comment: z.string().trim().max(500).nullable().optional(),
  conversationId: z.string().trim().min(1).max(100).nullable().optional(),
  blockAfter: z.boolean().default(false),
  attachMessages: z.boolean().default(false),
  evidenceMessages: z.array(z.object({
    id: z.string().min(1).max(100),
    senderId: z.string().min(1).max(100),
    text: z.string().max(10_000),
    createdAt: z.string().max(40),
    media: z.array(z.object({
      id: z.string().min(1).max(100),
      type: z.enum(['image', 'video', 'audio', 'document']),
      mimeType: z.string().max(100),
      fileName: z.string().max(255).nullable(),
      caption: z.string().max(2_000).nullable(),
    }).strict()).max(20),
  }).strict()).max(10).optional(),
  appVersion: z.string().trim().max(50).default(''),
  platform: z.enum(['android', 'ios', 'web']),
}).strict();

type ReportInput = z.output<typeof reportInputSchema>;
type ReportTarget = {
  userId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
};
type ReportEmailDetails = {
  id: string;
  reporterUsername: string;
  targetUsername: string;
  reason: string;
  createdAt: string;
  commentSummary: string;
};
export type ReportNotificationContext = Pick<ExecutionContext, 'waitUntil'>;

const reportReasons: Record<ReportInput['reason'], string> = {
  spam: 'Spam',
  harassment_threats: 'Harcèlement ou menaces',
  inappropriate_sexual: 'Contenu inapproprié ou sexuel',
  scam_fraud: 'Arnaque ou fraude',
  impersonation: 'Usurpation d’identité',
  illegal_content: 'Contenu illégal',
  other: 'Autre',
};
const SUPPORT_EMAIL = 'mboamessenger@gmail.com';
const MAX_REPORTS_PER_HOUR = 5;
const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;

const reportsRoutes = new Hono<{ Bindings: WorkerBindings; Variables: AuthVariables }>();

async function consumeReportRateLimit(env: WorkerBindings, userId: string): Promise<void> {
  const now = Date.now();
  const result = await env.DB.prepare(
    `INSERT INTO report_rate_limits (user_id, window_started_at, request_count)
     VALUES (?, ?, 1)
     ON CONFLICT(user_id) DO UPDATE SET
       window_started_at = CASE
         WHEN report_rate_limits.window_started_at <= ? THEN excluded.window_started_at
         ELSE report_rate_limits.window_started_at
       END,
       request_count = CASE
         WHEN report_rate_limits.window_started_at <= ? THEN 1
         ELSE report_rate_limits.request_count + 1
       END
     WHERE report_rate_limits.window_started_at <= ?
        OR report_rate_limits.request_count < ?`,
  ).bind(
    userId,
    now,
    now - 60 * 60 * 1000,
    now - 60 * 60 * 1000,
    now - 60 * 60 * 1000,
    MAX_REPORTS_PER_HOUR,
  ).run();
  if (!result.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de vérifier la limite de signalements.');
  if (result.meta.changes !== 1) {
    throw new ApiError(429, 'REPORT_RATE_LIMITED', 'Tu as atteint la limite de signalements. Réessaie plus tard.');
  }
}

async function readJson(context: { req: { json: () => Promise<unknown> } }): Promise<ReportInput> {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, 'INVALID_JSON', 'Le JSON envoyé est invalide.');
    throw error;
  }
  const parsed = reportInputSchema.safeParse(body);
  if (!parsed.success) throw new ApiError(400, 'INVALID_REPORT', 'Vérifie les informations du signalement.');
  if (new TextEncoder().encode(JSON.stringify(parsed.data)).byteLength > 64 * 1024) {
    throw new ApiError(413, 'REPORT_TOO_LARGE', 'Les informations jointes dépassent la limite autorisée.');
  }
  if (parsed.data.attachMessages && parsed.data.targetType !== 'user') {
    throw new ApiError(400, 'INVALID_REPORT_CONTEXT', 'Les messages joints doivent provenir d’un signalement de compte.');
  }
  if (!parsed.data.attachMessages && parsed.data.evidenceMessages !== undefined) {
    throw new ApiError(400, 'INVALID_REPORT_EVIDENCE', 'Les messages ne peuvent être joints que si cette option est cochée.');
  }
  return parsed.data;
}

async function resolveTarget(
  env: WorkerBindings,
  input: ReportInput,
): Promise<ReportTarget | null> {
  const queries: Record<ReportInput['targetType'], string> = {
    user: `SELECT id, username, display_name, avatar_url FROM users
           WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
    post: `SELECT u.id, u.username, u.display_name, u.avatar_url
           FROM posts p JOIN users u ON u.id = p.author_id
           WHERE p.id = ? AND p.deleted_at IS NULL AND u.deleted_at IS NULL LIMIT 1`,
    comment: `SELECT u.id, u.username, u.display_name, u.avatar_url
              FROM post_comments c
              JOIN posts p ON p.id = c.post_id
              JOIN users u ON u.id = c.author_id
              WHERE c.id = ? AND p.deleted_at IS NULL AND u.deleted_at IS NULL LIMIT 1`,
    story: `SELECT u.id, u.username, u.display_name, u.avatar_url
            FROM stories s JOIN users u ON u.id = s.user_id
            WHERE s.id = ? AND u.deleted_at IS NULL LIMIT 1`,
    message: `SELECT u.id, u.username, u.display_name, u.avatar_url
              FROM messages m JOIN users u ON u.id = m.sender_id
              WHERE m.id = ? AND u.deleted_at IS NULL LIMIT 1`,
  };
  const row = await env.DB.prepare(queries[input.targetType]).bind(input.targetId)
    .first<{ id: string; username: string; display_name: string; avatar_url: string | null }>();
  return row ? {
    userId: row.id,
    username: row.username,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
  } : null;
}

async function assertReportConversation(
  env: WorkerBindings,
  conversationId: string,
  reporterId: string,
  targetUserId: string,
): Promise<void> {
  const conversation = await env.DB.prepare(
    `SELECT c.id FROM conversations c
     JOIN participants reporter ON reporter.conversation_id = c.id AND reporter.user_id = ?
     JOIN participants target ON target.conversation_id = c.id AND target.user_id = ?
     WHERE c.id = ? AND c.type = 'direct' LIMIT 1`,
  ).bind(reporterId, targetUserId, conversationId).first<{ id: string }>();
  if (!conversation) {
    throw new ApiError(400, 'INVALID_REPORT_CONVERSATION', 'Cette discussion ne correspond pas au contact signalé.');
  }
}

async function captureMessages(
  env: WorkerBindings,
  conversationId: string,
  reporterId: string,
  targetUserId: string,
  providedSnapshot?: ReportInput['evidenceMessages'],
): Promise<unknown[]> {
  await assertReportConversation(env, conversationId, reporterId, targetUserId);
  if (providedSnapshot) return providedSnapshot;

  const rows = await env.DB.prepare(
    `SELECT latest.id, latest.sender_id, latest.body, latest.created_at,
            media.id AS media_id, media.type AS media_type, media.media_key,
            media.thumb_key, media.mime_type, media.file_name, media.caption,
            media.size, media.width, media.height, media.duration_seconds
     FROM (
       SELECT id, sender_id, body, created_at
       FROM messages
       WHERE conversation_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 10
     ) AS latest
     LEFT JOIN media ON media.message_id = latest.id
     ORDER BY latest.created_at DESC, latest.id DESC, media.sort_order ASC`,
  ).bind(conversationId).all<{
    id: string;
    sender_id: string;
    body: string;
    created_at: string;
    media_id: string | null;
    media_type: string | null;
    media_key: string | null;
    thumb_key: string | null;
    mime_type: string | null;
    file_name: string | null;
    caption: string | null;
    size: number | null;
    width: number | null;
    height: number | null;
    duration_seconds: number | null;
  }>();
  if (!rows.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible de joindre les messages au signalement.');

  const messages = new Map<string, {
    id: string;
    senderId: string;
    text: string;
    createdAt: string;
    media: Array<Record<string, string | number | null>>;
  }>();
  for (const row of rows.results) {
    let message = messages.get(row.id);
    if (!message) {
      message = {
        id: row.id,
        senderId: row.sender_id,
        text: row.body,
        createdAt: row.created_at,
        media: [],
      };
      messages.set(row.id, message);
    }
    if (row.media_id) {
      message.media.push({
        id: row.media_id,
        type: row.media_type,
        mediaKey: row.media_key,
        thumbnailKey: row.thumb_key,
        mimeType: row.mime_type,
        fileName: row.file_name,
        caption: row.caption,
        size: row.size,
        width: row.width,
        height: row.height,
        durationSeconds: row.duration_seconds,
      });
    }
  }
  return [...messages.values()];
}

function deliverAndRecordEmail(
  env: WorkerBindings,
  report: ReportEmailDetails,
): Promise<void> {
  return (async () => {
    const sent = await deliverReportEmail(env, {
      kind: 'report',
      to: SUPPORT_EMAIL,
      reportId: report.id,
      reporterUsername: report.reporterUsername,
      targetUsername: report.targetUsername,
      reason: reportReasons[report.reason as ReportInput['reason']] ?? report.reason,
      createdAt: report.createdAt,
      commentSummary: report.commentSummary.slice(0, 200),
      actionUrl: `https://mboamessenger.com/administration?reportId=${encodeURIComponent(report.id)}`,
      language: 'fr',
    });
    const now = Date.now();
    const result = sent
      ? await env.DB.prepare(
          `UPDATE reports SET email_sent_at = ?, email_next_attempt_at = 0
           WHERE id = ? AND email_sent_at IS NULL`,
        ).bind(new Date(now).toISOString(), report.id).run()
      : await env.DB.prepare(
          `UPDATE reports SET email_attempts = email_attempts + 1,
             email_next_attempt_at = ? WHERE id = ? AND email_sent_at IS NULL`,
        ).bind(now + 60 * 60 * 1000, report.id).run();
    if (!result.success) throw new Error('D1 could not update report email delivery state.');
  })();
}

export function queueNewReportEmail(
  executionContext: ReportNotificationContext,
  env: WorkerBindings,
  report: ReportEmailDetails,
): void {
  executionContext.waitUntil(deliverAndRecordEmail(env, report).catch((error: unknown) => {
    console.error('Report notification could not be queued.', {
      reportId: report.id,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
  }));
}

export async function recordPostReport(
  env: WorkerBindings,
  executionContext: ReportNotificationContext,
  reporterId: string,
  reporterUsername: string,
  post: ReportTarget & { postId: string },
  comment: string,
  platform: 'android' | 'ios' | 'web',
  appVersion: string,
): Promise<void> {
  const existing = await env.DB.prepare(
    `SELECT id FROM reports
     WHERE reporter_id = ? AND target_type = 'post' AND target_id = ? LIMIT 1`,
  ).bind(reporterId, post.postId).first<{ id: string }>();
  if (existing) throw new ApiError(409, 'ALREADY_REPORTED', 'Tu as déjà signalé cette publication.');
  await consumeReportRateLimit(env, reporterId);
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const inserted = await env.DB.prepare(
    `INSERT INTO reports (
       id, idempotency_key, reporter_id, reporter_username, target_type, target_id,
       target_user_id, target_username, target_display_name, target_avatar_url,
       reason, comment, app_version, platform, created_at, last_reported_at,
       email_next_attempt_at
     ) VALUES (?, ?, ?, ?, 'post', ?, ?, ?, ?, ?, 'other', ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    `post:${reporterId}:${post.postId}`,
    reporterId,
    reporterUsername,
    post.postId,
    post.userId,
    post.username,
    post.displayName,
    post.avatarUrl,
    comment,
    appVersion,
    platform,
    createdAt,
    createdAt,
    Date.now(),
  ).run();
  if (!inserted.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer le signalement.');
  queueNewReportEmail(executionContext, env, {
    id,
    reporterUsername,
    targetUsername: post.username,
    reason: 'other',
    createdAt,
    commentSummary: comment,
  });
}

export async function retryPendingReportEmails(env: WorkerBindings): Promise<void> {
  const pending = await env.DB.prepare(
    `SELECT id, reporter_username, target_username, reason, created_at, comment
     FROM reports
     WHERE email_sent_at IS NULL AND email_next_attempt_at <= ?
     ORDER BY created_at LIMIT 25`,
  ).bind(Date.now()).all<{
    id: string;
    reporter_username: string;
    target_username: string;
    reason: string;
    created_at: string;
    comment: string | null;
  }>();
  if (!pending.success) throw new Error('D1 could not list report email retries.');
  await Promise.all(pending.results.map((report) => deliverAndRecordEmail(env, {
    id: report.id,
    reporterUsername: report.reporter_username,
    targetUsername: report.target_username,
    reason: report.reason,
    createdAt: report.created_at,
    commentSummary: report.comment ?? '',
  }).catch((error: unknown) => {
    console.error('Report notification retry could not be completed.', {
      reportId: report.id,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
  })));
}

reportsRoutes.use('*', requireAuthentication);

reportsRoutes.post('/', async (context) => {
  const input = await readJson(context);
  const reporterId = context.get('authUserId');
  const target = await resolveTarget(context.env, input);
  if (!target) throw new ApiError(404, 'REPORT_TARGET_NOT_FOUND', 'La cible du signalement est introuvable.');
  if (target.userId === reporterId) throw new ApiError(400, 'REPORT_OWN_ACCOUNT', 'Tu ne peux pas te signaler toi-même.');
  if (input.blockAfter && input.targetType !== 'user') {
    throw new ApiError(400, 'INVALID_REPORT_BLOCK', 'Le blocage est disponible uniquement pour un compte.');
  }

  const reporter = await context.env.DB.prepare(
    'SELECT username FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
  ).bind(reporterId).first<{ username: string }>();
  if (!reporter) throw new ApiError(401, 'UNAUTHORIZED', 'Reconnecte-toi pour envoyer ce signalement.');

  const conversationId = input.conversationId ?? null;
  if (conversationId && input.targetType !== 'user') {
    throw new ApiError(400, 'INVALID_REPORT_CONVERSATION', 'La discussion ne peut être jointe qu’à un signalement de compte.');
  }
  if (input.attachMessages && !conversationId) {
    throw new ApiError(400, 'INVALID_REPORT_CONVERSATION', 'Choisis une discussion à joindre au signalement.');
  }
  if (conversationId && !input.attachMessages) {
    await assertReportConversation(context.env, conversationId, reporterId, target.userId);
  }
  const evidenceMessages = input.attachMessages
    ? await captureMessages(
        context.env,
        conversationId ?? '',
        reporterId,
        target.userId,
        input.evidenceMessages,
      )
    : [];
  const now = new Date();
  const createdAt = now.toISOString();
  const cutoff = new Date(now.getTime() - DUPLICATE_WINDOW_MS).toISOString();
  const comment = input.comment?.trim() || null;

  const idempotent = await context.env.DB.prepare(
    `UPDATE reports SET last_reported_at = ?
     WHERE idempotency_key = ?
        OR EXISTS (
          SELECT 1 FROM json_each(reports.merged_idempotency_keys)
          WHERE json_each.value = ?
        )
     RETURNING id`,
  ).bind(createdAt, input.idempotencyKey, input.idempotencyKey).first<{ id: string }>();
  if (idempotent) return context.json({ data: { reportId: idempotent.id, merged: true } });

  await consumeReportRateLimit(context.env, reporterId);

  const id = crypto.randomUUID();
  const merged = await context.env.DB.prepare(
    `UPDATE reports SET duplicate_count = duplicate_count + 1,
       last_reported_at = ?,
       merged_idempotency_keys = json_insert(merged_idempotency_keys, '$[#]', ?),
       comment = CASE WHEN ? IS NOT NULL THEN ? ELSE comment END,
       evidence_messages = CASE
         WHEN evidence_messages = '[]' AND ? != '[]' THEN ?
         ELSE evidence_messages
       END
     WHERE reporter_id = ? AND target_type = ? AND target_id = ?
       AND created_at >= ?
     RETURNING id`,
  ).bind(
    createdAt,
    input.idempotencyKey,
    comment,
    comment,
    JSON.stringify(evidenceMessages),
    JSON.stringify(evidenceMessages),
    reporterId,
    input.targetType,
    input.targetId,
    cutoff,
  ).first<{ id: string }>();
  if (merged) return context.json({ data: { reportId: merged.id, merged: true } });

  const inserted = await context.env.DB.prepare(
    `INSERT INTO reports (
       id, idempotency_key, reporter_id, reporter_username, target_type, target_id,
       target_user_id, target_username, target_display_name, target_avatar_url,
       reason, comment, conversation_id, block_after, app_version, platform,
       evidence_messages, created_at, last_reported_at, email_next_attempt_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(idempotency_key) DO NOTHING`,
  ).bind(
    id,
    input.idempotencyKey,
    reporterId,
    reporter.username,
    input.targetType,
    input.targetId,
    target.userId,
    target.username,
    target.displayName,
    target.avatarUrl,
    input.reason,
    comment,
    conversationId,
    input.blockAfter ? 1 : 0,
    input.appVersion,
    input.platform,
    JSON.stringify(evidenceMessages),
    createdAt,
    createdAt,
    Date.now(),
  ).run();
  if (!inserted.success) throw new ApiError(500, 'DATABASE_ERROR', 'Impossible d’enregistrer le signalement.');
  if (inserted.meta.changes !== 1) {
    return context.json({ data: { reportId: id, merged: true } });
  }

  queueNewReportEmail(context.executionCtx, context.env, {
    id,
    reporterUsername: reporter.username,
    targetUsername: target.username,
    reason: input.reason,
    createdAt,
    commentSummary: comment ?? '',
  });
  return context.json({ data: { reportId: id, merged: false } }, 201);
});

export default reportsRoutes;
