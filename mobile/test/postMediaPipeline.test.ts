import { beforeEach, describe, expect, it, vi } from 'vitest';

const { manipulateAsync } = vi.hoisted(() => ({
  manipulateAsync: vi.fn(async () => ({ uri: 'file:///compressed.jpg', width: 1600, height: 900 })),
}));

vi.mock('expo-file-system', () => ({
  File: class File {
    exists = true;
    constructor(readonly uri: string) {}
    get size() {
      return this.uri.includes('compressed') ? 180 * 1024 : 800 * 1024;
    }
  },
}));
vi.mock('expo-image-manipulator', () => ({
  manipulateAsync,
  SaveFormat: { JPEG: 'jpeg' },
}));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));

import { prepareMediaForUpload, preparePostMedia } from '../src/lib/posts/mediaPipeline';

beforeEach(() => manipulateAsync.mockClear());

const lightImage = {
  type: 'image' as const,
  uri: 'file:///light.jpg',
  mimeType: 'image/jpeg',
  size: 300 * 1024,
  width: 1000,
  height: 700,
};

describe('Post media storage pipeline', () => {
  it('passes light images through without recompression', async () => {
    const result = await preparePostMedia(lightImage);
    expect(result).toMatchObject({ compressed: false, size: 300 * 1024, width: 1000, height: 700 });
    expect(manipulateAsync).not.toHaveBeenCalled();
  });

  it('recompresses heavy images at upload time and reports the measured sizes', async () => {
    const result = await preparePostMedia({ ...lightImage, size: 800 * 1024, width: 2400, height: 1350 });
    expect(result).toMatchObject({
      compressed: true,
      originalSize: 800 * 1024,
      size: 180 * 1024,
      mimeType: 'image/jpeg',
      width: 1600,
      height: 900,
    });
    expect(manipulateAsync).toHaveBeenCalledOnce();
    expect(manipulateAsync).toHaveBeenCalledWith(
      'file:///light.jpg',
      [{ resize: { width: 1600 } }],
      { compress: 0.72, format: 'jpeg' },
    );
  });

  it('keeps story-sized images uncompressed below their configured storage threshold', async () => {
    const result = await prepareMediaForUpload(
      { ...lightImage, size: 2 * 1024 * 1024 },
      undefined,
      { imageCompressionThresholdBytes: 10 * 1024 * 1024 },
    );
    expect(result.compressed).toBe(false);
    expect(manipulateAsync).not.toHaveBeenCalled();
  });

  it('passes videos through unchanged up to 100 MiB and rejects larger files', async () => {
    const lightVideo = {
      type: 'video' as const,
      uri: 'file:///clip.mp4',
      mimeType: 'video/mp4',
      size: 12 * 1024 * 1024,
      width: 1280,
      height: 720,
      durationSeconds: 30,
    };
    const largeVideo = { ...lightVideo, width: 3840, height: 2160, size: 90 * 1024 * 1024 };
    expect(await preparePostMedia(largeVideo)).toMatchObject({
      compressed: false,
      size: largeVideo.size,
      width: 3840,
      height: 2160,
    });
    await expect(preparePostMedia({ ...lightVideo, size: 100 * 1024 * 1024 + 1 }))
      .rejects.toThrow('100 Mo');
    expect(manipulateAsync).not.toHaveBeenCalled();
  });
});