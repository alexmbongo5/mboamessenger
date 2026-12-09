import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatRelativePostDate } from '../src/components/posts/relativeDate';

describe('post relative dates', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('formats dates on runtimes without Intl.RelativeTimeFormat', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-26T12:05:00.000Z'));

    expect(formatRelativePostDate('2026-11-26T12:00:00.000Z', 'fr-FR', null)).toBe('Il y a 5 min');
    expect(formatRelativePostDate('2026-11-26T12:00:00.000Z', 'en-US', null)).toBe('5 min ago');
  });
});
