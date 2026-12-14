import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import type { LanguageCode, LanguagePreference } from '../i18n/languages';
import type { ThemeMode } from '../theme/tokens';
import { useSessionLifecycleStore } from './sessionLifecycle';

export type AuthUser = {
  id: string;
  username: string;
  displayName: string;
  phoneNumber: string | null;
  emailMasked?: string | null;
  emailVerified?: boolean;
  isVerified?: boolean;
  role?: 'user' | 'admin';
  avatarUrl?: string | null;
  about?: string | null;
  language?: LanguageCode;
};

export type TextSize = 'small' | 'medium' | 'large';
export const COOKIE_SESSION_ACCESS_TOKEN = '__mboa_cookie_session__';

type AuthState = {
  accessToken: string | null;
  csrfToken: string | null;
  user: AuthUser | null;
  languagePreference: LanguagePreference;
  themeMode: ThemeMode;
  notificationsEnabled: boolean;
  pushPromptCompleted: boolean;
  notificationPreviewEnabled: boolean;
  notificationSoundEnabled: boolean;
  notificationVibrationEnabled: boolean;
  readReceiptsEnabled: boolean;
  showOnlineStatus: boolean;
  textSize: TextSize;
  hydrated: boolean;
  setSession: (accessToken: string, user: AuthUser) => void;
  setCsrfToken: (csrfToken: string | null) => void;
  updateUser: (user: AuthUser) => void;
  setLanguagePreference: (preference: LanguagePreference) => void;
  clearSession: () => void;
  clearAccountSession: () => void;
  setThemeMode: (mode: ThemeMode) => void;
  setNotificationsEnabled: (enabled: boolean) => void;
  setPushPromptCompleted: (completed: boolean) => void;
  setNotificationPreviewEnabled: (enabled: boolean) => void;
  setNotificationSoundEnabled: (enabled: boolean) => void;
  setNotificationVibrationEnabled: (enabled: boolean) => void;
  setReadReceiptsEnabled: (enabled: boolean) => void;
  setShowOnlineStatus: (enabled: boolean) => void;
  setTextSize: (size: TextSize) => void;
  setHydrated: (hydrated: boolean) => void;
};

const secureStorage: StateStorage = {
  getItem: (key) => SecureStore.getItemAsync(key),
  setItem: (key, value) => SecureStore.setItemAsync(key, value),
  removeItem: (key) => SecureStore.deleteItemAsync(key),
};

// Browser storage cannot protect bearer tokens, so web sessions stay memory-only.
const webSessionStorage = new Map<string, string>();
const webStorage: StateStorage = {
  getItem: (key) => webSessionStorage.get(key) ?? null,
  setItem: (key, value) => { webSessionStorage.set(key, value); },
  removeItem: (key) => { webSessionStorage.delete(key); },
};

export const useAuthStore = create<AuthState>()(
  persist(
    (set) => ({
      accessToken: null,
      csrfToken: null,
      user: null,
      languagePreference: 'account',
      themeMode: 'system',
      notificationsEnabled: true,
      pushPromptCompleted: false,
      notificationPreviewEnabled: true,
      notificationSoundEnabled: true,
      notificationVibrationEnabled: true,
      readReceiptsEnabled: true,
      showOnlineStatus: true,
      textSize: 'medium',
      hydrated: false,
      setSession: (accessToken, user) => {
        useSessionLifecycleStore.getState().resetSession();
        set((state) => ({
          accessToken,
          user,
          languagePreference: state.languagePreference === 'device' ? 'device' : 'account',
          pushPromptCompleted: state.user?.id === user.id ? state.pushPromptCompleted : false,
        }));
      },
      setCsrfToken: (csrfToken) => set({ csrfToken }),
      updateUser: (user) => set({ user }),
      setLanguagePreference: (languagePreference) => set({ languagePreference }),
      clearSession: () => set({
        accessToken: null,
        csrfToken: null,
        user: null,
        pushPromptCompleted: false,
      }),
      clearAccountSession: () => set({
        accessToken: null,
        csrfToken: null,
        user: null,
        languagePreference: 'device',
        themeMode: 'system',
        notificationsEnabled: true,
        pushPromptCompleted: false,
        notificationPreviewEnabled: true,
        notificationSoundEnabled: true,
        notificationVibrationEnabled: true,
        readReceiptsEnabled: true,
        showOnlineStatus: true,
        textSize: 'medium',
      }),
      setThemeMode: (themeMode) => set({ themeMode }),
      setNotificationsEnabled: (notificationsEnabled) => set({ notificationsEnabled }),
      setPushPromptCompleted: (pushPromptCompleted) => set({ pushPromptCompleted }),
      setNotificationPreviewEnabled: (notificationPreviewEnabled) => set({ notificationPreviewEnabled }),
      setNotificationSoundEnabled: (notificationSoundEnabled) => set({ notificationSoundEnabled }),
      setNotificationVibrationEnabled: (notificationVibrationEnabled) => set({ notificationVibrationEnabled }),
      setReadReceiptsEnabled: (readReceiptsEnabled) => set({ readReceiptsEnabled }),
      setShowOnlineStatus: (showOnlineStatus) => set({ showOnlineStatus }),
      setTextSize: (textSize) => set({ textSize }),
      setHydrated: (hydrated) => set({ hydrated }),
    }),
    {
      name: 'mboa-auth',
      storage: createJSONStorage(() => (Platform.OS === 'web' ? webStorage : secureStorage)),
      partialize: (state) => ({
        accessToken: state.accessToken,
        user: state.user,
        languagePreference: state.languagePreference,
        themeMode: state.themeMode,
        notificationsEnabled: state.notificationsEnabled,
        pushPromptCompleted: state.pushPromptCompleted,
        notificationPreviewEnabled: state.notificationPreviewEnabled,
        notificationSoundEnabled: state.notificationSoundEnabled,
        notificationVibrationEnabled: state.notificationVibrationEnabled,
        readReceiptsEnabled: state.readReceiptsEnabled,
        showOnlineStatus: state.showOnlineStatus,
        textSize: state.textSize,
      }),
      onRehydrateStorage: () => (state, error) => {
        if (error) console.error('Impossible de restaurer la session enregistrée.', error);
        state?.setHydrated(true);
      },
    },
  ),
);
