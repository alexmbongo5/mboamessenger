import type { WorkerBindings } from '../env';
import { createDeliveryReceiptToken } from './delivery-receipt-token';

type PushBindings = Pick<
  WorkerBindings,
  'DB' | 'EXPO_ACCESS_TOKEN' | 'DELIVERY_RECEIPT_SECRET' | 'PUSH_DELIVERIES'
>;

type PushRecipient = {
  user_id: string;
  token: string;
  installation_id: string | null;
  platform: 'android' | 'ios' | 'unknown';
  title: string;
  conversation_type: 'direct' | 'group';
  language?: string | null;
  sender_name: string;
  sender_is_verified: number;
  sender_avatar_url: string | null;
  show_preview: number;
  sound: number;
  vibration: number;
  unread_count: number;
};

function getPushLanguage(language: string | null | undefined): 'fr' | 'en' {
  return language === 'en' ? 'en' : 'fr';
}

const pushCopy = {
  fr: {
    newMessage: 'Nouveau message',
    voiceMessage: 'Message vocal',
    photo: 'Photo',
    document: 'Document',
    group: 'Groupe',
    avatarChanged: '{{actor}} a changé l’icône du groupe',
    avatarRemoved: '{{actor}} a supprimé l’icône du groupe',
  },
  en: {
    newMessage: 'New message',
    voiceMessage: 'Voice message',
    photo: 'Photo',
    document: 'Document',
    group: 'Group',
    avatarChanged: '{{actor}} changed the group photo',
    avatarRemoved: '{{actor}} removed the group photo',
  },
} as const;

type ExpoTicket = {
  status?: string;
  id?: string;
  details?: { error?: string };
};

function recordTicketError(errors: Map<string, number>, ticket: ExpoTicket): void {
  if (ticket.status !== 'error') return;
  const error = ticket.details?.error ?? 'UnknownError';
  errors.set(error, (errors.get(error) ?? 0) + 1);
}

function logPushErrors(stage: string, errors: Map<string, number>): void {
  if (errors.size) console.error(`Expo ${stage} push errors.`, Object.fromEntries(errors));
}

function getExpoRequestErrorCodes(payload: unknown): string[] {
  if (typeof payload !== 'object' || payload === null || !('errors' in payload)
    || !Array.isArray(payload.errors)) return ['UnknownError'];
  const codes = payload.errors.flatMap((error) => {
    if (typeof error !== 'object' || error === null || !('code' in error)
      || typeof error.code !== 'string') return [];
    return [error.code];
  });
  return codes.length ? codes : ['UnknownError'];
}

function getPreview(type: string, text: string, showPreview: boolean, language: 'fr' | 'en'): string {
  const copy = pushCopy[language];
  if (!showPreview) return copy.newMessage;
  if (type === 'audio') return copy.voiceMessage;
  if (type === 'image' || type === 'video' || type === 'album') return copy.photo;
  if (type === 'document') return copy.document;
  return text.trim().slice(0, 160) || copy.newMessage;
}

function parseTickets(payload: unknown): ExpoTicket[] {
  if (typeof payload !== 'object' || payload === null || !('data' in payload)) return [];
  return Array.isArray(payload.data)
    ? payload.data.filter((ticket): ticket is ExpoTicket => typeof ticket === 'object' && ticket !== null)
    : [];
}

type ExpoPushMessage = {
  to: string;
  [key: string]: unknown;
};

type MessagePushBatchResult = {
  tickets: ExpoTicket[];
  failure: 'definite' | 'ambiguous' | null;
};

