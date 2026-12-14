import { conversationApi } from '../api/client';
import { fetchSessionResource } from '../store/sessionLifecycle';
import {
  getCachedMedia,
  getPendingImageSource,
  getPendingVideoSource,
  releaseCachedMediaUri,
} from './localDatabase';
import { getGalleryFileName, type GalleryMedia, type GallerySaveProgress, type GallerySaveResult } from './gallerySaver.types';

const savedMedia = new Set<string>();
const activeSaves = new Map<string, Promise<GallerySaveResult>>();

async function fetchMediaBlob(uri: string): Promise<Blob> {
  const response = await fetchSessionResource(uri);
  if (!response.ok) throw new Error(`Media download failed (HTTP ${response.status}).`);
  return response.blob();
}

async function saveNewMedia(
  media: GalleryMedia,
  accessToken: string | null,
  online: boolean,
  onProgress?: GallerySaveProgress,
): Promise<GallerySaveResult> {
  let cachedUri: string | undefined;
  let blob: Blob | undefined;

  try {
    if (media.pendingUri) {
      const source = media.kind === 'video'
        ? await getPendingVideoSource(media.pendingUri)
        : await getPendingImageSource(media.pendingUri);
      blob = source.blob;
      if (!blob) blob = await fetchMediaBlob(source.uri);
    } else if (media.mediaId) {
      const cached = await getCachedMedia(media.mediaId);
      cachedUri = cached?.uri;
      if (cachedUri) {
        blob = await fetchMediaBlob(cachedUri);
      } else {
        if (!online) throw new Error('Media is not cached on this device.');
        if (!accessToken) throw new Error('Sign in to download this media.');
        const signed = await conversationApi.getMediaUrl(media.mediaId, accessToken);
        onProgress?.(null);
        blob = await fetchMediaBlob(signed.mediaUrl);
      }
    }

    if (!blob) throw new Error('This media is unavailable for saving.');
    const downloadUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = downloadUrl;
    link.download = getGalleryFileName(media);
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
    onProgress?.(1);
    return 'saved';
  } finally {
    if (cachedUri) releaseCachedMediaUri(cachedUri);
  }
}

export function saveConversationMedia(
  media: GalleryMedia,
  accessToken: string | null,
  online: boolean,
  onProgress?: GallerySaveProgress,
): Promise<GallerySaveResult> {
  const key = media.mediaId ?? media.pendingUri ?? media.key;
  if (savedMedia.has(key)) return Promise.resolve('already');

  const active = activeSaves.get(key);
  if (active) return active;

  const save = saveNewMedia(media, accessToken, online, onProgress)
    .then((result) => {
      savedMedia.add(key);
      return result;
    })
    .finally(() => activeSaves.delete(key));
  activeSaves.set(key, save);
  return save;
}
