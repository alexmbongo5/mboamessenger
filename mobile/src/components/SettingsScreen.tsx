import Constants from 'expo-constants';
import * as Clipboard from 'expo-clipboard';
import * as Device from 'expo-device';
import { useRouter, type Href } from 'expo-router';
import { useEffect, useState } from 'react';
import {
  Alert,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  Switch,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ApiClientError,
  authApi,
  conversationApi,
  getApiErrorMessage,
  profileApi,
} from '../api/client';
import { BottomSheet } from './BottomSheet';
import { Button } from './Button';
import { Header } from './Header';
import { Input } from './Input';
import { Toast } from './Toast';
import { useAuthStore, type TextSize } from '../store/auth';
import { useSyncStore } from '../store/sync';
import {
  clearLocalData,
  clearStoryMediaCache,
  getLocalPreference,
  getStoryMediaCacheSize,
  setLocalPreference,
  trimStoryMediaCache,
} from '../data/localDatabase';
import { stopOfflineSync, syncNow } from '../data/syncService';
import { useTheme } from '../theme/ThemeProvider';
import type { ThemeMode } from '../theme/tokens';
import { radii, spacing, typography } from '../theme/tokens';
import { AppIcon, type AppIconName } from './AppIcon';
import { useTranslation } from 'react-i18next';
import { requestPushPermission, syncPushRegistration, unregisterPushToken } from '../notifications/pushService';
import { LanguageSettingsContent } from './LanguageSelector';
import { SUPPORT_EMAIL } from '../config/support';
import { finishDeletedAccountSession } from '../session/accountDeletion';

const themeOptions: { value: ThemeMode; label: string; icon: AppIconName }[] = [
  { value: 'light', label: 'appearance.themes.light', icon: 'sun' },
  { value: 'dark', label: 'appearance.themes.dark', icon: 'moon' },
  { value: 'system', label: 'appearance.themes.system', icon: 'system' },
];
const sizeOptions: { value: TextSize; label: string }[] = [
  { value: 'small', label: 'appearance.textSizes.small' },
  { value: 'medium', label: 'appearance.textSizes.medium' },
  { value: 'large', label: 'appearance.textSizes.large' },
];

function strength(password: string): number {
  if (!password) return 0;
  return [
    password.length >= 8,
    password.length >= 12,
    /[a-z]/.test(password) && /[A-Z]/.test(password),
    /\d/.test(password),
    /[^a-zA-Z0-9]/.test(password),
  ].filter(Boolean).length;
}

function SectionTitle({ icon, title, colors }: { icon: AppIconName; title: string; colors: ReturnType<typeof useTheme>['colors'] }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.md, paddingTop: spacing.xl, paddingBottom: spacing.sm }}>
      <AppIcon name={icon} size={18} color={colors.primary} />
      <Text style={{ color: colors.secondaryText, fontFamily: 'Inter_700Bold', fontSize: typography.caption, textTransform: 'uppercase', letterSpacing: 0.6 }}>
        {title}
      </Text>
    </View>
  );
}

function SettingRow({
  icon,
  title,
  subtitle,
  onPress,
  trailing,
  destructive = false,
  disabled = false,
  colors,
}: {
  icon: AppIconName;
  title: string;
  subtitle?: string;
  onPress?: () => void;
  trailing?: React.ReactNode;
  destructive?: boolean;
  disabled?: boolean;
  colors: ReturnType<typeof useTheme>['colors'];
}) {
  return (
    <Pressable
      accessibilityRole={onPress ? 'button' : undefined}
      accessibilityLabel={title}
      disabled={!onPress || disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 56,
        paddingHorizontal: spacing.md,
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.md,
        backgroundColor: pressed ? colors.raised : colors.surface,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
      })}
    >
      <View style={{
        width: 36,
        height: 36,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: radii.pill,
        backgroundColor: destructive ? colors.danger + '1A' : colors.primarySoft,
      }}>
        <AppIcon name={icon} size={18} color={destructive ? colors.danger : colors.secondaryText} />
      </View>
      <View style={{ flex: 1, minWidth: 0, justifyContent: 'center', paddingVertical: spacing.sm }}>
        <Text style={{ color: destructive ? colors.danger : colors.text, fontFamily: 'Inter_500Medium', fontSize: typography.secondary }}>
          {title}
        </Text>
        {subtitle ? <Text numberOfLines={1} style={{ marginTop: 2, color: colors.mutedText, fontSize: typography.caption }}>{subtitle}</Text> : null}
      </View>
      {trailing ?? (onPress ? <AppIcon name="chevronRight" size={18} color={colors.mutedText} /> : null)}
    </Pressable>
  );
}

