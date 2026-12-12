import { normalizeSharedUsername } from './accountLinks';
import {
  deletePendingLink,
  readPendingLink,
  writePendingLink,
} from './pendingLinkStorage';

const pendingUsernameKey = 'mboa-pending-account-link';

export async function savePendingAccountLink(username: string): Promise<void> {
  const normalized = normalizeSharedUsername(username);
  if (!normalized) throw new Error('Invalid pending Mboa username.');
  await writePendingLink(pendingUsernameKey, normalized);
}

export async function getPendingAccountLink(): Promise<string | null> {
  const value = await readPendingLink(pendingUsernameKey);
  return value ? normalizeSharedUsername(value) : null;
}

export async function clearPendingAccountLink(): Promise<void> {
  await deletePendingLink(pendingUsernameKey);
}
