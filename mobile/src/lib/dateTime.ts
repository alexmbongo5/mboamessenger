let serverClockOffset = 0;
const clockListeners = new Set<() => void>();

export function getServerNow(): number {
  return Date.now() + serverClockOffset;
}

export function updateServerClock(serverTime: number, receivedAt = Date.now()): void {
  if (!Number.isFinite(serverTime) || !Number.isFinite(receivedAt)) return;
  serverClockOffset = serverTime - receivedAt;
  for (const listener of clockListeners) listener();
}

export function subscribeToServerClock(listener: () => void): () => void {
  clockListeners.add(listener);
  return () => clockListeners.delete(listener);
}

function dayIndex(date: Date): number {
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000);
}

function dayDifference(value: Date, now: Date): number {
  return dayIndex(now) - dayIndex(value);
}

function getRegionalLocale(language: string): string {
  if (/[-_]/.test(language)) return language.replace('_', '-');
  const systemLocale = new Intl.DateTimeFormat().resolvedOptions().locale;
  const region = systemLocale.split('-').reverse().find(
    (part) => /^[A-Za-z]{2}$|^\d{3}$/.test(part),
  );
  return region ? `${language}-${region}` : language;
}

export function formatLocalTime(value: string | number | Date, locale: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(getRegionalLocale(locale), {
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

export function formatFullDate(value: string | number | Date, locale: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(getRegionalLocale(locale), {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date);
}

export function formatDaySeparator(
  value: string,
  locale: string,
  labels: { today: string; yesterday: string },
  now = getServerNow(),
): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const days = dayDifference(date, new Date(now));
  if (days === 0) return labels.today;
  if (days === 1) return labels.yesterday;
  if (days >= 2 && days <= 6) {
    return new Intl.DateTimeFormat(getRegionalLocale(locale), { weekday: 'long' }).format(date);
  }
  return formatFullDate(date, locale);
}

export function formatConversationActivity(
  value: string,
  locale: string,
  labels: { yesterday: string },
  now = getServerNow(),
): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const days = dayDifference(date, new Date(now));
  if (days === 0) return formatLocalTime(date, locale);
  if (days === 1) return labels.yesterday;
  if (days >= 2 && days <= 6) {
    return new Intl.DateTimeFormat(getRegionalLocale(locale), { weekday: 'short' }).format(date);
  }
  return formatFullDate(date, locale);
}

export function formatLastSeen(
  value: string,
  locale: string,
  labels: {
    todayAt: (time: string) => string;
    yesterdayAt: (time: string) => string;
    onDate: (date: string) => string;
  },
  now = getServerNow(),
): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const days = dayDifference(date, new Date(now));
  const time = formatLocalTime(date, locale);
  if (days === 0) return labels.todayAt(time);
  if (days === 1) return labels.yesterdayAt(time);
  return labels.onDate(formatFullDate(date, locale));
}

export function formatRelativeDate(
  value: string,
  locale: string,
  now = getServerNow(),
  Formatter: (new (
    locale: string,
    options: Intl.RelativeTimeFormatOptions,
  ) => Intl.RelativeTimeFormat) | null | undefined = Intl.RelativeTimeFormat,
): string {
  const timestamp = new Date(value).getTime();
  if (Number.isNaN(timestamp)) return '';
  const delta = timestamp - now;
  const absoluteDelta = Math.abs(delta);
  const formatter = typeof Formatter === 'function'
    ? new Formatter(getRegionalLocale(locale), { numeric: 'auto' })
    : null;
  const isFrench = locale.toLowerCase().startsWith('fr');
  const fallback = (amount: number, unit: 'second' | 'minute' | 'hour' | 'day') => {
    const count = Math.abs(amount);
    if (unit === 'second' && count < 2) return isFrench ? 'À l’instant' : 'Just now';
    const abbreviations = {
      second: ['s', 'sec'],
      minute: ['min', 'min'],
      hour: ['h', 'hr'],
      day: ['j', 'day'],
    } as const;
    const abbreviation = abbreviations[unit][isFrench ? 0 : 1];
    if (isFrench) return amount < 0 ? `Il y a ${count} ${abbreviation}` : `Dans ${count} ${abbreviation}`;
    return amount < 0 ? `${count} ${abbreviation} ago` : `In ${count} ${abbreviation}`;
  };
  const format = (amount: number, unit: 'second' | 'minute' | 'hour' | 'day') =>
    formatter?.format(amount, unit) ?? fallback(amount, unit);

  if (absoluteDelta < 60_000) {
    const seconds = Math.max(1, Math.round(absoluteDelta / 1000));
    return format(Math.sign(delta) * seconds, 'second');
  }
  if (absoluteDelta < 3_600_000) {
    const minutes = Math.round(absoluteDelta / 60_000);
    return format(Math.sign(delta) * minutes, 'minute');
  }
  if (absoluteDelta < 86_400_000) {
    const hours = Math.round(absoluteDelta / 3_600_000);
    return format(Math.sign(delta) * hours, 'hour');
  }
  const days = Math.round(absoluteDelta / 86_400_000);
  return format(Math.sign(delta) * days, 'day');
}
