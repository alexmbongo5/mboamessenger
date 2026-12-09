import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('expo-file-system', () => ({
  File: class File {},
  UploadType: {},
}));
vi.mock('expo-crypto', () => ({
  randomUUID: () => 'test-incident-id',
}));
vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'fr' }],
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'web' },
}));
vi.mock('../src/store/auth', () => ({
  COOKIE_SESSION_ACCESS_TOKEN: 'test-cookie-session',
  useAuthStore: {
    getState: () => ({ csrfToken: null, setCsrfToken: () => undefined }),
  },
}));

import { ApiClientError, getApiErrorMessage } from '../src/api/client';
import i18n from '../src/i18n';

afterEach(async () => {
  await i18n.changeLanguage('fr');
});

describe('localized API errors', () => {
  it('uses the active language for a known API error code', async () => {
    await i18n.changeLanguage('en');

    expect(getApiErrorMessage(
      new ApiClientError('INVALID_CREDENTIALS', 'Identifiants incorrects.', 401),
      'login',
    )).toBe('The credentials are incorrect.');
  });

  it('localizes a known server failure without exposing its French payload', async () => {
    await i18n.changeLanguage('en');

    expect(getApiErrorMessage(
      new ApiClientError('DATABASE_ERROR', 'La connexion est temporairement indisponible.', 500),
      'profile',
    )).toBe('The service is temporarily unavailable. Please try again.');
  });

  it('does not expose a French server message in another language for an unmapped code', async () => {
    await i18n.changeLanguage('en');

    expect(getApiErrorMessage(
      new ApiClientError('UNMAPPED_SERVER_ERROR', 'Message serveur français.', 400),
      'operation',
    )).toBe('Something went wrong. Please try again.');
  });
});
