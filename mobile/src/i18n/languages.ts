import { getLocales } from 'expo-localization';

export const supportedLanguages = [
  { code: 'fr', name: 'Français', direction: 'ltr' },
  { code: 'en', name: 'English', direction: 'ltr' },
] as const;

export type LanguageCode = (typeof supportedLanguages)[number]['code'];
export type LanguagePreference = LanguageCode | 'device' | 'account';

export function getDeviceLanguage(): LanguageCode {
  for (const locale of getLocales()) {
    const languageCode = locale.languageCode?.toLowerCase();
    if (languageCode === 'fr' || languageCode === 'en') return languageCode;
  }
  return 'fr';
}

export function resolveLanguage(
  preference: LanguagePreference,
  accountLanguage?: LanguageCode | null,
): LanguageCode {
  if (preference === 'device') return getDeviceLanguage();
  if (preference === 'account') return accountLanguage ?? getDeviceLanguage();
  return preference;
}

export function isLanguageCode(value: unknown): value is LanguageCode {
  return value === 'fr' || value === 'en';
}
