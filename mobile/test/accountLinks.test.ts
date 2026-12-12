import { describe, expect, it } from 'vitest';
import {
  getAppAccountUrl,
  getPublicAccountUrl,
  getPublicPostUrl,
  parseSharedPostUrl,
  normalizeSharedUsername,
  parseSharedAccountUrl,
} from '../src/share/accountLinks';

describe('shared account links', () => {
  it('parses public and custom-scheme links with allowed punctuation', () => {
    expect(parseSharedAccountUrl('https://mboamessenger.com/u/Ama_K.2')).toBe('ama_k.2');
    expect(parseSharedAccountUrl('mboa://u/Ama_K.2')).toBe('ama_k.2');
  });

  it('rejects other hosts, unsupported characters, and malformed escapes', () => {
    expect(parseSharedAccountUrl('https://example.com/u/ama')).toBeNull();
    expect(parseSharedAccountUrl('mboa://u/name%2Fother')).toBeNull();
    expect(normalizeSharedUsername('%E0%A4%A')).toBeNull();
  });

  it('generates links containing only the normalized username', () => {
    expect(getPublicAccountUrl('AMA_K')).toBe('https://mboamessenger.com/u/ama_k');
    expect(getAppAccountUrl('AMA_K')).toBe('mboa://u/ama_k');
  });

  it('parses and generates stable post links', () => {
    const postId = '123e4567-e89b-42d3-a456-426614174000';
    expect(parseSharedPostUrl(`https://mboamessenger.com/p/${postId}`)).toBe(postId);
    expect(parseSharedPostUrl(`mboa://p/${postId}`)).toBe(postId);
    expect(getPublicPostUrl(postId)).toBe(`https://mboamessenger.com/p/${postId}`);
  });
});
