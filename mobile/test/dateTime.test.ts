import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatConversationActivity,
  formatDaySeparator,
  formatLastSeen,
  formatLocalTime,
  getServerNow,
  updateServerClock,
} from '../src/lib/dateTime';

describe('shared date and time formatting', () => {
  afterEach(() => {
    vi.useRealTimers();
    updateServerClock(Date.now(), Date.now());
  });

  it('uses local calendar days for chat separators and conversation activity', () => {
    const now = new Date(2026, 10, 26, 12, 30).getTime();
    const yesterday = new Date(2026, 10, 25, 23, 50).toISOString();
    const today = new Date(2026, 10, 26, 8, 5).toISOString();

    expect(formatDaySeparator(today, 'fr-FR', { today: 'Aujourd’hui', yesterday: 'Hier' }, now))
      .toBe('Aujourd’hui');
    expect(formatDaySeparator(yesterday, 'fr-FR', { today: 'Aujourd’hui', yesterday: 'Hier' }, now))
      .toBe('Hier');
    expect(formatConversationActivity(yesterday, 'fr-FR', { yesterday: 'Hier' }, now))
      .toBe('Hier');
    expect(formatConversationActivity(today, 'fr-FR', { yesterday: 'Hier' }, now))
      .toBe(formatLocalTime(today, 'fr-FR'));
  });

  it('uses the localized weekday within the last seven calendar days', () => {
    const now = new Date(2026, 10, 26, 12, 0).getTime();
    const recent = new Date(2026, 10, 22, 12, 0).toISOString();
    const expected = new Intl.DateTimeFormat('en-US', { weekday: 'long' }).format(new Date(recent));

    expect(formatDaySeparator(recent, 'en-US', { today: 'Today', yesterday: 'Yesterday' }, now))
      .toBe(expected);
  });

  it('formats last-seen time and applies the server clock offset', () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    const receivedAt = 1_000_000;
    updateServerClock(receivedAt + 5_000, receivedAt);
    expect(getServerNow()).toBe(2_005_000);

    const now = new Date(2026, 10, 26, 12, 0).getTime();
    const seenAt = new Date(2026, 10, 26, 11, 45).toISOString();
    expect(formatLastSeen(seenAt, 'en-US', {
      todayAt: (time) => `Seen today at ${time}`,
      yesterdayAt: (time) => `Seen yesterday at ${time}`,
      onDate: (date) => `Seen on ${date}`,
    }, now)).toBe(`Seen today at ${formatLocalTime(seenAt, 'en-US')}`);
  });
});
