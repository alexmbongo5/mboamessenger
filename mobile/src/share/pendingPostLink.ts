import { normalizePostId } from './accountLinks';
import {
  deletePendingLink,
  readPendingLink,
  writePendingLink,
} from './pendingLinkStorage';

const pendingPostKey = 'mboa-pending-post-link';

export async function savePendingPostLink(postId: string): Promise<void> {
  const normalized = normalizePostId(postId);
  if (!normalized) throw new Error('Invalid pending Mboa post id.');
  await writePendingLink(pendingPostKey, normalized);
}

export async function getPendingPostLink(): Promise<string | null> {
  const value = await readPendingLink(pendingPostKey);
  return value ? normalizePostId(value) : null;
}

export async function clearPendingPostLink(): Promise<void> {
  await deletePendingLink(pendingPostKey);
}
