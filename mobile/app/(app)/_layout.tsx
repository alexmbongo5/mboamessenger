import { Redirect, Stack, type ErrorBoundaryProps } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Button } from '../../src/components/Button';
import { reportUnexpectedClientError } from '../../src/api/client';
import { useAuthStore } from '../../src/store/auth';
import { startOfflineSync } from '../../src/data/syncService';
import { PushNotificationsController } from '../../src/notifications/PushNotificationsController';
import { useTheme } from '../../src/theme/ThemeProvider';
import { realtimeSocketManager, type RealtimeConnectionStatus } from '../../src/realtime/socketManager';
import { palette, spacing, typography } from '../../src/theme/tokens';

export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  const { colors } = useTheme();
  const [incidentId, setIncidentId] = useState('');
  useEffect(() => {
    setIncidentId(reportUnexpectedClientError(error, 'authenticated-route-error-boundary'));
  }, [error]);

  return (
    <View style={{
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.lg,
      padding: spacing.xl,
      backgroundColor: colors.background,
    }}>
      <Text accessibilityRole="alert" style={{
        color: colors.text,
        fontFamily: 'Inter_600SemiBold',
        fontSize: typography.body,
        textAlign: 'center',
      }}>
        Une erreur inattendue est survenue. Réessaie dans un instant.
      </Text>
      {incidentId ? (
        <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
          Référence : {incidentId}
        </Text>
      ) : null}
      <Button
        label="Réessayer"
        onPress={() => {
          void retry().catch((retryError: unknown) => {
            reportUnexpectedClientError(retryError, 'authenticated-route-error-retry');
          });
        }}
      />
    </View>
  );
}

export default function AuthenticatedLayout() {
  const hydrated = useAuthStore((state) => state.hydrated);
  const accessToken = useAuthStore((state) => state.accessToken);
  const user = useAuthStore((state) => state.user);
  const userId = user?.id;
  const accessTokenRef = useRef(accessToken);
  accessTokenRef.current = accessToken;
  const [realtimeStatus, setRealtimeStatus] = useState<RealtimeConnectionStatus>('connecting');
  const { t } = useTranslation('chats');
  const { colors } = useTheme();

  useEffect(() => {
    if (!accessToken || !user) return;
    return startOfflineSync(accessToken, user);
  }, [accessToken, user]);

  useEffect(() => {
    const currentAccessToken = accessTokenRef.current;
    if (!currentAccessToken || !userId) return;
    return realtimeSocketManager.subscribeInbox(
      userId,
      currentAccessToken,
      () => {},
      setRealtimeStatus,
    );
  }, [userId]);

  useEffect(() => {
    if (accessToken && userId) {
      realtimeSocketManager.updateAccessToken(userId, accessToken);
    } else {
      setRealtimeStatus('offline');
    }
  }, [accessToken, userId]);

  if (!hydrated) return null;
  if (!accessToken) return <Redirect href="/(auth)/login" />;

  return (
    <>
    <PushNotificationsController />
    {realtimeStatus !== 'connected' ? (
      <View
        pointerEvents="none"
        accessibilityLiveRegion="polite"
        style={{
          position: 'absolute',
          top: spacing.xs,
          left: 0,
          right: 0,
          zIndex: 1000,
          elevation: 10,
          alignItems: 'center',
        }}
      >
        <Text
          accessibilityRole="text"
          style={{
            overflow: 'hidden',
            borderRadius: 16,
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.xs,
            color: colors.text,
            backgroundColor: palette.forestDark,
            fontFamily: 'Inter_500Medium',
            fontSize: typography.caption,
          }}
        >
          {realtimeStatus === 'offline' ? t('presence.offline') : t('presence.connecting')}
        </Text>
      </View>
    ) : null}
    <Stack
      screenOptions={{
        headerShown: false,
      }}
    >
      <Stack.Screen name="(tabs)" />
      <Stack.Screen name="conversation/[id]" options={{ animation: 'slide_from_right' }} />
      <Stack.Screen name="archived" options={{ animation: 'slide_from_right' }} />
      <Stack.Screen name="new-chat" options={{ animation: 'slide_from_bottom' }} />
      <Stack.Screen name="new-group" options={{ animation: 'slide_from_right' }} />
      <Stack.Screen name="share-account" options={{ animation: 'slide_from_right' }} />
      <Stack.Screen name="scan-account" options={{ animation: 'slide_from_right' }} />
      <Stack.Screen name="settings" options={{ animation: 'slide_from_right' }} />
      <Stack.Screen name="administration" options={{ animation: 'slide_from_right' }} />
    </Stack>
    </>
  );
}
