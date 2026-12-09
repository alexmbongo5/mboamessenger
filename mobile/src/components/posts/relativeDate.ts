import { formatRelativeDate, getServerNow } from '../../lib/dateTime';

type RelativeTimeFormatter = new (
  locale: string,
  options: Intl.RelativeTimeFormatOptions,
) => Intl.RelativeTimeFormat;

export function formatRelativePostDate(
  value: string,
  locale: string,
  Formatter: RelativeTimeFormatter | null | undefined = Intl.RelativeTimeFormat,
): string {
  return formatRelativeDate(value, locale, getServerNow(), Formatter);
}