async function sendMessagePushBatch(
  env: PushBindings,
  messages: ExpoPushMessage[],
): Promise<MessagePushBatchResult> {
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json' });
  if (env.EXPO_ACCESS_TOKEN) headers.set('Authorization', `Bearer ${env.EXPO_ACCESS_TOKEN}`);
  let response: Response;
  try {
    response = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers,
      body: JSON.stringify(messages),
    });
  } catch (error) {
    console.error('Expo message push request has an ambiguous result.', error);
    return { tickets: [], failure: 'ambiguous' };
  }
  if (!response.ok) {
    let errors: string[] = ['UnknownError'];
    try {
      errors = getExpoRequestErrorCodes(await response.json());
    } catch (error) {
      console.error('Expo message push error response could not be parsed.', error);
    }
    if (errors.length === 1 && errors[0] === 'PUSH_TOO_MANY_EXPERIENCE_IDS' && messages.length > 1) {
      const midpoint = Math.floor(messages.length / 2);
      const [firstHalf, secondHalf] = await Promise.all([
        sendMessagePushBatch(env, messages.slice(0, midpoint)),
        sendMessagePushBatch(env, messages.slice(midpoint)),
      ]);
      return {
        tickets: [...firstHalf.tickets, ...secondHalf.tickets],
        failure: firstHalf.failure ?? secondHalf.failure,
      };
    }
    console.error('Expo message push request failed.', { status: response.status, errors });
    return {
      tickets: [],
      failure: response.status >= 500 ? 'ambiguous' : 'definite',
    };
  }
  try {
    return { tickets: parseTickets(await response.json()), failure: null };
  } catch (error) {
    console.error('Expo message push response could not be parsed.', error);
    return { tickets: [], failure: 'ambiguous' };
  }
}

async function fingerprint(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].slice(0, 8).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function registryRequest(
  env: PushBindings,
  userId: string,
  path: string,
  body: { messageId: string; installationId: string },
  retryable?: boolean,
): Promise<Response> {
  const namespace = env.PUSH_DELIVERIES;
  if (!namespace) throw new Error('PUSH_DELIVERIES is not configured for message notifications.');
  const registry = namespace.get(namespace.idFromName(userId));
  const url = new URL(path, 'https://push-delivery-registry');
  if (retryable !== undefined) url.searchParams.set('retryable', String(retryable));
  return registry.fetch(new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

async function sendExpoPushBatch(
  env: PushBindings,
  notificationType: string,
  messages: ExpoPushMessage[],
): Promise<ExpoTicket[]> {
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json' });
  if (env.EXPO_ACCESS_TOKEN) headers.set('Authorization', `Bearer ${env.EXPO_ACCESS_TOKEN}`);
  let response: Response;
  try {
    response = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers,
      body: JSON.stringify(messages),
    });
  } catch (error) {
    console.error(`Expo ${notificationType} push request could not be sent.`, error);
    return [];
  }
  if (!response.ok) {
    const payload: unknown = await response.json();
    const errors = getExpoRequestErrorCodes(payload);
    if (errors.length === 1 && errors[0] === 'PUSH_TOO_MANY_EXPERIENCE_IDS' && messages.length > 1) {
      console.warn(`Expo rejected a mixed-project ${notificationType} batch; retrying smaller batches.`, {
        recipientCount: messages.length,
      });
      const midpoint = Math.floor(messages.length / 2);
      const [firstHalf, secondHalf] = await Promise.all([
        sendExpoPushBatch(env, notificationType, messages.slice(0, midpoint)),
        sendExpoPushBatch(env, notificationType, messages.slice(midpoint)),
      ]);
      return [...firstHalf, ...secondHalf];
    }
    console.error(`Expo ${notificationType} push request failed.`, {
      status: response.status,
      errors,
    });
    return [];
  }
  return parseTickets(await response.json());
}

async function deleteInvalidToken(env: PushBindings, token: string): Promise<void> {
  const result = await env.DB.prepare('DELETE FROM push_tokens WHERE token = ?').bind(token).run();
  if (!result.success) throw new Error('D1 could not delete an invalid Expo push token.');
}

