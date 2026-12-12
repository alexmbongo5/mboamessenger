import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

function getBrowserStorage(): Storage {
  if (typeof localStorage === 'undefined') {
    throw new Error('Browser storage is unavailable for a pending share link.');
  }
  return localStorage;
}

export async function readPendingLink(key: string): Promise<string | null> {
  return Platform.OS === 'web'
    ? getBrowserStorage().getItem(key)
    : SecureStore.getItemAsync(key);
}

export async function writePendingLink(key: string, value: string): Promise<void> {
  if (Platform.OS === 'web') {
    getBrowserStorage().setItem(key, value);
    return;
  }
  await SecureStore.setItemAsync(key, value);
}

export async function deletePendingLink(key: string): Promise<void> {
  if (Platform.OS === 'web') {
    getBrowserStorage().removeItem(key);
    return;
  }
  await SecureStore.deleteItemAsync(key);
}
