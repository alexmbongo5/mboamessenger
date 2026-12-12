import { beforeEach, describe, expect, it, vi } from 'vitest';

const { manipulateAsync, videoCompress, cancelCompression } = vi.hoisted(() => ({
  manipulateAsync: vi.fn(),
  videoCompress: vi.fn(),
  cancelCompression: vi.fn(),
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
vi.mock('react-native-compressor', () => ({
  Video: { compress: videoCompress, cancelCompression },
}));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));

import { getResizeDimensions, prepareMediaForUpload, preparePostMedia } from '../src/lib/posts/mediaPipeline';

beforeEach(() => {
  manipulateAsync.mockReset().mockResolvedValue({
    uri: 'file:///compressed.jpg',
    width: 1080,
    height: 608,
  });
  videoCompress.mockReset().mockResolvedValue('file:///compressed-video.mp4');
  cancelCompression.mockReset();
});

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
      width: 1080,
      height: 608,
    });
    expect(manipulateAsync).toHaveBeenCalledOnce();
    expect(manipulateAsync).toHaveBeenCalledWith(
      'file:///light.jpg',
      [{ resize: { width: 1080 } }],
      { compress: 0.72, format: 'jpeg' },
    );
  });

  it('does not resize an image at or below 1080×1350', async () => {
    const result = await preparePostMedia({
      ...lightImage,
      size: 300 * 1024,
      width: 1080,
      height: 1350,
    });
    expect(result).toMatchObject({ compressed: false, width: 1080, height: 1350 });
    expect(manipulateAsync).not.toHaveBeenCalled();
  });

  it('resizes oversized images to fit within 1080×1350 without changing their aspect ratio', async () => {
    manipulateAsync.mockResolvedValueOnce({
      uri: 'file:///post-resized.jpg',
      width: 1080,
      height: 1350,
    });
    const result = await preparePostMedia({
      ...lightImage,
      size: 300 * 1024,
      width: 2160,
      height: 2700,
    });
    expect(result).toMatchObject({ compressed: true, width: 1080, height: 1350 });
    expect(manipulateAsync).toHaveBeenCalledWith(
      'file:///light.jpg',
      [{ resize: { width: 1080 } }],
      { compress: 0.72, format: 'jpeg' },
    );
  });

  it('calculates bounds without enlarging and preserves portrait and landscape ratios', () => {
    expect(getResizeDimensions(1080, 1350, 1080, 1350)).toBeNull();
    expect(getResizeDimensions(2160, 2700, 1080, 1350)).toEqual({
      width: 1080,
      height: 1350,
      maxDimension: 1350,
    });
    expect(getResizeDimensions(1920, 1080, 1080, 1350)).toEqual({
      width: 1080,
      height: 608,
      maxDimension: 1080,
    });
  });

  it('re-encodes a large image without resizing when its dimensions fit the post bounds', async () => {
    manipulateAsync.mockResolvedValueOnce({
      uri: 'file:///compressed.jpg',
      width: 1000,
      height: 700,
    });
    const result = await preparePostMedia({ ...lightImage, size: 800 * 1024 });
    expect(result).toMatchObject({ compressed: true, width: 1000, height: 700 });
    expect(manipulateAsync).toHaveBeenCalledWith(
      'file:///light.jpg',
      [],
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

  it('keeps in-bounds videos unchanged and resizes oversized videos before enforcing the byte limit', async () => {
    const lightVideo = {
      type: 'video' as const,
      uri: 'file:///clip.mp4',
      mimeType: 'video/mp4',
      size: 12 * 1024 * 1024,
      width: 960,
      height: 540,
      durationSeconds: 30,
    };
    expect(await preparePostMedia(lightVideo)).toMatchObject({
      compressed: false,
      size: lightVideo.size,
      width: 960,
      height: 540,
    });
    expect(videoCompress).not.toHaveBeenCalled();

    const largeVideo = { ...lightVideo, width: 3840, height: 2160, size: 101 * 1024 * 1024 };
    expect(await preparePostMedia(largeVideo)).toMatchObject({
      compressed: true,
      mimeType: 'video/mp4',
      width: 1080,
      height: 608,
      size: 180 * 1024,
    });
    expect(videoCompress).toHaveBeenCalledWith(
      largeVideo.uri,
      expect.objectContaining({
        compressionMethod: 'manual',
        maxSize: 1080,
        minimumFileSizeForCompress: 0,
      }),
      undefined,
    );
    await expect(preparePostMedia({ ...lightVideo, size: 100 * 1024 * 1024 + 1 }))
      .rejects.toThrow('100 Mo');
    expect(videoCompress).toHaveBeenCalledOnce();
    expect(manipulateAsync).not.toHaveBeenCalled();
  });
});