export type MessagePushData = {
  deliveryReceiptToken: string;
  messageId: string;
  conversationId: string;
  title?: string;
  body?: string;
  senderName?: string;
  senderIsVerified?: boolean;
  conversationType?: 'direct' | 'group';
  senderAvatarUrl?: string | null;
  soundEnabled?: boolean;
  vibrationEnabled?: boolean;
  muted?: boolean;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function toMessagePushData(value: unknown): MessagePushData | null {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.deliveryReceiptToken !== 'string' ||
    typeof record.messageId !== 'string' ||
    typeof record.conversationId !== 'string'
  ) return null;
  return {
    deliveryReceiptToken: record.deliveryReceiptToken,
    messageId: record.messageId,
    conversationId: record.conversationId,
    title: typeof record.title === 'string' ? record.title : undefined,
    body: typeof record.body === 'string' ? record.body : undefined,
    senderName: typeof record.senderName === 'string' ? record.senderName : undefined,
    senderIsVerified: record.senderIsVerified === true,
    conversationType: record.conversationType === 'group' ? 'group' : 'direct',
    senderAvatarUrl: typeof record.senderAvatarUrl === 'string' ? record.senderAvatarUrl : null,
    soundEnabled: record.soundEnabled === true,
    vibrationEnabled: record.vibrationEnabled === true,
    muted: record.muted === true,
  };
}

export function parseMessagePushData(taskData: unknown): MessagePushData | null {
  const task = asRecord(taskData);
  if (!task) return null;
  const notification = asRecord(task.notification);
  const request = asRecord(notification?.request);
  const content = asRecord(request?.content);
  const notificationData = toMessagePushData(content?.data);
  if (notificationData) return notificationData;

  const taskPayload = asRecord(task.data);
  if (!taskPayload) return null;
  if (typeof taskPayload.dataString === 'string') {
    try {
      const decoded = asRecord(JSON.parse(taskPayload.dataString));
      const nestedData = asRecord(decoded?.data);
      return toMessagePushData(nestedData ?? decoded);
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }
  return toMessagePushData(asRecord(taskPayload.data) ?? taskPayload);
}
