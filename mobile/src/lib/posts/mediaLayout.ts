export const POST_MEDIA_PORTRAIT_MIN_RATIO = 0.8;
export const POST_MEDIA_LANDSCAPE_MAX_RATIO = 1.91;
export const POST_MEDIA_MAX_SCREEN_HEIGHT = 0.6;

export function shouldCropPostMedia(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return false;
  }
  const ratio = width / height;
  return ratio < POST_MEDIA_PORTRAIT_MIN_RATIO || ratio > POST_MEDIA_LANDSCAPE_MAX_RATIO;
}

export function getPostMediaLayout(
  width: number,
  height: number,
  containerWidth: number,
  screenHeight: number,
): { ratio: number; height: number } {
  const sourceWidth = Number.isFinite(width) && width > 0 ? width : 4;
  const sourceHeight = Number.isFinite(height) && height > 0 ? height : 3;
  const sourceRatio = sourceWidth / sourceHeight;
  const ratio = Math.max(
    POST_MEDIA_PORTRAIT_MIN_RATIO,
    Math.min(POST_MEDIA_LANDSCAPE_MAX_RATIO, sourceRatio),
  );
  const mediaHeight = Math.min(
    containerWidth / ratio,
    Math.max(180, screenHeight * POST_MEDIA_MAX_SCREEN_HEIGHT),
  );
  return { ratio, height: mediaHeight };
}
