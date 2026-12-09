import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import {
  getDeviceLanguage,
  resolveLanguage,
  type LanguageCode,
  type LanguagePreference,
} from './languages';
import commonEn from './locales/en/common.json';
import authEn from './locales/en/auth.json';
import chatsEn from './locales/en/chats.json';
import groupsEn from './locales/en/groups.json';
import storiesEn from './locales/en/stories.json';
import callsEn from './locales/en/calls.json';
import settingsEn from './locales/en/settings.json';
import errorsEn from './locales/en/errors.json';
import notificationsEn from './locales/en/notifications.json';
import profileEn from './locales/en/profile.json';
import postsEn from './locales/en/posts.json';
import adminEn from './locales/en/admin.json';
import welcomeEn from './locales/en/welcome.json';
import commonFr from './locales/fr/common.json';
import authFr from './locales/fr/auth.json';
import chatsFr from './locales/fr/chats.json';
import groupsFr from './locales/fr/groups.json';
import storiesFr from './locales/fr/stories.json';
import callsFr from './locales/fr/calls.json';
import settingsFr from './locales/fr/settings.json';
import errorsFr from './locales/fr/errors.json';
import notificationsFr from './locales/fr/notifications.json';
import profileFr from './locales/fr/profile.json';
import postsFr from './locales/fr/posts.json';
import adminFr from './locales/fr/admin.json';
import welcomeFr from './locales/fr/welcome.json';

export const translationNamespaces = [
  'common',
  'auth',
  'chats',
  'groups',
  'stories',
  'calls',
  'settings',
  'errors',
  'notifications',
  'profile',
  'posts',
  'admin',
  'welcome',
] as const;

const i18n = i18next.createInstance();

const initialization = i18n
  .use(initReactI18next)
  .init({
    resources: {
      en: {
        common: commonEn,
        auth: authEn,
        chats: chatsEn,
        groups: groupsEn,
        stories: storiesEn,
        calls: callsEn,
        settings: settingsEn,
        errors: errorsEn,
        notifications: notificationsEn,
        profile: profileEn,
        posts: postsEn,
        admin: adminEn,
        welcome: welcomeEn,
      },
      fr: {
        common: commonFr,
        auth: authFr,
        chats: chatsFr,
        groups: groupsFr,
        stories: storiesFr,
        calls: callsFr,
        settings: settingsFr,
        errors: errorsFr,
        notifications: notificationsFr,
        profile: profileFr,
        posts: postsFr,
        admin: adminFr,
        welcome: welcomeFr,
      },
    },
    lng: getDeviceLanguage(),
    fallbackLng: 'fr',
    defaultNS: 'common',
    ns: translationNamespaces,
    interpolation: { escapeValue: false },
    returnNull: false,
    saveMissing: false,
  });

i18n.on('missingKey', (languages, namespace, key) => {
  if (__DEV__) console.warn(`Missing translation: ${namespace}:${key} (${languages.join(', ')})`);
});

export async function applyLanguagePreference(
  preference: LanguagePreference,
  accountLanguage?: LanguageCode | null,
): Promise<void> {
  await initialization;
  await i18n.changeLanguage(resolveLanguage(preference, accountLanguage));
}

export default i18n;
