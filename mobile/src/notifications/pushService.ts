import Constants from 'expo-constants';
import * as Device from 'expo-device';
import * as Crypto from 'expo-crypto';
import * as Notifications from 'expo-notifications';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { pushApi } from '../api/client';
import i18n from '../i18n';

const tokenStorageKey = 'mboa-expo-push-token';
const installationStorageKey = 'mboa-push-installation-id';
let registrationQueue: Promise<void> = Promise.resolve();

function serializeRegistration<T>(operation: () => Promise<T>): Promise<T> {
  const result = registrationQueue.then(operation);
  registrationQueue = result.then(() => undefined, () => undefined);
  return result;
}

export type PushPreferences = {
  enabled: boolean;
  showPreview: boolean;
  sound: boolean;
  vibration: boolean;
};

function supportsRemotePush(): boolean {
  return Platform.OS !== 'web' && Device.isDevice && Constants.executionEnvironment !== 'storeClient';
}

export async function configurePushChannels(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync('messages', {
    name: i18n.t('channels.messages', { ns: 'notifications' }),
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 250, 250, 250],
    sound: 'default',
    lightColor: '#14532D',
  });
  await Notifications.setNotificationChannelAsync('messages-silent', {
    name: i18n.t('channels.silent', { ns: 'notifications' }),
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [],
    sound: null,
    lightColor: '#14532D',
  });
  await Notifications.setNotificationChannelAsync('messages-vibration', {
    name: i18n.t('channels.vibration', { ns: 'notifications' }),
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 250, 250, 250],
    sound: null,
    lightColor: '#14532D',
  });
  await Notifications.setNotificationChannelAsync('messages-sound', {
    name: i18n.t('channels.sound', { ns: 'notifications' }),
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [],
    sound: 'default',
    lightColor: '#14532D',
  });
}

export async function requestPushPermission(): Promise<boolean> {
  if (!supportsRemotePush()) return false;
  await configurePushChannels();
  const current = await Notifications.getPermissionsAsync();
  const permission = current.granted ? current : await Notifications.requestPermissionsAsync();
  return permission.granted;
}

export async function syncPushRegistration(
  accessToken: string,
  preferences: PushPreferences,
): Promise<void> {
  return serializeRegistration(async () => {
    if (!supportsRemotePush()) return;
    if (!preferences.enabled) {
      await unregisterPushTokenInternal(accessToken);
      return;
    }

    await configurePushChannels();
    const permission = await Notifications.getPermissionsAsync();
    if (!permission.granted) return;
    const projectId = Constants.expoConfig?.extra?.eas?.projectId
      ?? Constants.easConfig?.projectId;
    if (!projectId) {
      throw new Error('L’identifiant EAS du projet est absent. Exécute eas init avant d’enregistrer les notifications.');
    }
    const token = (await Notifications.getExpoPushTokenAsync({ projectId })).data;
    const previousToken = await SecureStore.getItemAsync(tokenStorageKey);
    let installationId = await SecureStore.getItemAsync(installationStorageKey);
    if (!installationId) {
      installationId = Crypto.randomUUID();
      await SecureStore.setItemAsync(installationStorageKey, installationId);
    }
    if (Platform.OS !== 'android' && Platform.OS !== 'ios') return;
    await pushApi.register(token, Platform.OS, {
      showPreview: preferences.showPreview,
      sound: preferences.sound,
      vibration: preferences.vibration,
    }, installationId, previousToken, accessToken);
    await SecureStore.setItemAsync(tokenStorageKey, token);
  });
}

async function unregisterPushTokenInternal(accessToken: string): Promise<void> {
  if (!supportsRemotePush()) return;
  const token = await SecureStore.getItemAsync(tokenStorageKey);
  const installationId = await SecureStore.getItemAsync(installationStorageKey);
  if (!token && !installationId) return;
  await pushApi.unregister(installationId, token, accessToken);
  if (token) await SecureStore.deleteItemAsync(tokenStorageKey);
}

export async function unregisterPushToken(accessToken: string): Promise<void> {
  return serializeRegistration(() => unregisterPushTokenInternal(accessToken));
}

export async function clearLocalPushRegistration(): Promise<void> {
  return serializeRegistration(async () => {
    if (Platform.OS !== 'web') {
      await Notifications.dismissAllNotificationsAsync();
      await Notifications.setBadgeCountAsync(0);
      await SecureStore.deleteItemAsync(tokenStorageKey);
      await SecureStore.deleteItemAsync(installationStorageKey);
    }
  });
}
