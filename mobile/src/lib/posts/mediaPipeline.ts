import { File as ExpoFile } from 'expo-file-system';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import { Platform } from 'react-native';
import { fetchSessionResource } from '../../store/sessionLifecycle';

const imageThresholdBytes = 500 * 1024;
const maximumImageDimension = 1600;
const maximumVideoBytes = 100 * 1024 * 1024;
const postMediaBounds = { width: 1080, height: 1350 };

export type MediaPreparationInput = {
  type: 'image' | 'video';
  uri: string;
  mimeType: string;
  size: number;
  width: number;
  height: number;
  durationSeconds?: number;
};

export type MediaPreparationOptions = {
  maxImageBytes?: number;
  maxStoredImageBytes?: number;
  imageCompressionThresholdBytes?: number;
  maxVideoBytes?: number;
  maxImageWidth?: number;
  maxImageHeight?: number;
  maxVideoWidth?: number;
  maxVideoHeight?: number;
  signal?: AbortSignal;
  onVideoProgress?: (progress: number) => void;
};

export type PreparedPostMedia = {
  uri: string;
  blob?: Blob;
  mimeType: string;
  size: number;
  width: number;
  height: number;
  compressed: boolean;
  originalSize: number;
};

export function getResizeDimensions(
  width: number,
  height: number,
  maxWidth: number,
  maxHeight: number,
): { width: number; height: number; maxDimension: number } | null {
  if (width <= 0 || height <= 0 || maxWidth <= 0 || maxHeight <= 0) {
    throw new Error('Les dimensions du média sont invalides.');
  }
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  if (scale >= 1) return null;
  const resizedWidth = Math.max(1, Math.round(width * scale));
  const resizedHeight = Math.max(1, Math.round(height * scale));
  return {
    width: resizedWidth,
    height: resizedHeight,
    maxDimension: Math.max(resizedWidth, resizedHeight),
  };
}

async function readBlob(uri: string, providedBlob?: Blob): Promise<Blob> {
  if (providedBlob) return providedBlob;
  const response = await fetchSessionResource(uri);
  if (!response.ok) throw new Error('Impossible de lire le média sélectionné.');
  return response.blob();
}

async function fileSize(uri: string): Promise<number> {
  if (Platform.OS !== 'web') {
    const file = new ExpoFile(uri);
    if (!file.exists || file.size === null) throw new Error('Le média sélectionné est introuvable.');
    return file.size;
  }
  return (await readBlob(uri)).size;
}