export function SettingsScreen() {
  const { t, i18n } = useTranslation('settings');
  const { colors, mode, setMode } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { width } = useWindowDimensions();
  const accessToken = useAuthStore((state) => state.accessToken);
  const authUser = useAuthStore((state) => state.user);
  const clearSession = useAuthStore((state) => state.clearSession);
  const notificationsEnabled = useAuthStore((state) => state.notificationsEnabled);
  const setNotificationsEnabled = useAuthStore((state) => state.setNotificationsEnabled);
  const notificationPreviewEnabled = useAuthStore((state) => state.notificationPreviewEnabled);
  const setNotificationPreviewEnabled = useAuthStore((state) => state.setNotificationPreviewEnabled);
  const notificationSoundEnabled = useAuthStore((state) => state.notificationSoundEnabled);
  const setNotificationSoundEnabled = useAuthStore((state) => state.setNotificationSoundEnabled);
  const notificationVibrationEnabled = useAuthStore((state) => state.notificationVibrationEnabled);
  const setNotificationVibrationEnabled = useAuthStore((state) => state.setNotificationVibrationEnabled);
  const setPushPromptCompleted = useAuthStore((state) => state.setPushPromptCompleted);
  const readReceiptsEnabled = useAuthStore((state) => state.readReceiptsEnabled);
  const setReadReceiptsEnabled = useAuthStore((state) => state.setReadReceiptsEnabled);
  const showOnlineStatus = useAuthStore((state) => state.showOnlineStatus);
  const setShowOnlineStatus = useAuthStore((state) => state.setShowOnlineStatus);
  const textSize = useAuthStore((state) => state.textSize);
  const setTextSize = useAuthStore((state) => state.setTextSize);
  const isOnline = useSyncStore((state) => state.isOnline);
  const isSyncing = useSyncStore((state) => state.isSyncing);
  const lastSyncedAt = useSyncStore((state) => state.lastSyncedAt);
  const [passwordSheetVisible, setPasswordSheetVisible] = useState(false);
  const [deleteSheetVisible, setDeleteSheetVisible] = useState(false);
  const [deleteCanRetry, setDeleteCanRetry] = useState(false);
  const [logoutSheetVisible, setLogoutSheetVisible] = useState(false);
  const [languageSheetVisible, setLanguageSheetVisible] = useState(false);
  const [supportFallbackVisible, setSupportFallbackVisible] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteConfirmation, setDeleteConfirmation] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [toast, setToast] = useState('');
  const [keepArchived, setKeepArchived] = useState(true);
  const [isLoadingArchivedPreference, setIsLoadingArchivedPreference] = useState(true);
  const [storyCacheLimitMb, setStoryCacheLimitMb] = useState(200);
  const [storyCacheUsedBytes, setStoryCacheUsedBytes] = useState(0);
  const [autoDownloadStories, setAutoDownloadStories] = useState(false);
  const [storageError, setStorageError] = useState('');
  const isWide = width >= 720;
  const version = Constants.expoConfig?.version ?? '0.1.0';
  const passwordStrength = strength(newPassword);
  const switchColor = { true: colors.primary, false: colors.border };

  const showSuccess = (message: string) => {
    setToast(message);
    setTimeout(() => setToast(''), 2400);
  };

  const contactSupport = async () => {
    const username = authUser?.username ?? '';
    const system = Platform.OS === 'web'
      ? t('help.systemWeb')
      : `${Device.osName ?? Platform.OS} ${Device.osVersion ?? Platform.Version}`;
    const subject = `Assistance Mboa Messenger – @${username}`;
    const body = [
      t('help.emailBodyIntro'),
      '',
      t('help.diagnosticsTitle'),
      `${t('help.diagnosticUsername')} : @${username}`,
      `${t('help.diagnosticVersion')} : ${version}`,
      `${t('help.diagnosticSystem')} : ${system}`,
      `${t('help.diagnosticModel')} : ${Device.modelName ?? t('help.notAvailable')}`,
      `${t('help.diagnosticLanguage')} : ${i18n.resolvedLanguage ?? i18n.language}`,
    ].join('\n');
    const mailto = `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    try {
      await Linking.openURL(mailto);
    } catch {
      setSupportFallbackVisible(true);
    }
  };

  useEffect(() => {
    let active = true;
    setIsLoadingArchivedPreference(true);
    void (async () => {
      const cached = await getLocalPreference('keepArchived');
      if (active && typeof cached === 'boolean') setKeepArchived(cached);
      if (!accessToken || isOnline === false) return;
      const value = await conversationApi.getArchivedPreference(accessToken);
      if (!active) return;
      setKeepArchived(value);
      await setLocalPreference('keepArchived', value);
    })().catch((error: unknown) => {
      if (active) {
        setErrorMessage(getApiErrorMessage(error, t('errors.archivedPreferenceSync')));
      }
    }).finally(() => {
      if (active) setIsLoadingArchivedPreference(false);
    });
    return () => { active = false; };
  }, [accessToken, isOnline, t]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      getLocalPreference('storyCacheLimitBytes'),
      getLocalPreference('autoDownloadStories'),
    ]).then(async ([configuredLimit, autoDownload]) => {
      if (!active) return;
      const limitBytes = typeof configuredLimit === 'number' && configuredLimit > 0
        ? configuredLimit
        : 200 * 1024 * 1024;
      setStoryCacheLimitMb(Math.round(limitBytes / (1024 * 1024)));
      if (typeof autoDownload === 'boolean') setAutoDownloadStories(autoDownload);
      await trimStoryMediaCache(limitBytes);
      const usedBytes = await getStoryMediaCacheSize();
      if (!active) return;
      setStoryCacheUsedBytes(usedBytes);
    }).catch((error: unknown) => {
      console.error('Impossible de lire la taille du cache des stories.', error);
      if (active) setStorageError(getApiErrorMessage(error, t('errors.storageRead')));
    });
    return () => { active = false; };
  }, [t]);

  const updateStoryCacheLimit = async (limitMb: number) => {
    setStoryCacheLimitMb(limitMb);
    try {
      const limitBytes = limitMb * 1024 * 1024;
      await setLocalPreference('storyCacheLimitBytes', limitBytes);
      await trimStoryMediaCache(limitBytes);
      setStoryCacheUsedBytes(await getStoryMediaCacheSize());
    } catch (error) {
      setStorageError(getApiErrorMessage(error, t('errors.cacheLimit')));
    }
  };

  const clearStoryCache = async () => {
    try {
      await clearStoryMediaCache();
      setStoryCacheUsedBytes(0);
      showSuccess(t('cache.cleared'));
    } catch (error) {
      setStorageError(getApiErrorMessage(error, t('errors.cacheClear')));
    }
  };

  const updateAutoDownloadStories = async (value: boolean) => {
    const previous = autoDownloadStories;
    setAutoDownloadStories(value);
    setStorageError('');
    try {
      await setLocalPreference('autoDownloadStories', value);
    } catch (error) {
      setAutoDownloadStories(previous);
      setStorageError(getApiErrorMessage(error, t('errors.autoDownloadSave')));
    }
  };
  const updateKeepArchived = async (value: boolean) => {
    const previous = keepArchived;
    if (!accessToken || isOnline === false) return;
    setKeepArchived(value);
    setErrorMessage('');
    try {
      await setLocalPreference('keepArchived', value);
      await conversationApi.updateArchivedPreference(value, accessToken);
      showSuccess(t('feedback.preferenceSaved'));
    } catch (error) {
      setKeepArchived(previous);
      try {
        await setLocalPreference('keepArchived', previous);
      } catch (storageError) {
        console.error('Impossible de restaurer la préférence locale des discussions archivées.', storageError);
      }
      setErrorMessage(getApiErrorMessage(error, t('errors.preferenceSave')));
    }
  };

  const savePushPreferences = async (next: {
    enabled: boolean;
    showPreview: boolean;
    sound: boolean;
    vibration: boolean;
  }) => {
    setNotificationsEnabled(next.enabled);
    setNotificationPreviewEnabled(next.showPreview);
    setNotificationSoundEnabled(next.sound);
    setNotificationVibrationEnabled(next.vibration);
    if (!accessToken) return;
    try {
      if (next.enabled && !await requestPushPermission()) {
        setNotificationsEnabled(false);
        Alert.alert(
          t('notifications.blockedTitle'),
          t('notifications.blockedMessage'),
          [
            { text: t('actions.later'), style: 'cancel' },
            { text: t('actions.openSettings'), onPress: () => { void Linking.openSettings(); } },
          ],
        );
        return;
      }
      if (next.enabled) {
        await syncPushRegistration(accessToken, next);
        setPushPromptCompleted(true);
      } else {
        await unregisterPushToken(accessToken);
      }
    } catch (error) {
      console.error('Impossible d’enregistrer les préférences de notifications.', error);
      setErrorMessage(getApiErrorMessage(error, t('errors.notificationsSave')));
    }
  };

  const submitPassword = async () => {
    if (!accessToken) return;
    if (newPassword !== confirmPassword) {
      setErrorMessage(t('password.errors.mismatch'));
      return;
    }
    if (passwordStrength < 2) {
      setErrorMessage(t('password.errors.weak'));
      return;
    }
    setIsSubmitting(true);
    setErrorMessage('');
    try {
      await authApi.changePassword({ currentPassword, newPassword }, accessToken);
      setPasswordSheetVisible(false);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      showSuccess(t('password.changed'));
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, t('errors.passwordChange')));
    } finally {
      setIsSubmitting(false);
    }
  };

  const submitDelete = async () => {
    if (!accessToken) return;
    setDeleteCanRetry(false);
    if (deleteConfirmation !== t('delete.confirmWord')) {
      setErrorMessage(t('delete.errors.confirmWord'));
      return;
    }
    setIsSubmitting(true);
    setErrorMessage('');
    try {
      await profileApi.deleteAccount(deletePassword, accessToken);
    } catch (error) {
      const alreadyDeleted = error instanceof ApiClientError
        && (error.status === 401 || error.status === 404)
        && error.code !== 'INVALID_CREDENTIALS';
      if (alreadyDeleted) {
        setDeleteSheetVisible(false);
        try {
          await finishDeletedAccountSession(true);
        } finally {
          router.dismissAll();
          router.replace('/(auth)/login');
          setIsSubmitting(false);
        }
        return;
      }
      if (
        error instanceof ApiClientError
        && ((error.status ?? 0) >= 500
          || ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'REQUEST_ABORTED'].includes(error.code))
      ) {
        setErrorMessage(t('delete.errors.retry'));
        setDeleteCanRetry(true);
      } else {
        setErrorMessage(getApiErrorMessage(error, t('errors.accountDelete')));
      }
      setIsSubmitting(false);
      return;
    }
    setDeleteSheetVisible(false);
    try {
      await finishDeletedAccountSession(true);
    } finally {
      router.dismissAll();
      router.replace('/(auth)/login');
      setIsSubmitting(false);
    }
  };

  const SwitchControl = ({ value, label, onValueChange, disabled = false }: {
    value: boolean; label: string; onValueChange: (value: boolean) => void; disabled?: boolean;
  }) => (
    <Switch
      accessibilityLabel={label}
      value={value}
      onValueChange={onValueChange}
      disabled={disabled}
      trackColor={switchColor}
      thumbColor={colors.surface}
    />
  );

  const logout = async () => {
    try {
      if (accessToken) {
        try {
          await unregisterPushToken(accessToken);
        } catch (error) {
          console.error('Impossible de supprimer le jeton push avant la déconnexion.', error);
        }
        try {
          await authApi.logout(accessToken);
        } catch (error) {
          console.warn('La déconnexion distante a échoué ; la session locale sera tout de même effacée.', error);
        }
      }
      await stopOfflineSync();
      await clearLocalData();
      setLogoutSheetVisible(false);
      clearSession();
    } catch (error) {
      console.error('Impossible d’effacer les données locales avant la déconnexion.', error);
      setErrorMessage(t('errors.logoutLocalData'));
    }
  };

  const lastSyncLabel = lastSyncedAt
    ? t('sync.last', {
        date: new Intl.DateTimeFormat(i18n.resolvedLanguage ?? i18n.language, {
          day: 'numeric',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit',
        }).format(new Date(lastSyncedAt)),
      })
    : t('sync.never');

  return (
    <View style={{ flex: 1, backgroundColor: colors.background, paddingTop: insets.top }}>
      <Header title={t('title')} onBack={() => router.back()} />
      <ScrollView contentContainerStyle={{ alignItems: 'center', paddingBottom: Math.max(insets.bottom, spacing.xl) }}>
        <View style={{ width: '100%', maxWidth: isWide ? 760 : 640, paddingHorizontal: spacing.md, alignSelf: 'center' }}>
          <SectionTitle icon="profile" title={t('sections.account')} colors={colors} />
          <SettingRow
            icon="globe"
            title={t('language.title')}
            subtitle={t('language.description')}
            onPress={() => setLanguageSheetVisible(true)}
            colors={colors}
          />
          <SettingRow icon="profile" title={t('account.profile')} subtitle={t('account.profileDescription')} onPress={() => router.push('/(app)/(tabs)/profile')} colors={colors} />
          {authUser?.role === 'admin' ? (
            <SettingRow
              icon="lock"
              title={t('account.administration')}
              onPress={() => router.push('/(app)/administration' as Href)}
              colors={colors}
            />
          ) : null}
          <SettingRow
            icon="mail"
            title={t('account.emailRecovery')}
            subtitle={authUser?.emailVerified
              ? t('account.emailRecoveryVerified')
              : t('account.emailRecoveryMissing')}
            onPress={() => router.push('/(app)/(tabs)/profile')}
            colors={colors}
          />
          <SettingRow icon="password" title={t('account.changePassword')} onPress={() => { setErrorMessage(''); setPasswordSheetVisible(true); }} colors={colors} />

          <SectionTitle icon="chats" title={t('sections.chats')} colors={colors} />
          <SettingRow
            icon="archive"
            title={t('chats.archived.title')}
            subtitle={isLoadingArchivedPreference
              ? t('chats.archived.loading')
              : t('chats.archived.description')}
            trailing={<SwitchControl
              value={keepArchived}
              label={t('chats.archived.title')}
              disabled={isOnline === false || isLoadingArchivedPreference}
              onValueChange={(value) => { void updateKeepArchived(value); }}
            />}
            colors={colors}
          />
          <SettingRow
            icon="checks"
            title={t('chats.readReceipts.title')}
            subtitle={t('chats.readReceipts.description')}
            trailing={<SwitchControl value={readReceiptsEnabled} label={t('chats.readReceipts.title')} onValueChange={setReadReceiptsEnabled} />}
            colors={colors}
          />

          <SectionTitle icon="mute" title={t('sections.notifications')} colors={colors} />
          <SettingRow
            icon="chat"
            title={t('notifications.enabled')}
            subtitle={t('notifications.enabledDescription')}
            trailing={<SwitchControl
              value={notificationsEnabled}
              label={t('notifications.enabled')}
              onValueChange={(value) => { void savePushPreferences({
                enabled: value,
                showPreview: notificationPreviewEnabled,
                sound: notificationSoundEnabled,
                vibration: notificationVibrationEnabled,
              }); }}
            />}
            colors={colors}
          />
          <SettingRow
            icon="chat"
            title={t('notifications.preview')}
            subtitle={t('notifications.previewDescription')}
            trailing={<SwitchControl value={notificationPreviewEnabled} label={t('notifications.preview')} onValueChange={(value) => {
              void savePushPreferences({
                enabled: notificationsEnabled,
                showPreview: value,
                sound: notificationSoundEnabled,
                vibration: notificationVibrationEnabled,
              });
            }} />}
            colors={colors}
          />
          <SettingRow
            icon="audio"
            title={t('notifications.sound')}
            subtitle={t('notifications.soundDescription')}
            trailing={<SwitchControl value={notificationSoundEnabled} label={t('notifications.sound')} onValueChange={(value) => {
              void savePushPreferences({
                enabled: notificationsEnabled,
                showPreview: notificationPreviewEnabled,
                sound: value,
                vibration: notificationVibrationEnabled,
              });
            }} />}
            colors={colors}
          />
          <SettingRow
            icon="mute"
            title={t('notifications.vibration')}
            subtitle={t('notifications.vibrationDescription')}
            trailing={<SwitchControl value={notificationVibrationEnabled} label={t('notifications.vibration')} onValueChange={(value) => {
              void savePushPreferences({
                enabled: notificationsEnabled,
                showPreview: notificationPreviewEnabled,
                sound: notificationSoundEnabled,
                vibration: value,
              });
            }} />}
            colors={colors}
          />

          <SectionTitle icon="sun" title={t('sections.appearance')} colors={colors} />
          <View style={{ gap: spacing.sm, padding: spacing.md, backgroundColor: colors.surface }}>
            <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>{t('appearance.theme')}</Text>
            <View accessibilityRole="radiogroup" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm }}>
              {themeOptions.map((option) => {
                const selected = mode === option.value;
                return (
                  <Pressable
                    key={option.value}
                    accessibilityRole="radio"
                    accessibilityLabel={t('appearance.themeOption', { theme: t(option.label) })}
                    accessibilityState={{ checked: selected }}
                    onPress={() => setMode(option.value)}
                    style={{
                      minHeight: 44,
                      minWidth: 104,
                      paddingHorizontal: spacing.md,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: spacing.xs,
                      borderRadius: radii.md,
                      borderWidth: 1,
                      borderColor: selected ? colors.primary : colors.border,
                      backgroundColor: selected ? colors.primarySoft : colors.surface,
                    }}
                  >
                    <AppIcon name={option.icon} size={18} color={selected ? colors.primary : colors.mutedText} />
                    <Text style={{ color: selected ? colors.secondaryText : colors.text, fontSize: typography.caption }}>{t(option.label)}</Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>{t('appearance.preview')}</Text>
            <View style={{ minHeight: 56, flexDirection: 'row', alignItems: 'center', padding: spacing.md, gap: spacing.md, borderRadius: radii.md, backgroundColor: colors.background }}>
              <View style={{ width: 30, height: 30, borderRadius: radii.pill, backgroundColor: colors.primary }} />
              <View style={{ flex: 1, gap: 3 }}>
                <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>mboa Messenger</Text>
                <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>{t('appearance.previewDescription')}</Text>
              </View>
              <View style={{ width: 32, height: 20, borderRadius: radii.pill, backgroundColor: colors.primarySoft }} />
            </View>
            <Text style={{ marginTop: spacing.sm, color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>{t('appearance.textSize')}</Text>
            <View accessibilityRole="radiogroup" style={{ flexDirection: 'row', gap: spacing.sm }}>
              {sizeOptions.map((option) => (
                <Pressable
                  key={option.value}
                  accessibilityRole="radio"
                  accessibilityLabel={t('appearance.textSizeOption', { size: t(option.label) })}
                  accessibilityState={{ checked: textSize === option.value }}
                  onPress={() => setTextSize(option.value)}
                  style={{
                    flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center',
                    borderRadius: radii.md, borderWidth: 1,
                    borderColor: textSize === option.value ? colors.primary : colors.border,
                    backgroundColor: textSize === option.value ? colors.primarySoft : colors.surface,
                  }}
                >
                  <Text style={{ color: colors.text, fontSize: option.value === 'small' ? 11 : option.value === 'large' ? 16 : 13 }}>
                    {t(option.label)}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>

          <SectionTitle icon="lock" title={t('sections.privacy')} colors={colors} />
          <SettingRow
            icon="profile"
            title={t('privacy.onlineStatus')}
            subtitle={t('privacy.localPreference')}
            trailing={<SwitchControl value={showOnlineStatus} label={t('privacy.onlineStatus')} onValueChange={setShowOnlineStatus} />}
            colors={colors}
          />
          <SettingRow
            icon="users"
            title={t('privacy.blockedContacts')}
            subtitle={t('privacy.blockedContactsDescription')}
            onPress={() => router.push('/(app)/blocked-contacts')}
            colors={colors}
          />

          <SectionTitle icon="info" title={t('sections.help')} colors={colors} />
          <SettingRow
            icon="mail"
            title={t('help.contact')}
            subtitle={t('help.contactDescription')}
            onPress={() => void contactSupport()}
            colors={colors}
          />

          <SectionTitle icon="info" title={t('sections.about')} colors={colors} />
          <SettingRow icon="chat" title="mboa Messenger" subtitle={t('about.version', { version })} colors={colors} />

          <SectionTitle icon="sync" title={t('sections.storage')} colors={colors} />
          <SettingRow icon="clock" title={lastSyncLabel} subtitle={t('sync.description')} colors={colors} />
          <SettingRow
            icon="sync"
            title={t('sync.now')}
            subtitle={t('sync.getLatest')}
            disabled={isOnline === false || isSyncing}
            onPress={() => void syncNow()}
            colors={colors}
          />
          <View style={{ padding: spacing.md, gap: spacing.md, backgroundColor: colors.surface, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <View>
              <Text style={{ color: colors.text, fontFamily: 'Inter_500Medium', fontSize: typography.secondary }}>
                {t('cache.title')}
              </Text>
              <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
                {t('cache.usage', {
                  used: new Intl.NumberFormat(i18n.resolvedLanguage ?? i18n.language, { maximumFractionDigits: 1 })
                    .format(storyCacheUsedBytes / (1024 * 1024)),
                  limit: new Intl.NumberFormat(i18n.resolvedLanguage ?? i18n.language).format(storyCacheLimitMb),
                })}
              </Text>
            </View>
            <View accessibilityRole="radiogroup" style={{ flexDirection: 'row', gap: spacing.sm }}>
              {[50, 200, 500].map((limitMb) => (
                <Pressable
                  key={limitMb}
                  accessibilityRole="radio"
                  accessibilityLabel={t('cache.limitAccessibility', { limit: limitMb })}
                  accessibilityState={{ checked: storyCacheLimitMb === limitMb }}
                  onPress={() => void updateStoryCacheLimit(limitMb)}
                  style={{
                    flex: 1,
                    minHeight: 44,
                    alignItems: 'center',
                    justifyContent: 'center',
                    borderRadius: radii.md,
                    borderWidth: 1,
                    borderColor: storyCacheLimitMb === limitMb ? colors.primary : colors.border,
                    backgroundColor: storyCacheLimitMb === limitMb ? colors.primarySoft : colors.surface,
                  }}
                >
                  <Text style={{ color: colors.text, fontSize: typography.caption }}>{t('cache.megabytes', { count: limitMb })}</Text>
                </Pressable>
              ))}
            </View>
            <Button label={t('cache.clear')} variant="outline" onPress={() => void clearStoryCache()} />
            <SettingRow
              icon="download"
              title={t('cache.autoDownload')}
              subtitle={t('cache.autoDownloadDescription')}
              trailing={<SwitchControl
                value={autoDownloadStories}
                label={t('cache.autoDownload')}
                onValueChange={(value) => { void updateAutoDownloadStories(value); }}
              />}
              colors={colors}
            />
            {storageError ? <Text accessibilityRole="alert" style={{ color: colors.danger, fontSize: typography.caption }}>{storageError}</Text> : null}
          </View>

          <SectionTitle icon="logout" title={t('sections.session')} colors={colors} />
          <SettingRow
            icon="logout"
            title={t('actions.logout')}
            onPress={() => setLogoutSheetVisible(true)}
            destructive
            colors={colors}
          />
          {authUser?.username !== 'mboa.messenger' ? (
            <SettingRow
              icon="delete"
              title={t('delete.title')}
              subtitle={t('delete.subtitle')}
              onPress={() => { setDeletePassword(''); setDeleteConfirmation(''); setErrorMessage(''); setDeleteSheetVisible(true); }}
              destructive
              colors={colors}
            />
          ) : null}
        </View>
      </ScrollView>

      <BottomSheet
        visible={languageSheetVisible}
        title={t('language.title')}
        onClose={() => setLanguageSheetVisible(false)}
      >
        <LanguageSettingsContent />
      </BottomSheet>
      <BottomSheet
        visible={logoutSheetVisible}
        title={t('logout.title')}
        onClose={() => setLogoutSheetVisible(false)}
      >
        <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
          {t('logout.description')}
        </Text>
        <Button label={t('actions.cancel')} variant="secondary" onPress={() => setLogoutSheetVisible(false)} />
        <Button
          label={t('actions.logout')}
          variant="danger"
          onPress={() => void logout()}
        />
      </BottomSheet>
      <BottomSheet
        visible={supportFallbackVisible}
        title={t('help.mailFallbackTitle')}
        onClose={() => setSupportFallbackVisible(false)}
      >
        <Text style={{ color: colors.text, fontSize: typography.secondary }}>
          {t('help.mailFallback', { email: SUPPORT_EMAIL })}
        </Text>
        <Button
          label={t('help.copyEmail')}
          onPress={() => {
            void Clipboard.setStringAsync(SUPPORT_EMAIL).then(() => {
              setSupportFallbackVisible(false);
              showSuccess(t('help.emailCopied'));
            }).catch((error: unknown) => {
              setErrorMessage(getApiErrorMessage(error, t('errors.copyEmail')));
            });
          }}
        />
        <Button label={t('actions.cancel')} variant="outline" onPress={() => setSupportFallbackVisible(false)} />
      </BottomSheet>
      <BottomSheet
        visible={passwordSheetVisible}
        title={t('account.changePassword')}
        onClose={() => { setPasswordSheetVisible(false); setErrorMessage(''); }}
      >
        <Input label={t('password.current')} value={currentPassword} onChangeText={setCurrentPassword} secureTextEntry autoComplete="current-password" />
        <Input label={t('password.new')} value={newPassword} onChangeText={setNewPassword} secureTextEntry autoComplete="new-password" />
        <View accessibilityLabel={t('password.strengthAccessibility', { strength: passwordStrength })} accessibilityRole="progressbar"
          style={{ height: 6, flexDirection: 'row', gap: 3 }}>
          {Array.from({ length: 5 }, (_, index) => (
            <View key={index} style={{ flex: 1, borderRadius: radii.pill, backgroundColor: index < passwordStrength ? (passwordStrength < 2 ? colors.danger : passwordStrength < 4 ? colors.accent : colors.primary) : colors.raised }} />
          ))}
        </View>
        <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
          {t('password.strengthHint', {
            strength: t(passwordStrength < 2 ? 'password.strengthLevels.weak' : passwordStrength < 4 ? 'password.strengthLevels.medium' : 'password.strengthLevels.strong'),
          })}
        </Text>
        <Input label={t('password.confirmNew')} value={confirmPassword} onChangeText={setConfirmPassword} secureTextEntry autoComplete="new-password" />
        {errorMessage ? <Text accessibilityRole="alert" style={{ color: colors.danger, fontSize: typography.secondary }}>{errorMessage}</Text> : null}
        <Button label={t('password.save')} onPress={() => void submitPassword()} loading={isSubmitting} />
      </BottomSheet>

      <BottomSheet
        visible={deleteSheetVisible}
        title={t('delete.title')}
        onClose={() => { setDeleteSheetVisible(false); setErrorMessage(''); }}
      >
        <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
          {t('delete.description')}
        </Text>
        <Input label={t('password.current')} value={deletePassword} onChangeText={setDeletePassword} secureTextEntry autoComplete="current-password" />
        <Input label={t('delete.confirmLabel')} value={deleteConfirmation} onChangeText={setDeleteConfirmation} autoCapitalize="characters" />
        {errorMessage ? <Text accessibilityRole="alert" style={{ color: colors.danger, fontSize: typography.secondary }}>{errorMessage}</Text> : null}
        {deleteCanRetry ? (
          <Button
            label={t('delete.retry')}
            onPress={() => void submitDelete()}
            loading={isSubmitting}
          />
        ) : (
          <Button label={t('delete.confirmAction')} variant="danger" onPress={submitDelete} loading={isSubmitting} />
        )}
      </BottomSheet>
      <Toast message={toast} visible={Boolean(toast)} tone="success" />
    </View>
  );
}
