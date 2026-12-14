import { Redirect, Stack, type ErrorBoundaryProps } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { Button } from '../../src/components/Button';
import { reportUnexpectedClientError } from '../../src/api/client';
import { useAuthStore } from '../../src/store/auth';
import { startOfflineSync } from '../../src/data/syncService';
import { PushNotificationsController } from '../../src/notifications/PushNotificationsController';
import { useTheme } from '../../src/theme/ThemeProvider';
import { realtimeSocketManager } from '../../src/realtime/socketManager';
import { spacing, typography } from '../../src/theme/tokens';
import { useSessionLifecycleStore } from '../../src/store/sessionLifecycle';

export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  const { colors } = useTheme();
  const sessionEnded = useSessionLifecycleStore((state) => state.sessionEnded);
  const [incidentId, setIncidentId] = useState('');
  useEffect(() => {
    setIncidentId(reportUnexpectedClientError(error, 'authenticated-route-error-boundary'));
  }, [error]);

  if (sessionEnded) return <Redirect href="/(auth)/login" />;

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
    );
  }, [userId]);

  useEffect(() => {
    if (accessToken && userId) {
      realtimeSocketManager.updateAccessToken(userId, accessToken);
    }
  }, [accessToken, userId]);

  if (!hydrated) return null;
  if (!accessToken) return <Redirect href="/(auth)/login" />;

  return (
    <>
    <PushNotificationsController />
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
