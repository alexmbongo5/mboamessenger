import * as Crypto from 'expo-crypto';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ApiClientError,
  conversationApi,
  reportUnexpectedClientError,
  usersApi,
} from '../../src/api/client';
import { Button } from '../../src/components/Button';
import { clearPendingAccountLink, savePendingAccountLink } from '../../src/share/pendingAccountLink';
import { normalizeSharedUsername } from '../../src/share/accountLinks';
import { openSharedAccount } from '../../src/share/openSharedAccount';
import { getLocalConversations, saveConversation } from '../../src/data/localDatabase';
import { useAuthStore } from '../../src/store/auth';
import { useTheme } from '../../src/theme/ThemeProvider';
import { spacing, typography } from '../../src/theme/tokens';
import { useTranslation } from 'react-i18next';

export default function SharedAccountRoute() {
  const { username: routeUsername } = useLocalSearchParams<{ username: string }>();
  const username = normalizeSharedUsername(routeUsername ?? '');
  const { t } = useTranslation('profile');
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const hydrated = useAuthStore((state) => state.hydrated);
  const accessToken = useAuthStore((state) => state.accessToken);
  const currentUser = useAuthStore((state) => state.user);
  const [errorMessage, setErrorMessage] = useState('');
  const [working, setWorking] = useState(true);
  const attemptRef = useRef(0);

  const openAccount = async () => {
    const attempt = ++attemptRef.current;
    setWorking(true);
    setErrorMessage('');
    if (!hydrated || !username) return;
    if (!accessToken) {
      await savePendingAccountLink(username);
      if (attempt === attemptRef.current) router.replace('/(auth)/login');
      return;
    }
    if (currentUser?.username.toLowerCase() === username) {
      await clearPendingAccountLink();
      if (attempt === attemptRef.current) router.replace('/(app)/(tabs)/profile');
      return;
    }

    try {
      const conversation = await openSharedAccount(username, accessToken, {
        getTarget: usersApi.getByUsername.bind(usersApi),
        getExistingConversation: conversationApi.getDirectByUser.bind(conversationApi),
        reopenConversation: conversationApi.createFromUser.bind(conversationApi),
        getLocalConversations,
        saveConversation,
        createId: () => `client:${Crypto.randomUUID()}`,
      });
      await clearPendingAccountLink();
      if (attempt === attemptRef.current) {
        router.replace({
          pathname: '/(app)/conversation/[id]',
          params: { id: conversation.id, focus: '1' },
        });
      }
    } catch (error) {
      if (attempt !== attemptRef.current) return;
      if (error instanceof ApiClientError && error.code === 'USER_NOT_FOUND') {
        setErrorMessage(t('share.unavailable'));
      } else if (error instanceof ApiClientError && error.code === 'UNAUTHORIZED') {
        await savePendingAccountLink(username);
        router.replace('/(auth)/login');
        return;
      } else if (
        error instanceof ApiClientError
        && ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'REQUEST_ABORTED'].includes(error.code)
      ) {
        setErrorMessage(t('share.network'));
      } else {
        const incidentId = reportUnexpectedClientError(error, 'shared-account-open');
        setErrorMessage(t('share.unexpected', { reference: incidentId }));
      }
      setWorking(false);
    }
  };

  useEffect(() => {
    if (!hydrated || !username) {
      if (hydrated) {
        setErrorMessage(t('share.invalidLink'));
        setWorking(false);
      }
      return;
    }

    void openAccount();
    return () => {
      attemptRef.current += 1;
    };
  }, [accessToken, currentUser?.username, hydrated, router, t, username]);

  return (
    <View style={{
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      padding: spacing.xl,
      paddingTop: Math.max(insets.top, spacing.xl),
      backgroundColor: colors.background,
    }}>
      <Stack.Screen options={{ headerShown: false }} />
      {working ? (
        <ActivityIndicator accessibilityLabel={t('share.opening')} size="large" color={colors.primary} />
      ) : (
        <View style={{ width: '100%', maxWidth: 420, alignItems: 'center', gap: spacing.lg }}>
          <Text accessibilityRole="alert" style={{
            color: colors.text,
            fontFamily: 'Inter_600SemiBold',
            fontSize: typography.body,
            textAlign: 'center',
          }}>
            {errorMessage}
          </Text>
          <Button label={t('share.retry')} onPress={() => void openAccount()} />
          <Button label={t('share.back')} variant="outline" onPress={() => router.replace('/(app)/(tabs)')} />
        </View>
      )}
    </View>
  );
}
