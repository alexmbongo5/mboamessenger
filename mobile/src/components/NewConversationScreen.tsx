import * as Crypto from 'expo-crypto';
import { useRouter } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  Pressable,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, {
  FadeInDown,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import {
  conversationApi,
  getApiErrorMessage,
  type Conversation,
  type SearchUser,
  usersApi,
} from '../api/client';
import { isGroupCreationDisabled } from '../api/errorClassification';
import { Avatar } from './Avatar';
import { AppIcon } from './AppIcon';
import { Username } from './Username';
import { AppIconButton } from './AppIconButton';
import { useAuthStore } from '../store/auth';
import { useSyncStore } from '../store/sync';
import {
  getLocalConversations,
  removeLocalConversation,
  replaceLocalConversation,
  saveConversation,
} from '../data/localDatabase';
import { useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/tokens';

type RecentContact = Conversation;

function initials(value: string): string {
  return value.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0].toUpperCase()).join('');
}

export function NewConversationScreen() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const accessToken = useAuthStore((state) => state.accessToken);
  const currentUser = useAuthStore((state) => state.user);
  const isOnline = useSyncStore((state) => state.isOnline);
  const groupShortcutDisabled = isGroupCreationDisabled(isOnline, false);
  const groupShortcutOpacity = useSharedValue(groupShortcutDisabled ? 0.4 : 1);
  const groupShortcutStyle = useAnimatedStyle(() => ({
    opacity: groupShortcutOpacity.value,
  }));
  const [query, setQuery] = useState('');
  const [users, setUsers] = useState<SearchUser[]>([]);
  const [recent, setRecent] = useState<RecentContact[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [isLoadingRecent, setIsLoadingRecent] = useState(true);
  const [isOpeningUser, setIsOpeningUser] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const normalizedQuery = query.trim();
  const showSearchResults = normalizedQuery.length >= 2;

  useEffect(() => {
    groupShortcutOpacity.value = withTiming(groupShortcutDisabled ? 0.4 : 1, { duration: 200 });
  }, [groupShortcutDisabled, groupShortcutOpacity]);

  useEffect(() => {
    if (!accessToken) return;
    let active = true;
    getLocalConversations('all')
      .then((items) => {
        if (!active) return;
        const seen = new Set<string>();
        setRecent(items.filter((item) => {
          if (item.type !== 'direct' || !item.peerUserId || seen.has(item.peerUserId)) return false;
          seen.add(item.peerUserId);
          return true;
        }).slice(0, 8));
      })
      .catch((error: unknown) => {
        if (active) setErrorMessage(getApiErrorMessage(error, 'Impossible de charger les contacts récents.'));
      })
      .finally(() => {
        if (active) setIsLoadingRecent(false);
      });
    return () => { active = false; };
  }, [accessToken]);

  useEffect(() => {
    if (!accessToken || !showSearchResults || isOnline !== true) {
      setUsers([]);
      setIsSearching(false);
      return;
    }
    let active = true;
    setUsers([]);
    setIsSearching(true);
    const timeout = setTimeout(() => {
      setErrorMessage('');
      usersApi.search(normalizedQuery, accessToken)
        .then((results) => { if (active) setUsers(results); })
        .catch((error: unknown) => {
          if (active) {
            setUsers([]);
            setErrorMessage(getApiErrorMessage(error, 'Impossible de rechercher les utilisateurs.'));
          }
        })
        .finally(() => { if (active) setIsSearching(false); });
    }, 280);
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [accessToken, isOnline, normalizedQuery, showSearchResults]);

  const searchRows = useMemo(() => users, [users]);
  const openConversation = async (userId: string) => {
    if (!accessToken || isOpeningUser) return;
    Keyboard.dismiss();
    setIsOpeningUser(userId);
    setErrorMessage('');
    let temporaryId: string | null = null;
    let previousConversation: Conversation | null = null;
    try {
      const localConversations = await getLocalConversations('all');
      previousConversation = localConversations.find(
        (item) => item.type === 'direct' && item.peerUserId === userId,
      ) ?? null;
      if (previousConversation?.isDeleted) {
        await saveConversation({
          ...previousConversation,
          isDeleted: false,
          deletedAt: null,
          lastMessage: null,
          lastMessageAt: null,
          lastMessageSenderId: null,
          unreadCount: 0,
          updatedAt: new Date().toISOString(),
        });
      } else if (!previousConversation) {
        const selectedUser = users.find((item) => item.id === userId);
        if (selectedUser && currentUser) {
          temporaryId = `client:${Crypto.randomUUID()}`;
          await saveConversation({
            id: temporaryId,
            type: 'direct',
            title: selectedUser.displayName,
            description: null,
            updatedAt: new Date().toISOString(),
            peerUserId: selectedUser.id,
            peerIsVerified: selectedUser.isVerified,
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
            avatarUrl: selectedUser.avatarUrl,
            avatarVersion: 0,
            groupInfoPermission: 'admins',
          });
        }
      }
      const conversation = await conversationApi.createFromUser({ userId }, accessToken);
      if (temporaryId) {
        await replaceLocalConversation(temporaryId, conversation);
      } else {
        await saveConversation(conversation);
      }
      router.replace({ pathname: '/(app)/conversation/[id]', params: { id: conversation.id } });
    } catch (error) {
      if (temporaryId) {
        await removeLocalConversation(temporaryId, false);
      } else if (previousConversation?.isDeleted) {
        await saveConversation(previousConversation);
      }
      setErrorMessage(getApiErrorMessage(error, 'Impossible d’ouvrir cette discussion.'));
    } finally {
      setIsOpeningUser('');
    }
  };

  const renderUser = (user: SearchUser) => (
    <Pressable
      key={user.id}
      accessibilityRole="button"
      accessibilityLabel={`Écrire à ${user.displayName}, @${user.username}`}
      disabled={Boolean(isOpeningUser)}
      onPress={() => void openConversation(user.id)}
      style={({ pressed }) => ({
        minHeight: 72,
        paddingHorizontal: spacing.lg,
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.md,
        backgroundColor: pressed ? colors.raised : colors.surface,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
      })}
    >
      <Avatar name={user.displayName} initials={initials(user.displayName)} size={48}
        source={user.avatarUrl ? { uri: user.avatarUrl } : undefined} />
      <View style={{ flex: 1, gap: 3 }}>
        <Username
          name={user.displayName}
          isVerified={user.isVerified}
          fontSize={typography.body}
          textStyle={{ color: colors.text, fontFamily: 'Inter_600SemiBold' }}
        />
        <Text numberOfLines={1} style={{ color: colors.mutedText, fontSize: typography.secondary }}>
          @{user.username} · Sur mboa
        </Text>
      </View>
      {isOpeningUser === user.id
        ? <ActivityIndicator color={colors.primary} />
        : <AppIcon name="chevronRight" size={18} color={colors.primary} />}
    </Pressable>
  );

  const renderRecent = (contact: RecentContact) => contact.peerUserId ? (
    <Pressable
      key={contact.peerUserId}
      accessibilityRole="button"
      accessibilityLabel={`Écrire à ${contact.title}`}
      disabled={Boolean(isOpeningUser)}
      onPress={() => void openConversation(contact.peerUserId!)}
      style={({ pressed }) => ({
        minHeight: 72,
        paddingHorizontal: spacing.lg,
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.md,
        backgroundColor: pressed ? colors.raised : colors.surface,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
      })}
    >
      <Avatar name={contact.title} initials={initials(contact.title)} size={48}
        source={contact.avatarUrl ? { uri: contact.avatarUrl } : undefined} />
      <View style={{ flex: 1, gap: 3 }}>
        <Text numberOfLines={1} style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
          {contact.title}
        </Text>
        <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>Contact récent</Text>
      </View>
      <AppIcon name="chevronRight" size={18} color={colors.primary} />
    </Pressable>
  ) : null;

  return (
    <View style={{ flex: 1, backgroundColor: colors.background, paddingTop: insets.top }}>
      <View style={{
        minHeight: 58,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: spacing.lg,
        gap: spacing.md,
        backgroundColor: colors.surface,
      }}>
        <AppIconButton name="back" label="Retour" onPress={() => router.back()} color={colors.text} />
        <Text style={{ flex: 1, color: colors.text, fontFamily: 'Inter_700Bold', fontSize: typography.title }}>
          Nouvelle discussion
        </Text>
      </View>
      <View style={{
        minHeight: 58,
        margin: spacing.md,
        paddingHorizontal: spacing.md,
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.sm,
        borderRadius: radii.lg,
        backgroundColor: colors.surface,
        borderWidth: 1,
        borderColor: colors.border,
      }}>
        <AppIcon name="search" size={18} color={colors.mutedText} />
        <TextInput
          accessibilityLabel="Rechercher par nom ou nom d’utilisateur"
          value={query}
          onChangeText={(value) => { setQuery(value); setErrorMessage(''); }}
          placeholder="Nom ou nom d’utilisateur"
          placeholderTextColor={colors.mutedText}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          style={{ flex: 1, minHeight: 48, color: colors.text, fontFamily: 'Inter_400Regular', fontSize: typography.body }}
        />
        {query ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Effacer la recherche" onPress={() => setQuery('')}
            style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}>
            <AppIcon name="close" size={18} color={colors.mutedText} />
          </Pressable>
        ) : null}
      </View>
      {errorMessage ? (
        <Text accessibilityRole="alert" style={{ marginHorizontal: spacing.lg, marginBottom: spacing.sm, color: colors.danger, fontSize: typography.secondary }}>
          {errorMessage}
        </Text>
      ) : null}
      {showSearchResults ? (
        <View style={{ flex: 1 }}>
          {isSearching ? (
            <View accessibilityRole="progressbar" style={{ padding: spacing.xl, alignItems: 'center', gap: spacing.md }}>
              <ActivityIndicator color={colors.primary} />
              <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>Recherche…</Text>
            </View>
          ) : searchRows.length ? (
            <FlatList
              data={searchRows}
              keyExtractor={(user) => user.id}
              renderItem={({ item }) => renderUser(item)}
              keyboardShouldPersistTaps="handled"
            />
          ) : (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl }}>
              <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
                Aucun utilisateur trouvé
              </Text>
              <Text style={{ marginTop: spacing.xs, color: colors.mutedText, fontSize: typography.secondary }}>
                Vérifie le nom saisi et réessaie.
              </Text>
            </View>
          )}
        </View>
      ) : (
        <FlatList
          data={recent}
          keyExtractor={(item) => item.peerUserId ?? item.title}
          renderItem={({ item }) => renderRecent(item)}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={
            <View>
              <Animated.View entering={FadeInDown.duration(180)}>
                <Animated.View style={groupShortcutStyle}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: groupShortcutDisabled }}
                  disabled={groupShortcutDisabled}
                  onPress={() => router.push('/(app)/new-group')}
                  style={({ pressed }) => ({
                    minHeight: 78,
                    paddingHorizontal: spacing.lg,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: spacing.md,
                    backgroundColor: pressed ? colors.raised : colors.surface,
                    borderBottomWidth: 1,
                    borderBottomColor: colors.border,
                  })}
                >
                  <View style={{
                    width: 48, height: 48, borderRadius: radii.pill, backgroundColor: colors.primary,
                    alignItems: 'center', justifyContent: 'center',
                  }}>
                    <Text accessibilityElementsHidden style={{ color: colors.onPrimary, fontSize: 21 }}>+</Text>
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>Nouveau groupe</Text>
                    <Text style={{ marginTop: 3, color: colors.mutedText, fontSize: typography.secondary }}>Créer une discussion de groupe</Text>
                  </View>
                  <AppIcon name="chevronRight" size={18} color={groupShortcutDisabled ? colors.mutedText : colors.primary} />
                </Pressable>
                </Animated.View>
              </Animated.View>
              <Text style={{
                paddingHorizontal: spacing.lg, paddingTop: spacing.xl, paddingBottom: spacing.sm,
                color: colors.mutedText, fontFamily: 'Inter_600SemiBold', fontSize: typography.caption,
                textTransform: 'uppercase', letterSpacing: 0.7,
              }}>
                Contacts récents
              </Text>
              {isLoadingRecent ? (
                <View style={{ padding: spacing.xl, alignItems: 'center' }}>
                  <ActivityIndicator color={colors.primary} />
                </View>
              ) : null}
            </View>
          }
          ListEmptyComponent={!isLoadingRecent ? (
            <Text style={{ padding: spacing.lg, color: colors.mutedText, fontSize: typography.secondary }}>
              Tes discussions récentes apparaîtront ici.
            </Text>
          ) : null}
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, spacing.lg) }}
        />
      )}
    </View>
  );
}
