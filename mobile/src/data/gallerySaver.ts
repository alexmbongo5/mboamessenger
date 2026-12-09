import * as Crypto from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';
import { Album, Asset, getPermissionsAsync, requestPermissionsAsync } from 'expo-media-library';
import { conversationApi } from '../api/client';
import {
  getCachedMedia,
  getPendingImageSource,
  getPendingVideoSource,
} from './localDatabase';
import { getGalleryFileName, type GalleryMedia, type GallerySaveProgress, type GallerySaveResult } from './gallerySaver.types';

const savedMedia = new Set<string>();
const activeSaves = new Map<string, Promise<GallerySaveResult>>();

export class GalleryPermissionError extends Error {
  readonly canAskAgain: boolean;

  constructor(canAskAgain: boolean) {
    super('Gallery write permission was not granted.');
    this.name = 'GalleryPermissionError';
    this.canAskAgain = canAskAgain;
  }
}

async function ensureGalleryPermission(): Promise<void> {
  const current = await getPermissionsAsync(true);
  if (current.granted) return;
  const requested = await requestPermissionsAsync(true);
  if (!requested.granted) {
    throw new GalleryPermissionError(requested.canAskAgain);
  }
}

async function saveNewMedia(
  media: GalleryMedia,
  accessToken: string | null,
  online: boolean,
  onProgress?: GallerySaveProgress,
): Promise<GallerySaveResult> {
  await ensureGalleryPermission();

  let localUri: string | undefined;
  let temporaryFile: File | undefined;
  try {
    if (media.pendingUri) {
      const source = media.kind === 'video'
        ? await getPendingVideoSource(media.pendingUri)
        : await getPendingImageSource(media.pendingUri);
      localUri = source.uri;
    } else if (media.mediaId) {
      const cached = await getCachedMedia(media.mediaId);
      localUri = cached?.uri;

      if (!localUri) {
        if (!online) throw new Error('Media is not cached and the device is offline.');
        if (!accessToken) throw new Error('Sign in to download this media.');
        if (media.size && Paths.availableDiskSpace < media.size) {
          throw new Error('There is not enough free storage to download this media.');
        }

        const signed = await conversationApi.getMediaUrl(media.mediaId, accessToken);
        const directory = new Directory(Paths.cache, 'mboa-gallery');
        directory.create({ idempotent: true, intermediates: true });
        const fileName = getGalleryFileName(media);
        const digest = await Crypto.digestStringAsync(
          Crypto.CryptoDigestAlgorithm.SHA256,
          `${media.mediaId}:${Date.now()}`,
        );
        const destination = new File(directory, `${digest}_${fileName}`);
        temporaryFile = destination;
        const task = File.createDownloadTask(signed.mediaUrl, destination, {
          onProgress: ({ bytesWritten, totalBytes }) => {
            onProgress?.(totalBytes > 0 ? Math.min(1, bytesWritten / totalBytes) : null);
          },
        });
        try {
          const downloaded = await task.downloadAsync();
          if (!downloaded || !downloaded.exists || downloaded.size === 0) {
            throw new Error('The downloaded media file is empty.');
          }
          temporaryFile = downloaded;
          localUri = downloaded.uri;
        } finally {
          task.release();
        }
      }
    }

    if (!localUri) throw new Error('This media is unavailable for saving.');
    const album = await Album.get('Mboa');
    const asset = await Asset.create(localUri, album ?? undefined);
    if (!album) await Album.create('Mboa', [asset]);
    onProgress?.(1);
    return 'saved';
  } finally {
    if (temporaryFile?.exists) temporaryFile.delete();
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
