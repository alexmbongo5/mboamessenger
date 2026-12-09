import { File as ExpoFile } from 'expo-file-system';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import { Platform } from 'react-native';

const imageThresholdBytes = 500 * 1024;
const maximumImageDimension = 1600;
const maximumVideoBytes = 100 * 1024 * 1024;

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

async function readBlob(uri: string, providedBlob?: Blob): Promise<Blob> {
  if (providedBlob) return providedBlob;
  const response = await fetch(uri);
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
  const mustReencode = originalSize > (options.imageCompressionThresholdBytes ?? imageThresholdBytes)
    || Math.max(media.width, media.height) > maximumImageDimension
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

  const scale = Math.min(1, maximumImageDimension / Math.max(media.width, media.height));
  const actions = scale < 1
    ? media.width >= media.height
      ? [{ resize: { width: Math.round(media.width * scale) } }]
      : [{ resize: { height: Math.round(media.height * scale) } }]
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
): Promise<PreparedPostMedia> {
  return prepareMediaForUpload(media, providedBlob);
}