async function sendReceipts(env: PushBindings, receipts: Map<string, string>): Promise<void> {
  if (!receipts.size) return;
  await new Promise((resolve) => setTimeout(resolve, 15_000));
  const receiptIds = [...receipts.keys()];
  for (let index = 0; index < receiptIds.length; index += 1000) {
    const receiptErrors = new Map<string, number>();
    const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json' });
    if (env.EXPO_ACCESS_TOKEN) headers.set('Authorization', `Bearer ${env.EXPO_ACCESS_TOKEN}`);
    let response: Response;
    try {
      response = await fetch('https://exp.host/--/api/v2/push/getReceipts', {
        method: 'POST',
        headers,
        body: JSON.stringify({ ids: receiptIds.slice(index, index + 1000) }),
      });
    } catch (error) {
      console.error('Expo receipt push request could not be sent.', error);
      continue;
    }
    if (!response.ok) {
      const payload: unknown = await response.json();
      console.error('Expo receipt push request failed.', {
        status: response.status,
        errors: getExpoRequestErrorCodes(payload),
      });
      continue;
    }
    const payload: unknown = await response.json();
    if (typeof payload !== 'object' || payload === null || !('data' in payload)
      || typeof payload.data !== 'object' || payload.data === null) continue;
    for (const [receiptId, rawReceipt] of Object.entries(payload.data)) {
      if (typeof rawReceipt !== 'object' || rawReceipt === null || !('details' in rawReceipt)) continue;
      const details = rawReceipt.details;
      if (typeof details !== 'object' || details === null || !('error' in details)) continue;
      if (typeof details.error !== 'string') continue;
      receiptErrors.set(details.error, (receiptErrors.get(details.error) ?? 0) + 1);
      if (details.error !== 'DeviceNotRegistered') continue;
      const token = receipts.get(receiptId);
      if (token) await deleteInvalidToken(env, token);
    }
    logPushErrors('receipt', receiptErrors);
  }
}

