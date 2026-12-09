export type GalleryMedia = {
  key: string;
  mediaId?: string;
  pendingUri?: string;
  kind: 'image' | 'video';
  fileName?: string | null;
  mimeType?: string;
  size?: number;
};

export type GallerySaveResult = 'saved' | 'already';
export type GallerySaveProgress = (progress: number | null) => void;

export function getGalleryFileName(media: GalleryMedia): string {
  const extensionByMimeType: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/avif': '.avif',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/webm': '.webm',
  };
  const extension = extensionByMimeType[media.mimeType ?? ''] ?? (media.kind === 'video' ? '.mp4' : '.jpg');
  const suppliedName = media.fileName
    ?.split(/[\\/]/)
    .pop()
    ?.replace(/[<>:"|?*\u0000-\u001F]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);

  if (suppliedName) {
    return /\.[a-z0-9]{2,8}$/i.test(suppliedName)
      ? suppliedName
      : `${suppliedName}${extension}`;
  }

  const now = new Date();
  const timestamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '_',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
  ].join('');
  return `mboa_${timestamp}${extension}`;
}
