import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { useLocalSearchParams, usePathname, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import {
  AppState,
  Linking,
  Modal,
  Platform,
  Pressable,
  Text,
  Vibration,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Avatar } from '../components/Avatar';
import { Button } from '../components/Button';
import { AppIcon } from '../components/AppIcon';
import { Username } from '../components/Username';
import { useAuthStore } from '../store/auth';
import { useSessionLifecycleStore } from '../store/sessionLifecycle';
import { useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/tokens';
import { getLocalConversation } from '../data/localDatabase';
import { claimMessageNotification } from './notifiedMessages';
import {
  configurePushChannels,
  requestPushPermission,
  syncPushRegistration,
  type PushPreferences,
} from './pushService';

type ForegroundPush = {
  messageId?: string;
  conversationId: string;
  title: string;
  body: string;
  senderName: string;
  senderIsVerified: boolean;
  conversationType: 'direct' | 'group';
  senderAvatarUrl: string | null;
};

function readPush(notification: Notifications.Notification): ForegroundPush | null {
  const data = notification.request.content.data ?? {};
  if (typeof data.conversationId !== 'string') return null;
  return {
    messageId: typeof data.messageId === 'string' ? data.messageId : undefined,
    conversationId: data.conversationId,
    title: notification.request.content.title ?? 'Nouveau message',
    body: notification.request.content.body ?? '',
    senderName: typeof data.senderName === 'string' ? data.senderName : 'Contact',
    senderIsVerified: data.senderIsVerified === true,
    conversationType: data.conversationType === 'group' ? 'group' : 'direct',
    senderAvatarUrl: typeof data.senderAvatarUrl === 'string' ? data.senderAvatarUrl : null,
  };
}

export function PushNotificationsController() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const pathname = usePathname();
  const routeParams = useLocalSearchParams<{ id?: string }>();
  const accessToken = useAuthStore((state) => state.accessToken);
  const userId = useAuthStore((state) => state.user?.id);
  const sessionEnded = useSessionLifecycleStore((state) => state.sessionEnded);
  const enabled = useAuthStore((state) => state.notificationsEnabled);
  const promptCompleted = useAuthStore((state) => state.pushPromptCompleted);
  const setPromptCompleted = useAuthStore((state) => state.setPushPromptCompleted);
  const showPreview = useAuthStore((state) => state.notificationPreviewEnabled);
  const sound = useAuthStore((state) => state.notificationSoundEnabled);
  const vibration = useAuthStore((state) => state.notificationVibrationEnabled);
  const [promptVisible, setPromptVisible] = useState(false);
  const [foregroundPush, setForegroundPush] = useState<ForegroundPush | null>(null);
  const [permissionError, setPermissionError] = useState('');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handledResponseId = useRef<string | null>(null);

  const preferences: PushPreferences = { enabled, showPreview, sound, vibration };

  useEffect(() => {
    if (!sessionEnded) return;
    setForegroundPush(null);
    setPromptVisible(false);
    setPermissionError('');
  }, [sessionEnded]);

  useEffect(() => {
    if (!accessToken || Platform.OS === 'web' || sessionEnded) return;
    let active = true;
    const appState = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      if (!enabled) {
        void syncPushRegistration(accessToken, preferences).catch((error: unknown) => {
          console.error('Impossible de désactiver les notifications sur cet appareil.', error);
        });
        return;
      }
      void Notifications.getPermissionsAsync().then(async (permission) => {
        if (!active || !permission.granted) return;
        await syncPushRegistration(accessToken, preferences);
        if (!promptCompleted) {
          setPromptCompleted(true);
          setPromptVisible(false);
          setPermissionError('');
        }
      }).catch((error: unknown) => {
        console.error('Impossible de renouveler le jeton de notifications.', error);
      });
    });
    void configurePushChannels().then(async () => {
      const permission = await Notifications.getPermissionsAsync();
      if (!active || !enabled || !permission.granted) return;
      await syncPushRegistration(accessToken, preferences);
    }).catch((error: unknown) => {
      console.error('Impossible d’initialiser les notifications push.', error);
    });
    if (!promptCompleted) {
      const timer = setTimeout(() => {
        if (active && Platform.OS !== 'web'
          && Constants.executionEnvironment !== 'storeClient') setPromptVisible(true);
      }, 500);
      return () => {
        active = false;
        clearTimeout(timer);
        appState.remove();
      };
    }
    return () => {
      active = false;
      appState.remove();
    };
  }, [accessToken, enabled, promptCompleted, sessionEnded, showPreview, sound, userId, vibration]);

  useEffect(() => {
    if (Platform.OS === 'web' || sessionEnded) return;
    Notifications.setNotificationHandler({
      handleNotification: async (notification) => {
        const next = readPush(notification);
        if (!enabled || !next) {
          return {
            shouldShowBanner: false,
            shouldShowList: false,
            shouldPlaySound: false,
            shouldSetBadge: false,
          };
        }
        try {
          const conversation = await getLocalConversation(next.conversationId);
          const now = Math.floor(Date.now() / 1000);
          const muted = conversation?.mutedUntil === 0
            || conversation?.mutedUntil !== null
              && conversation?.mutedUntil !== undefined
              && conversation.mutedUntil > now;
          const conversationIsOpen = pathname.includes('/conversation/')
            && routeParams.id === next.conversationId;
          return {
            shouldShowBanner: false,
            shouldShowList: false,
            shouldPlaySound: !muted && !conversationIsOpen && sound,
            shouldSetBadge: false,
          };
        } catch (error) {
          console.error('Impossible de vérifier la sourdine avant le son de notification.', error);
          return {
            shouldShowBanner: false,
            shouldShowList: false,
            shouldPlaySound: false,
            shouldSetBadge: false,
          };
        }
      },
    });
    const received = Notifications.addNotificationReceivedListener((notification) => {
      const next = readPush(notification);
      if (!next) return;
      void (async () => {
        if (next.messageId && !await claimMessageNotification(next.messageId)) return;
        if (pathname.includes('/conversation/') && routeParams.id === next.conversationId) return;
        const conversation = await getLocalConversation(next.conversationId);
        const now = Math.floor(Date.now() / 1000);
        const muted = conversation?.mutedUntil === 0
          || conversation?.mutedUntil !== null
            && conversation?.mutedUntil !== undefined
            && conversation.mutedUntil > now;
        if (muted) return;
        if (vibration && Platform.OS !== 'web') Vibration.vibrate();
        setForegroundPush(next);
        if (next.messageId) {
          console.info('message_notification_displayed', {
            messageId: next.messageId,
            source: 'local',
          });
        }
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setForegroundPush(null), 5000);
      })().catch((error: unknown) => {
        console.error('Impossible de vérifier la sourdine avant l’affichage de la notification.', error);
      });
    });
    const openConversation = (response: Notifications.NotificationResponse) => {
      const responseId = response.notification.request.identifier;
      if (handledResponseId.current === responseId) return;
      handledResponseId.current = responseId;
      const next = readPush(response.notification);
      if (!next) return;
      void Notifications.clearLastNotificationResponseAsync();
      router.push({
        pathname: '/(app)/conversation/[id]',
        params: { id: next.conversationId },
      });
    };
    const response = Notifications.addNotificationResponseReceivedListener(openConversation);
    void Notifications.getLastNotificationResponseAsync().then((lastResponse) => {
      if (lastResponse && handledResponseId.current !== lastResponse.notification.request.identifier) {
        openConversation(lastResponse);
        void Notifications.clearLastNotificationResponseAsync();
      }
    }).catch((error: unknown) => {
      console.error('Impossible de traiter la notification qui a ouvert l’application.', error);
    });
    return () => {
      received.remove();
      response.remove();
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [enabled, pathname, routeParams.id, router, sessionEnded, sound, vibration]);

  const activate = async () => {
    setPermissionError('');
    try {
      const granted = await requestPushPermission();
      if (!granted) {
        setPermissionError('Les notifications sont désactivées sur cet appareil. Tu peux les autoriser dans les réglages.');
        return;
      }
      if (!accessToken) return;
      await syncPushRegistration(accessToken, preferences);
      setPromptCompleted(true);
      setPromptVisible(false);
    } catch (error) {
      console.error('Impossible d’activer les notifications push.', error);
      setPermissionError(error instanceof Error ? error.message : 'Impossible d’activer les notifications.');
    }
  };

  const dismissPrompt = () => {
    setPromptCompleted(true);
    setPromptVisible(false);
    setPermissionError('');
  };

  const openPush = () => {
    const current = foregroundPush;
    setForegroundPush(null);
    if (!current) return;
    router.push({
      pathname: '/(app)/conversation/[id]',
      params: { id: current.conversationId },
    });
  };

  return (
    <>
      {foregroundPush ? (
        <View
          accessibilityLiveRegion="polite"
          style={{
            position: 'absolute',
            zIndex: 100,
            top: Math.max(insets.top, spacing.sm),
            left: spacing.md,
            right: spacing.md,
            minHeight: 72,
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
            padding: spacing.sm,
            borderRadius: radii.lg,
            backgroundColor: colors.surface,
            borderWidth: 1,
            borderColor: colors.border,
            shadowColor: '#000',
            shadowOpacity: 0.16,
            shadowRadius: 12,
            elevation: 8,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Ouvrir la discussion avec ${foregroundPush.senderName}`}
            onPress={openPush}
            style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}
          >
            <Avatar
              name={foregroundPush.senderName}
              initials={foregroundPush.senderName.slice(0, 1).toUpperCase()}
              size={42}
              source={foregroundPush.senderAvatarUrl ? { uri: foregroundPush.senderAvatarUrl } : undefined}
            />
            <View style={{ flex: 1 }}>
              <Username
                name={foregroundPush.title}
                isVerified={foregroundPush.conversationType === 'direct' && foregroundPush.senderIsVerified}
                style={{ flex: 1 }}
                textStyle={{ color: colors.text, fontFamily: 'Inter_600SemiBold' }}
              />
              <Text numberOfLines={2} style={{ color: colors.secondaryText, fontSize: typography.caption }}>
                {foregroundPush.body}
              </Text>
            </View>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Fermer la notification"
            onPress={() => setForegroundPush(null)}
            hitSlop={8}
            style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
          >
            <AppIcon name="close" size={20} color={colors.mutedText} />
          </Pressable>
        </View>
      ) : null}
      <Modal
        visible={promptVisible}
        transparent
        animationType="fade"
        onRequestClose={dismissPrompt}
      >
        <View style={{ flex: 1, justifyContent: 'center', padding: spacing.lg, backgroundColor: '#00000066' }}>
          <View style={{ alignItems: 'center', gap: spacing.md, padding: spacing.xl, borderRadius: radii.xl, backgroundColor: colors.surface }}>
            <View style={{ width: 72, height: 72, alignItems: 'center', justifyContent: 'center', borderRadius: radii.pill, backgroundColor: colors.primarySoft }}>
              <AppIcon name="chats" size={34} color={colors.primary} />
            </View>
            <Text style={{ color: colors.text, fontFamily: 'Inter_700Bold', fontSize: typography.title, textAlign: 'center' }}>
              Ne rate aucun message
            </Text>
            <Text style={{ color: colors.secondaryText, fontSize: typography.secondary, textAlign: 'center', lineHeight: 22 }}>
              Reçois une notification quand quelqu’un t’écrit, même si mboa est fermé.
            </Text>
            {permissionError ? (
              <Text accessibilityRole="alert" style={{ color: colors.danger, textAlign: 'center', fontSize: typography.caption }}>
                {permissionError}
              </Text>
            ) : null}
            {permissionError ? (
              <Button label="Ouvrir les réglages" onPress={() => { void Linking.openSettings(); }} />
            ) : (
              <Button label="Activer" onPress={() => { void activate(); }} />
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Plus tard"
              onPress={dismissPrompt}
              style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.md }}
            >
              <Text style={{ color: colors.secondaryText, fontFamily: 'Inter_600SemiBold' }}>Plus tard</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </>
  );
}