export async function sendMessagePushNotifications(
  env: PushBindings,
  input: {
    conversationId: string;
    messageId: string;
    senderId: string;
    sequence: number;
    type: string;
    text: string;
    recipientIds: string[];
  },
): Promise<{ acceptedRecipientIds: string[]; failedRecipientIds: string[] }> {
  if (!input.recipientIds.length) {
    return { acceptedRecipientIds: [], failedRecipientIds: [] };
  }
  const receiptSecret = env.DELIVERY_RECEIPT_SECRET;
  if (!receiptSecret) {
    throw new Error('DELIVERY_RECEIPT_SECRET is not configured for message delivery pushes.');
  }
  const placeholders = input.recipientIds.map(() => '?').join(', ');
  const query = await env.DB.prepare(
    `SELECT
       recipient.user_id,
       token.token,
       token.installation_id,
       token.platform,
       CASE WHEN conversation.type = 'group' THEN conversation.title ELSE sender.display_name END AS title,
       conversation.type AS conversation_type,
       recipient_user.language AS language,
       sender.display_name AS sender_name,
       sender.is_verified AS sender_is_verified,
       sender.avatar_url AS sender_avatar_url,
       token.show_preview,
       token.sound,
       token.vibration,
       (
         SELECT COUNT(*)
         FROM messages AS unread
         JOIN participants AS reader ON reader.conversation_id = unread.conversation_id
         WHERE reader.user_id = token.user_id
           AND unread.seq > reader.cleared_before_seq
           AND unread.sender_id != token.user_id
           AND unread.deleted_for_all = 0
           AND NOT EXISTS (
             SELECT 1 FROM message_suppressions AS suppression
             WHERE suppression.message_id = unread.id
               AND suppression.user_id = token.user_id
           )
           AND unread.created_at > COALESCE(reader.last_read_at, reader.joined_at)
       ) AS unread_count
     FROM participants AS recipient
     JOIN push_tokens AS token ON token.user_id = recipient.user_id
     JOIN users AS recipient_user ON recipient_user.id = recipient.user_id
     JOIN conversations AS conversation ON conversation.id = recipient.conversation_id
     JOIN users AS sender ON sender.id = ?
     WHERE recipient.conversation_id = ?
       AND recipient.user_id != ?
       AND recipient.user_id IN (${placeholders})
       AND NOT (
         EXISTS (
           SELECT 1 FROM blocks AS block
           WHERE (block.blocker_id = recipient.user_id AND block.blocked_id = sender.id)
              OR (block.blocker_id = sender.id AND block.blocked_id = recipient.user_id)
         )
       )
       AND recipient.muted_at IS NULL
       AND (recipient.muted_until IS NULL OR recipient.muted_until != 0 AND recipient.muted_until <= unixepoch())
       AND NOT EXISTS (
         SELECT 1 FROM mutes AS active_mute
         WHERE active_mute.conversation_id = recipient.conversation_id
           AND active_mute.user_id = recipient.user_id
           AND (active_mute.muted_until IS NULL OR active_mute.muted_until > unixepoch())
       )
       `,
  ).bind(
    input.senderId,
    input.conversationId,
    input.senderId,
    ...input.recipientIds,
  ).all<PushRecipient>();
  if (!query.success) throw new Error('D1 could not find push recipients.');
  const retryableFailures = new Set<string>();

  const receipts = new Map<string, string>();
  const ticketErrors = new Map<string, number>();
  const platformGroups = (['android', 'ios', 'unknown'] as const)
    .map((platform) => query.results.filter((recipient) => recipient.platform === platform));
  for (const platformRecipients of platformGroups) {
    for (let index = 0; index < platformRecipients.length; index += 100) {
      const recipients = platformRecipients.slice(index, index + 100);
      const prepared = await Promise.all(recipients.map(async (recipient) => {
        const language = getPushLanguage(recipient.language);
        const preview = getPreview(input.type, input.text, Boolean(recipient.show_preview), language);
        const title = recipient.title || recipient.sender_name;
        const body = recipient.conversation_type === 'group'
          ? `${recipient.sender_name}: ${preview}`
          : preview;
        const data: Record<string, unknown> = {
          type: 'message',
          messageId: input.messageId,
          conversationId: input.conversationId,
          sequence: input.sequence,
          senderName: recipient.sender_name,
          senderIsVerified: recipient.sender_is_verified === 1,
          conversationType: recipient.conversation_type,
          senderAvatarUrl: recipient.sender_avatar_url,
          preview,
          title,
          body,
          showPreview: Boolean(recipient.show_preview),
          soundEnabled: Boolean(recipient.sound),
          vibrationEnabled: Boolean(recipient.vibration),
        };
        const { token } = await createDeliveryReceiptToken(receiptSecret, {
          conversationId: input.conversationId,
          messageId: input.messageId,
          recipientId: recipient.user_id,
          sequence: input.sequence,
        });
        data.deliveryReceiptToken = token;

        const message: ExpoPushMessage = {
          to: recipient.token,
          title,
          body,
          sound: recipient.sound ? 'default' : null,
          badge: recipient.unread_count,
          priority: 'high',
          interruptionLevel: 'active',
          mutableContent: recipient.platform === 'ios',
          collapseId: input.messageId,
          threadId: input.conversationId,
          data,
        };
        if (recipient.platform !== 'ios') {
          message.tag = input.messageId;
        }
        if (recipient.platform === 'android') {
          message.channelId = 'messages';
        }
        return { recipient, message };
      }));

      const claimed = await Promise.all(prepared.map(async ({ recipient, message }) => {
        const installationId = recipient.installation_id
          ?? `legacy-${await fingerprint(recipient.token)}`;
        const requestBody = { messageId: input.messageId, installationId };
        const response = await registryRequest(env, recipient.user_id, '/claim', requestBody);
        if (!response.ok) {
          console.error('Push registry claim failed.', {
            messageId: input.messageId,
            installationId,
            status: response.status,
          });
          return null;
        }
        const result: unknown = await response.json();
        if (typeof result !== 'object' || result === null || !('claimed' in result)
          || typeof result.claimed !== 'boolean') {
          throw new Error('Push registry returned an invalid claim response.');
        }
        if (!result.claimed) return null;
        const attempt = 'attempt' in result && typeof result.attempt === 'number' ? result.attempt : 1;
        console.info('message_push_attempt', {
          messageId: input.messageId,
          tokenFingerprint: await fingerprint(recipient.token),
          callerPath: 'ConversationHub.delivery_alarm',
          attempt,
          result: 'sending',
        });
        return { recipient, message, installationId, attempt };
      }));
      const active = claimed.filter((item): item is NonNullable<typeof item> => item !== null);
      if (!active.length) continue;

      const batch = await sendMessagePushBatch(env, active.map(({ message }) => message));
      for (const [ticketIndex, ticket] of batch.tickets.entries()) {
        const entry = active[ticketIndex];
        if (!entry) continue;
        recordTicketError(ticketErrors, ticket);
        if (ticket.status === 'error' && ticket.details?.error === 'DeviceNotRegistered') {
          await deleteInvalidToken(env, entry.recipient.token);
          await registryRequest(env, entry.recipient.user_id, '/failed', {
            messageId: input.messageId,
            installationId: entry.installationId,
          });
          console.info('message_push_attempt', {
            messageId: input.messageId,
            tokenFingerprint: await fingerprint(entry.recipient.token),
            callerPath: 'ConversationHub.delivery_alarm',
            attempt: entry.attempt,
            result: 'device_not_registered',
          });
        } else if (ticket.status === 'error') {
          const canRetry = entry.attempt < 6;
          await registryRequest(env, entry.recipient.user_id, '/failed', {
            messageId: input.messageId,
            installationId: entry.installationId,
          }, canRetry);
          if (canRetry) retryableFailures.add(entry.recipient.user_id);
          console.info('message_push_attempt', {
            messageId: input.messageId,
            tokenFingerprint: await fingerprint(entry.recipient.token),
            callerPath: 'ConversationHub.delivery_alarm',
            attempt: entry.attempt,
            result: ticket.details?.error ?? 'provider_rejected',
          });
        } else {
          if (ticket.status !== 'ok') continue;
          if (ticket.id) receipts.set(ticket.id, entry.recipient.token);
          const updated = await registryRequest(env, entry.recipient.user_id, '/sent', {
            messageId: input.messageId,
            installationId: entry.installationId,
          });
          if (!updated.ok) {
            console.error('Push registry could not record provider acceptance.', {
              messageId: input.messageId,
              installationId: entry.installationId,
              status: updated.status,
            });
          }
          console.info('message_push_attempt', {
            messageId: input.messageId,
            tokenFingerprint: await fingerprint(entry.recipient.token),
            callerPath: 'ConversationHub.delivery_alarm',
            attempt: entry.attempt,
            result: 'accepted',
          });
        }
      }
      if (batch.failure === 'definite') {
        for (const entry of active.slice(batch.tickets.length)) {
          const canRetry = entry.attempt < 6;
          await registryRequest(env, entry.recipient.user_id, '/failed', {
            messageId: input.messageId,
            installationId: entry.installationId,
          }, canRetry);
          if (canRetry) retryableFailures.add(entry.recipient.user_id);
          console.info('message_push_attempt', {
            messageId: input.messageId,
            tokenFingerprint: await fingerprint(entry.recipient.token),
            callerPath: 'ConversationHub.delivery_alarm',
            attempt: entry.attempt,
            result: 'provider_rejected_request',
          });
        }
      }
      for (const entry of active.slice(batch.tickets.length)) {
        if (batch.failure !== 'definite') {
          console.info('message_push_attempt', {
            messageId: input.messageId,
            tokenFingerprint: await fingerprint(entry.recipient.token),
            callerPath: 'ConversationHub.delivery_alarm',
            attempt: entry.attempt,
            result: 'ambiguous_no_retry',
          });
        }
      }
    }
  }
  logPushErrors('message ticket', ticketErrors);
  await sendReceipts(env, receipts);
  const failedRecipientIds = input.recipientIds.filter((userId) => retryableFailures.has(userId));
  const acceptedRecipientIds = input.recipientIds.filter((userId) => !retryableFailures.has(userId));
  return {
    acceptedRecipientIds,
    failedRecipientIds,
  };
}

