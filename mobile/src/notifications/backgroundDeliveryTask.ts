import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import { AppState, Platform } from 'react-native';
import { parseMessagePushData, type MessagePushData } from './pushPayload';

const taskName = 'mboa-background-message-receipt';

async function postDeliveryReceipt(token: string): Promise<Response> {
  const configuredUrl = process.env.EXPO_PUBLIC_API_URL?.trim();
  if (!configuredUrl) throw new Error('EXPO_PUBLIC_API_URL is not configured for background receipts.');
  const baseUrl = configuredUrl.replace(/\/+$/, '');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Platform.OS === 'android' ? 2500 : 3000);
  try {
    return await fetch(`${baseUrl}/api/receipts/delivered`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token,
        channel: Platform.OS === 'ios' ? 'ios_silent' : 'android_data',
      }),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function showAndroidMessageNotification(data: MessagePushData): Promise<void> {
  if (Platform.OS !== 'android' || AppState.currentState === 'active') return;
  const [presented, scheduled] = await Promise.all([
    Notifications.getPresentedNotificationsAsync(),
    Notifications.getAllScheduledNotificationsAsync(),
  ]);
  if (
    presented.some((notification) =>
      notification.request.content.data?.messageId === data.messageId) ||
    scheduled.some((notification) =>
      notification.content.data?.messageId === data.messageId)
  ) return;

  const soundEnabled = data.soundEnabled === true && data.muted !== true;
  const vibrationEnabled = data.vibrationEnabled === true && data.muted !== true;
  const channelId = vibrationEnabled
    ? soundEnabled ? 'messages' : 'messages-vibration'
    : soundEnabled ? 'messages-sound' : 'messages-silent';
  await Notifications.scheduleNotificationAsync({
    identifier: data.messageId,
    content: {
      title: data.title ?? 'Nouveau message',
      body: data.body ?? '',
      ...(soundEnabled ? { sound: 'default' as const } : {}),
      data: {
        type: 'message',
        conversationId: data.conversationId,
        messageId: data.messageId,
        senderName: data.senderName ?? 'Contact',
        senderIsVerified: data.senderIsVerified === true,
        conversationType: data.conversationType === 'group' ? 'group' : 'direct',
        senderAvatarUrl: data.senderAvatarUrl ?? null,
      },
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DATE,
      date: new Date(),
      channelId,
    },
  });
}

TaskManager.defineTask(taskName, async ({ data, error }) => {
  if (error) {
    console.error('Background message notification task failed.', error);
    return Notifications.BackgroundNotificationTaskResult.Failed;
  }
  const message = parseMessagePushData(data);
  if (!message) return Notifications.BackgroundNotificationTaskResult.NoData;

  let permanentRejection = false;
  const maximumAttempts = 2;
  for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
    try {
      const response = await postDeliveryReceipt(message.deliveryReceiptToken);
      if (response.ok) break;
      if (response.status === 404 || response.status === 400) {
        permanentRejection = true;
        break;
      }
      if (attempt === maximumAttempts - 1) {
        console.error('Background delivery receipt was rejected.', { status: response.status });
      }
    } catch (receiptError) {
      if (attempt === maximumAttempts - 1) {
        console.error('Background delivery receipt could not be sent.', receiptError);
      }
    }
    if (attempt < maximumAttempts - 1) await new Promise((resolve) => setTimeout(resolve, 300));
  }

  if (!permanentRejection) {
    try {
      await showAndroidMessageNotification(message);
    } catch (notificationError) {
      console.error('The background message notification could not be shown.', notificationError);
    }
  }
  return Notifications.BackgroundNotificationTaskResult.NewData;
});

if (Platform.OS !== 'web') {
  void Notifications.registerTaskAsync(taskName).catch((error: unknown) => {
    console.error('Background message notification task could not be registered.', error);
  });
}
