import { describe, expect, it } from 'vitest';
import {
  getPostMediaLayout,
  POST_MEDIA_LANDSCAPE_MAX_RATIO,
  POST_MEDIA_PORTRAIT_MIN_RATIO,
  shouldCropPostMedia,
} from '../src/lib/posts/mediaLayout';

describe('getPostMediaLayout', () => {
  it('keeps square media square', () => {
    expect(getPostMediaLayout(1000, 1000, 700, 800)).toEqual({
      ratio: 1,
      height: 480,
    });
  });

  it('limits portrait media to 4:5', () => {
    const layout = getPostMediaLayout(1000, 4000, 700, 1200);
    expect(layout.ratio).toBe(POST_MEDIA_PORTRAIT_MIN_RATIO);
    expect(layout.height).toBe(720);
  });

  it('limits panoramic media to 1.91:1', () => {
    const layout = getPostMediaLayout(4000, 1000, 700, 1200);
    expect(layout.ratio).toBe(POST_MEDIA_LANDSCAPE_MAX_RATIO);
    expect(layout.height).toBeCloseTo(366.49, 2);
  });

  it('caps height at 60 percent of the screen', () => {
    const layout = getPostMediaLayout(1000, 700, 700, 800);
    expect(layout.height).toBe(480);
  });

  it('crops only media outside the accepted aspect-ratio range', () => {
    expect(shouldCropPostMedia(1080, 1350)).toBe(false);
    expect(shouldCropPostMedia(1080, 1080)).toBe(false);
    expect(shouldCropPostMedia(1200, 630)).toBe(false);
    expect(shouldCropPostMedia(1080, 1920)).toBe(true);
    expect(shouldCropPostMedia(4000, 1000)).toBe(true);
  });
});