export async function prepareMediaForUpload(
  media: MediaPreparationInput,
  providedBlob?: Blob,
  options: MediaPreparationOptions = {},
): Promise<PreparedPostMedia> {
  const originalSize = media.size || await fileSize(media.uri);
  if (media.type === 'video') {
    const maxBytes = options.maxVideoBytes ?? maximumVideoBytes;
    const resize = options.maxVideoWidth && options.maxVideoHeight
      ? getResizeDimensions(
          media.width,
          media.height,
          options.maxVideoWidth,
          options.maxVideoHeight,
        )
      : null;
    if (resize) {
      if (options.signal?.aborted) throw new Error('Le redimensionnement de la vidéo a été annulé.');
      let uri: string;
      let blob: Blob | undefined;
      let mimeType: string;
      if (Platform.OS === 'web') {
        const result = await import('./videoResize.web').then(({ resizeVideoForWeb }) =>
          resizeVideoForWeb(media.uri, providedBlob, resize, options.signal, options.onVideoProgress));
        blob = result.blob;
        uri = URL.createObjectURL(blob);
        mimeType = result.mimeType;
      } else {
        const { Video } = await import('react-native-compressor');
        let cancellationId: string | undefined;
        const cancelCompression = () => {
          if (cancellationId) Video.cancelCompression(cancellationId);
        };
        options.signal?.addEventListener('abort', cancelCompression, { once: true });
        try {
          uri = await Video.compress(media.uri, {
            compressionMethod: 'manual',
            maxSize: resize.maxDimension,
            minimumFileSizeForCompress: 0,
            getCancellationId: (id) => {
              cancellationId = id;
              if (options.signal?.aborted) cancelCompression();
            },
          }, options.onVideoProgress);
        } finally {
          options.signal?.removeEventListener('abort', cancelCompression);
        }
        mimeType = 'video/mp4';
      }
      if (options.signal?.aborted) {
        if (Platform.OS === 'web' && uri.startsWith('blob:')) URL.revokeObjectURL(uri);
        else if (Platform.OS !== 'web') {
          const temporary = new ExpoFile(uri);
          if (temporary.exists) temporary.delete();
        }
        throw new Error('Le redimensionnement de la vidéo a été annulé.');
      }
      const size = blob?.size ?? await fileSize(uri);
      if (size > maxBytes) {
        if (Platform.OS === 'web' && uri.startsWith('blob:')) URL.revokeObjectURL(uri);
        else if (Platform.OS !== 'web') {
          const temporary = new ExpoFile(uri);
          if (temporary.exists) temporary.delete();
        }
        throw new Error(`Cette vidéo dépasse la limite de ${Math.floor(maxBytes / (1024 * 1024))} Mo après redimensionnement.`);
      }
      return {
        uri,
        ...(blob ? { blob } : {}),
        mimeType,
        size,
        width: resize.width,
        height: resize.height,
        compressed: true,
        originalSize,
      };
    }
    if (originalSize > maxBytes) throw new Error(`Cette vidéo dépasse la limite de ${Math.floor(maxBytes / (1024 * 1024))} Mo.`);
    return {
      uri: media.uri,
      ...(Platform.OS === 'web' ? { blob: await readBlob(media.uri, providedBlob) } : {}),
      mimeType: media.mimeType,
      size: originalSize,
      width: media.width,
      height: media.height,
      compressed: false,
      originalSize,
    };
  }

  if (originalSize > (options.maxImageBytes ?? 50 * 1024 * 1024)) {
    throw new Error(`Cette image dépasse la limite de ${Math.floor((options.maxImageBytes ?? 50 * 1024 * 1024) / (1024 * 1024))} Mo.`);
  }
  const maxImageWidth = options.maxImageWidth ?? maximumImageDimension;
  const maxImageHeight = options.maxImageHeight ?? maximumImageDimension;
  const resize = getResizeDimensions(media.width, media.height, maxImageWidth, maxImageHeight);
  const mustReencode = originalSize > (options.imageCompressionThresholdBytes ?? imageThresholdBytes)
    || resize !== null
    || !['image/jpeg', 'image/png', 'image/webp'].includes(media.mimeType);
  if (!mustReencode) {
    return {
      uri: media.uri,
      ...(Platform.OS === 'web' ? { blob: await readBlob(media.uri, providedBlob) } : {}),
      mimeType: media.mimeType,
      size: originalSize,
      width: media.width,
      height: media.height,
      compressed: false,
      originalSize,
    };
  }

  const actions = resize
    ? resize.width / media.width <= resize.height / media.height
      ? [{ resize: { width: resize.width } }]
      : [{ resize: { height: resize.height } }]
    : [];
  const temporaryInputUri = Platform.OS === 'web' && providedBlob
    ? URL.createObjectURL(providedBlob)
    : null;
  let result: Awaited<ReturnType<typeof manipulateAsync>>;
  try {
    result = await manipulateAsync(temporaryInputUri ?? media.uri, actions, {
      compress: 0.72,
      format: SaveFormat.JPEG,
    });
  } finally {
    if (temporaryInputUri) URL.revokeObjectURL(temporaryInputUri);
  }
  const blob = Platform.OS === 'web' ? await readBlob(result.uri) : undefined;
  const size = blob?.size ?? await fileSize(result.uri);
  if (size > (options.maxStoredImageBytes ?? 16 * 1024 * 1024)) {
    if (Platform.OS === 'web' && result.uri.startsWith('blob:')) URL.revokeObjectURL(result.uri);
    else if (Platform.OS !== 'web') {
      const temporary = new ExpoFile(result.uri);
      if (temporary.exists) temporary.delete();
    }
    throw new Error('Cette image reste trop volumineuse après compression.');
  }
  return {
    uri: result.uri,
    ...(blob ? { blob } : {}),
    mimeType: 'image/jpeg',
    size,
    width: result.width,
    height: result.height,
    compressed: true,
    originalSize,
  };
}

export function preparePostMedia(
  media: MediaPreparationInput,
  providedBlob?: Blob,
  options: Pick<MediaPreparationOptions, 'signal' | 'onVideoProgress'> = {},
): Promise<PreparedPostMedia> {
  return prepareMediaForUpload(media, providedBlob, {
    ...options,
    maxImageWidth: postMediaBounds.width,
    maxImageHeight: postMediaBounds.height,
    maxVideoWidth: postMediaBounds.width,
    maxVideoHeight: postMediaBounds.height,
  });
}