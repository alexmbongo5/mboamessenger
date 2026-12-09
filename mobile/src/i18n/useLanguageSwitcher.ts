import { useCallback } from 'react';
import { profileApi } from '../api/client';
import { useAuthStore } from '../store/auth';
import { applyLanguagePreference } from './index';
import {
  resolveLanguage,
  type LanguagePreference,
} from './languages';

export function useLanguageSwitcher() {
  const accessToken = useAuthStore((state) => state.accessToken);
  const user = useAuthStore((state) => state.user);
  const languagePreference = useAuthStore((state) => state.languagePreference);
  const setLanguagePreference = useAuthStore((state) => state.setLanguagePreference);
  const updateUser = useAuthStore((state) => state.updateUser);

  const changeLanguage = useCallback(async (preference: LanguagePreference) => {
    setLanguagePreference(preference);
    const language = resolveLanguage(preference, user?.language);
    await applyLanguagePreference(preference, user?.language);

    if (accessToken) {
      const profile = await profileApi.update({ language }, accessToken);
      if (user) updateUser({ ...user, ...profile });
      setLanguagePreference(preference === 'device' ? 'device' : 'account');
    }

    return language;
  }, [accessToken, setLanguagePreference, updateUser, user]);

  return {
    languagePreference,
    changeLanguage,
    currentLanguage: resolveLanguage(languagePreference, user?.language),
  };
}