export async function sendGroupAvatarPushNotifications(
  env: PushBindings,
  input: {
    conversationId: string;
    actorId: string;
    actorName: string;
    action: 'changed' | 'removed';
    avatarVersion: number;
    onlineUserIds: string[];
  },
): Promise<void> {
  const exclusions = new Set([input.actorId, ...input.onlineUserIds]);
  const excludedUserIds = [...exclusions];
  const placeholders = excludedUserIds.map(() => '?').join(', ');
  const recipients = await env.DB.prepare(
    `SELECT token.token, conversation.title, recipient_user.language
     FROM participants AS participant
     JOIN push_tokens AS token ON token.user_id = participant.user_id
     JOIN users AS recipient_user ON recipient_user.id = participant.user_id
     JOIN conversations AS conversation ON conversation.id = participant.conversation_id
     WHERE participant.conversation_id = ?
       AND participant.user_id NOT IN (${placeholders})
       AND participant.muted_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM mutes AS mute
         WHERE mute.conversation_id = participant.conversation_id
           AND mute.user_id = participant.user_id
           AND (mute.muted_until IS NULL OR mute.muted_until > unixepoch())
       )`,
  ).bind(input.conversationId, ...excludedUserIds).all<{
    token: string;
    title: string;
    language: string | null;
  }>();
  if (!recipients.success) throw new Error('D1 could not find group avatar notification recipients.');
  if (!recipients.results.length) return;

  const ticketErrors = new Map<string, number>();
  for (let index = 0; index < recipients.results.length; index += 100) {
    const page = recipients.results.slice(index, index + 100);
    const tickets = await sendExpoPushBatch(env, 'group avatar', page.map((recipient) => ({
        to: recipient.token,
        title: recipient.title || pushCopy[getPushLanguage(recipient.language)].group,
        body: (input.action === 'changed'
          ? pushCopy[getPushLanguage(recipient.language)].avatarChanged
          : pushCopy[getPushLanguage(recipient.language)].avatarRemoved).replace('{{actor}}', input.actorName),
        sound: null,
        priority: 'normal',
        channelId: 'messages-silent',
        collapseId: input.conversationId,
        threadId: input.conversationId,
        data: {
          type: 'group_avatar_updated',
          conversationId: input.conversationId,
          avatarVersion: input.avatarVersion,
        },
      })));
    for (const [ticketIndex, ticket] of tickets.entries()) {
      const token = page[ticketIndex]?.token;
      recordTicketError(ticketErrors, ticket);
      if (token && ticket.status === 'error' && ticket.details?.error === 'DeviceNotRegistered') {
        await deleteInvalidToken(env, token);
      }
    }
  }
  logPushErrors('group avatar ticket', ticketErrors);
}

