import { z } from 'zod';

const storedMediaSchema = z.array(z.object({
  id: z.string(),
  type: z.enum(['image', 'video', 'audio', 'document']),
  mimeType: z.string(),
  size: z.number(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  durationSeconds: z.number().nullable(),
  waveform: z.string().nullable(),
  fileName: z.string().nullable(),
  caption: z.string().nullable(),
  sortOrder: z.number(),
  thumbAvailable: z.union([z.boolean(), z.number()]),
}));

export function parseStoredMessageMedia(json: string): Array<{
  id: string;
  type: 'image' | 'video' | 'audio' | 'document';
  mimeType: string;
  size: number;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  waveform: number[] | null;
  fileName: string | null;
  caption: string | null;
  sortOrder: number;
  thumbAvailable: boolean;
}> {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('D1 returned invalid message media JSON.');
    throw error;
  }
  return storedMediaSchema.parse(raw).map((media) => ({
    ...media,
    thumbAvailable: Boolean(media.thumbAvailable),
    waveform: media.waveform
      ? z.array(z.number().min(0).max(1)).length(40).parse(JSON.parse(media.waveform))
      : null,
  }));
}
