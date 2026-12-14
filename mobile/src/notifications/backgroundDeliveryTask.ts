import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import { AppState, Platform } from 'react-native';
import { parseMessagePushData } from './pushPayload';
import { claimMessageNotification } from './notifiedMessages';
import { fetchSessionResource } from '../store/sessionLifecycle';

const taskName = 'mboa-background-message-receipt';

async function postDeliveryReceipt(token: string): Promise<Response> {
  const configuredUrl = process.env.EXPO_PUBLIC_API_URL?.trim();
  if (!configuredUrl) throw new Error('EXPO_PUBLIC_API_URL is not configured for background receipts.');
  const baseUrl = configuredUrl.replace(/\/+$/, '');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Platform.OS === 'android' ? 2500 : 3000);
  try {
    return await fetchSessionResource(`${baseUrl}/api/receipts/delivered`, {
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

TaskManager.defineTask(taskName, async ({ data, error }) => {
  if (error) {
    console.error('Background message notification task failed.', error);
    return Notifications.BackgroundNotificationTaskResult.Failed;
  }
  const message = parseMessagePushData(data);
  if (!message) return Notifications.BackgroundNotificationTaskResult.NoData;

  if (AppState.currentState !== 'active'
    && await claimMessageNotification(message.messageId)) {
    console.info('message_notification_displayed', {
      messageId: message.messageId,
      source: 'push_system',
    });
  }

  const maximumAttempts = 2;
  for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
    try {
      const response = await postDeliveryReceipt(message.deliveryReceiptToken);
      if (response.ok) break;
      if (response.status === 404 || response.status === 400) {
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

  return Notifications.BackgroundNotificationTaskResult.NewData;
});

if (Platform.OS !== 'web') {
  void Notifications.registerTaskAsync(taskName).catch((error: unknown) => {
    console.error('Background message notification task could not be registered.', error);
  });
}