export async function sendPostActivityPushNotification(
  env: WorkerBindings,
  input: { recipientId: string; actorId: string; postId: string; kind: 'like' | 'comment' | 'share' | 'story_share' },
): Promise<void> {
  const recipients = await env.DB.prepare(
    `SELECT token.token, recipient.language, actor.display_name AS actor_name, token.show_preview
     FROM push_tokens AS token
     JOIN users AS recipient ON recipient.id = token.user_id
     JOIN users AS actor ON actor.id = ?
     WHERE token.user_id = ? AND recipient.deleted_at IS NULL AND actor.deleted_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM blocks AS block
         WHERE (block.blocker_id = token.user_id AND block.blocked_id = ?)
            OR (block.blocker_id = ? AND block.blocked_id = token.user_id)
       )`,
  ).bind(input.actorId, input.recipientId, input.actorId, input.actorId).all<{
    token: string;
    language: string | null;
    actor_name: string;
    show_preview: number;
  }>();
  if (!recipients.success) throw new Error('D1 could not find Post activity notification recipients.');
  if (!recipients.results.length) return;
  const copy = {
    fr: { like: 'a aimé ta publication', comment: 'a commenté ta publication', share: 'a partagé ta publication', story_share: 'a partagé ta publication dans sa story', activity: 'Nouvelle activité sur ton post' },
    en: { like: 'liked your post', comment: 'commented on your post', share: 'shared your post', story_share: 'shared your post to their story', activity: 'New activity on your post' },
  } as const;
  const ticketErrors = new Map<string, number>();
  for (let index = 0; index < recipients.results.length; index += 100) {
    const page = recipients.results.slice(index, index + 100);
    const tickets = await sendExpoPushBatch(env, 'post activity', page.map((recipient) => {
        const language = getPushLanguage(recipient.language);
        const message = copy[language];
        return {
          to: recipient.token,
          title: recipient.actor_name,
          body: recipient.show_preview
            ? `${recipient.actor_name} ${input.kind === 'like' ? message.like : input.kind === 'comment' ? message.comment : input.kind === 'share' ? message.share : message.story_share}`
            : message.activity,
          sound: null,
          priority: 'normal',
          channelId: 'messages-silent',
          data: { type: 'post_activity', postId: input.postId, actorId: input.actorId, kind: input.kind },
        };
      }));
    for (const [ticketIndex, ticket] of tickets.entries()) {
      const token = page[ticketIndex]?.token;
      recordTicketError(ticketErrors, ticket);
      if (token && ticket.status === 'error' && ticket.details?.error === 'DeviceNotRegistered') {
        await deleteInvalidToken(env, token);
      }
    }
  }
  logPushErrors('post activity ticket', ticketErrors);
}
