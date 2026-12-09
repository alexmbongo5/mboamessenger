import * as SecureStore from 'expo-secure-store';
import { normalizeSharedUsername } from './accountLinks';

const pendingUsernameKey = 'mboa-pending-account-link';

export async function savePendingAccountLink(username: string): Promise<void> {
  const normalized = normalizeSharedUsername(username);
  if (!normalized) throw new Error('Invalid pending Mboa username.');
  await SecureStore.setItemAsync(pendingUsernameKey, normalized);
}

export async function getPendingAccountLink(): Promise<string | null> {
  const value = await SecureStore.getItemAsync(pendingUsernameKey);
  return value ? normalizeSharedUsername(value) : null;
}

export async function clearPendingAccountLink(): Promise<void> {
  await SecureStore.deleteItemAsync(pendingUsernameKey);
}
