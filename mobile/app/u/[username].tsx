import * as Crypto from 'expo-crypto';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ApiClientError, conversationApi, getApiErrorMessage, usersApi, type Conversation } from '../../src/api/client';
import { Button } from '../../src/components/Button';
import { clearPendingAccountLink, savePendingAccountLink } from '../../src/share/pendingAccountLink';
import { normalizeSharedUsername } from '../../src/share/accountLinks';
import { saveConversation } from '../../src/data/localDatabase';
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

  useEffect(() => {
    if (!hydrated || !username) {
      if (hydrated) {
        setErrorMessage(t('share.invalidLink'));
        setWorking(false);
      }
      return;
    }

    let active = true;
    const openAccount = async () => {
      if (!accessToken) {
        await savePendingAccountLink(username);
        if (active) router.replace('/(auth)/login');
        return;
      }
      if (currentUser?.username.toLowerCase() === username) {
        await clearPendingAccountLink();
        if (active) router.replace('/(app)/(tabs)/profile');
        return;
      }

      try {
        const target = await usersApi.getByUsername(username, accessToken);
        const existing = await conversationApi.getDirectByUser(target.id, accessToken);
        let conversation: Conversation;
        if (existing) {
          conversation = existing.isDeleted || existing.isArchived
            ? await conversationApi.createFromUser({ userId: target.id, reopen: true }, accessToken)
            : existing;
        } else {
          conversation = {
            id: `client:${Crypto.randomUUID()}`,
            type: 'direct',
            title: target.displayName,
            description: null,
            updatedAt: new Date().toISOString(),
            peerUserId: target.id,
            peerIsVerified: target.isVerified,
            lastMessage: null,
            lastMessageAt: null,
            lastMessageSenderId: null,
            myRole: 'member',
            memberCount: 2,
            unreadCount: 0,
            isPinned: false,
            isMuted: false,
            isArchived: false,
            isDeleted: false,
            archivedAt: null,
            deletedAt: null,
            clearedBeforeAt: null,
            clearedBeforeSeq: 0,
            lastMessageSeq: 0,
            mutedUntil: null,
            avatarUrl: target.avatarUrl,
            avatarVersion: 0,
            groupInfoPermission: 'admins',
          };
        }
        await saveConversation(conversation);
        await clearPendingAccountLink();
        if (active) {
          router.replace({
            pathname: '/(app)/conversation/[id]',
            params: { id: conversation.id, focus: '1' },
          });
        }
      } catch (error) {
        await clearPendingAccountLink();
        if (active) {
          setErrorMessage(error instanceof ApiClientError && error.code === 'USER_NOT_FOUND'
            ? t('share.unavailable')
            : getApiErrorMessage(error, t('share.unavailable')));
          setWorking(false);
        }
      }
    };

    void openAccount().catch((error: unknown) => {
      console.error('Impossible d’ouvrir le compte partagé.', error);
      if (active) {
        setErrorMessage(t('share.unavailable'));
        setWorking(false);
      }
    });
    return () => { active = false; };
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
          <Button label={t('share.backToProfile')} onPress={() => router.replace('/(app)/(tabs)/profile')} />
        </View>
      )}
    </View>
  );
}
