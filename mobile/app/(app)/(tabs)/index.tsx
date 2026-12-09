import { useNavigation, useRouter } from 'expo-router';
import * as Network from 'expo-network';
import * as Haptics from 'expo-haptics';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlashList } from '@shopify/flash-list';
import {
  Alert,
  Keyboard,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import ReanimatedSwipeable from 'react-native-gesture-handler/ReanimatedSwipeable';
import Animated, {
  FadeInDown,
  FadeInUp,
  FadeOutUp,
  LinearTransition,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import {
  blocksApi,
  conversationApi,
  getApiErrorMessage,
  type Conversation,
  type ConversationStatePatch,
} from '../../../src/api/client';
import { AdinkraPattern } from '../../../src/components/AdinkraPattern';
import { Avatar } from '../../../src/components/Avatar';
import { Button } from '../../../src/components/Button';
import { ConversationPanel } from '../../../src/components/ConversationPanel';
import { AppIcon } from '../../../src/components/AppIcon';
import { Username } from '../../../src/components/Username';
import { AppIconButton } from '../../../src/components/AppIconButton';
import { BottomSheet } from '../../../src/components/BottomSheet';
import { EmptyState } from '../../../src/components/EmptyState';
import { Skeleton } from '../../../src/components/Skeleton';
import { SyncBanner } from '../../../src/components/SyncBanner';
import {
  clearLocalConversationMessages,
  getLocalConversation,
  getLocalConversations,
  getLocalMessages,
  getLocalPreference,
  getOutbox,
  notifyLocalChanges,
  queueBulkConversationMutation,
  queueConversationMutation,
  saveConversation,
  searchLocalConversations,
  subscribeConversationMutationFailures,
  subscribeLocalChanges,
  undoConversationMutation,
} from '../../../src/data/localDatabase';
import { replaceBlockedContactsCache, updateBlockedContactCache } from '../../../src/data/blockedContacts';
import { cancelQueuedUpload, wakeSync } from '../../../src/data/syncService';
import { realtimeSocketManager } from '../../../src/realtime/socketManager';
import { useAuthStore } from '../../../src/store/auth';
import i18n from '../../../src/i18n';
import { formatConversationActivity } from '../../../src/lib/dateTime';
import { useDateTimeRefresh } from '../../../src/lib/useDateTimeRefresh';
import { useTheme } from '../../../src/theme/ThemeProvider';
import { radii, spacing, typography } from '../../../src/theme/tokens';
import type { AppIconName } from '../../../src/components/AppIcon';

type QuickFilter = 'Toutes' | 'Non lues' | 'Groupes';
type RowAction = 'pin' | 'unpin' | 'unarchive' | 'unmute' | 'unread' | 'read' | 'archive' | 'delete' | 'clear' | 'mute' | 'menu';

const filters: QuickFilter[] = ['Toutes', 'Non lues', 'Groupes'];
const MAX_PINNED_CONVERSATIONS = 3;

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join('');
}

function displayTime(value: string): string {
  return formatConversationActivity(value, i18n.resolvedLanguage ?? i18n.language, {
    yesterday: i18n.t('common:time.yesterday'),
  });
}

function preview(message: string | null, conversation: Conversation): { text: string; icon?: AppIconName } {
  if (!message) {
    return {
      text: conversation.type === 'group'
        ? conversation.isDeleted && conversation.lastMessageSeq <= conversation.clearedBeforeSeq
          ? 'Aucun message'
          : `${conversation.memberCount} membres`
        : 'Commencez la conversation',
    };
  }
  if (/^\[?(photo|image)\]?/i.test(message)) return { icon: 'photo', text: message.replace(/^\[?(photo|image)\]?:?\s*/i, '') || 'Photo' };
  if (/^\[?(vocal|audio|voice)\]?/i.test(message)) return { icon: 'audio', text: message.replace(/^\[?(vocal|audio|voice)\]?:?\s*/i, '') || 'Message vocal' };
  return { text: message };
}

function RowActionButton({
  label,
  icon,
  color,
  onPress,
}: {
  label: string;
  icon: AppIconName;
  color: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        minWidth: 76,
        justifyContent: 'center',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 10,
        backgroundColor: color,
      }}
    >
      <AppIcon name={icon} size={20} color="#FFFFFF" />
      <Text style={{ color: '#FFFFFF', fontSize: 11, fontFamily: 'Inter_500Medium' }}>{label}</Text>
    </Pressable>
  );
}

function ConversationRow({
  conversation,
  viewerId,
  online,
  selected,
  selectionMode,
  onPress,
  onLongPress,
  onAction,
}: {
  conversation: Conversation;
  viewerId?: string;
  online: boolean;
  selected: boolean;
  selectionMode: boolean;
  onPress: () => void;
  onLongPress: () => void;
  onAction: (action: RowAction) => void;
}) {
  const { colors } = useTheme();
  const lastMessage = preview(conversation.lastMessage, conversation);
  const clearedGroup = conversation.type === 'group'
    && conversation.isDeleted
    && conversation.lastMessageSeq <= conversation.clearedBeforeSeq;
  const lastActivity = clearedGroup ? null : conversation.lastMessageAt ?? conversation.updatedAt;
  return (
    <Animated.View entering={FadeInDown.duration(180)} layout={LinearTransition.springify().damping(20)}>
      <ReanimatedSwipeable
        friction={2}
        leftThreshold={52}
        rightThreshold={52}
        overshootLeft={false}
        overshootRight={false}
        renderLeftActions={() => (
          <View style={{ flexDirection: 'row' }}>
            <RowActionButton
              label={conversation.isPinned ? 'Désépingler' : 'Épingler'}
              icon="pin"
              color={colors.primary}
              onPress={() => onAction('pin')}
            />
            <RowActionButton
              label={conversation.unreadCount ? 'Lu' : 'Non lu'}
              icon={conversation.unreadCount ? 'checks' : 'check'}
              color="#54765F"
              onPress={() => onAction(conversation.unreadCount ? 'read' : 'unread')}
            />
          </View>
        )}
        renderRightActions={() => (
          <View style={{ flexDirection: 'row' }}>
            <RowActionButton
              label={conversation.isArchived ? 'Désarchiver' : 'Archiver'}
              icon="archive"
              color="#8A6B36"
              onPress={() => onAction(conversation.isArchived ? 'unarchive' : 'archive')}
            />
            <RowActionButton
              label={conversation.isMuted ? 'Réactiver le son' : 'Sourdine'}
              icon="mute"
              color={colors.mutedText}
              onPress={() => onAction(conversation.isMuted ? 'unmute' : 'mute')}
            />
            <RowActionButton
              label="Supprimer"
              icon="delete"
              color={colors.danger}
              onPress={() => onAction('delete')}
            />
          </View>
        )}
      >
        <View style={{
          height: 72,
          flexDirection: 'row',
          alignItems: 'center',
          backgroundColor: selected ? colors.primarySoft : colors.surface,
          borderBottomWidth: StyleSheetHairline,
          borderBottomColor: colors.border,
        }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${conversation.title}, ${lastMessage.text}${conversation.unreadCount ? `, ${conversation.unreadCount} messages non lus` : ''}`}
            accessibilityHint="Balaye vers la droite pour épingler ou gérer le statut lu. Le menu d’actions est aussi accessible."
            accessibilityState={{ selected }}
            onPress={onPress}
            onLongPress={onLongPress}
            delayLongPress={350}
            style={({ pressed }) => ({
              flex: 1,
              height: '100%',
              flexDirection: 'row',
              alignItems: 'center',
              gap: spacing.md,
              paddingLeft: spacing.lg,
              paddingRight: spacing.sm,
              backgroundColor: selected ? colors.primarySoft : pressed ? colors.raised : colors.surface,
            })}
          >
            {selectionMode ? (
              <View
                accessibilityElementsHidden
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: radii.pill,
                  borderWidth: 1.5,
                  borderColor: selected ? colors.primary : colors.border,
                  backgroundColor: selected ? colors.primary : 'transparent',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                {selected ? <AppIcon name="check" size={14} color={colors.onPrimary} /> : null}
              </View>
            ) : null}
            <Avatar
              name={conversation.title}
              initials={initials(conversation.title)}
              size={52}
              online={online}
              source={conversation.avatarUrl ? { uri: conversation.avatarUrl } : undefined}
            />
            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
              <Username
                name={conversation.title}
                isVerified={conversation.type === 'direct' && conversation.peerIsVerified}
                fontSize={typography.body}
                textStyle={{ color: colors.text, fontFamily: 'Inter_700Bold' }}
              />
              {conversation.isArchived ? (
                <Text style={{ color: colors.primary, fontSize: typography.caption }}>Archivée</Text>
              ) : null}
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                {lastMessage.icon ? <AppIcon name={lastMessage.icon} size={14} color={colors.mutedText} /> : null}
                {conversation.lastMessageSenderId === viewerId ? (
                  <AppIcon
                    name={conversation.lastMessageStatus === 'sending'
                      ? 'clock'
                      : conversation.lastMessageStatus === 'failed'
                        ? 'close'
                        : conversation.lastMessageStatus === 'sent'
                          ? 'check'
                          : 'checks'}
                    size={14}
                    color={conversation.lastMessageStatus === 'read'
                      ? '#2587D8'
                      : conversation.lastMessageStatus === 'failed'
                        ? colors.danger
                        : colors.mutedText}
                    accessibilityLabel={i18n.t(
                      `common:messageStatus.${conversation.lastMessageStatus ?? 'sent'}`,
                    )}
                  />
                ) : null}
                <Text
                  numberOfLines={1}
                  style={{
                    flex: 1,
                    color: conversation.unreadCount ? colors.text : colors.mutedText,
                    fontFamily: conversation.unreadCount ? 'Inter_500Medium' : 'Inter_400Regular',
                    fontSize: typography.secondary,
                  }}
                >
                  {lastMessage.text}
                </Text>
              </View>
            </View>
            <View style={{ alignItems: 'flex-end', justifyContent: 'center', gap: 5 }}>
              {lastActivity ? (
                <Text
                  style={{
                    color: conversation.unreadCount ? colors.primary : colors.mutedText,
                    fontFamily: conversation.unreadCount ? 'Inter_600SemiBold' : 'Inter_400Regular',
                    fontSize: typography.caption,
                  }}
                >
                  {displayTime(lastActivity)}
                </Text>
              ) : null}
              <View style={{ minHeight: 18, flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                {conversation.isMuted ? (
                  <AppIcon name="mute" size={14} color={colors.mutedText} accessibilityLabel="Discussion en sourdine" />
                ) : null}
                {conversation.isPinned ? (
                  <AppIcon name="pin" size={14} color={colors.primary} accessibilityLabel="Discussion épinglée" />
                ) : null}
                {conversation.unreadCount > 0 ? (
                  <View
                    accessibilityLabel={`${conversation.unreadCount} messages non lus`}
                    style={{
                      minWidth: 19,
                      height: 19,
                      paddingHorizontal: 5,
                      borderRadius: radii.pill,
                      backgroundColor: conversation.isMuted ? colors.mutedText : '#1B5E3B',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Text style={{ color: '#FFFFFF', fontFamily: 'Inter_700Bold', fontSize: 10 }}>
                      {conversation.unreadCount > 99 ? '99+' : conversation.unreadCount}
                    </Text>
                  </View>
                ) : null}
              </View>
            </View>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Actions pour ${conversation.title}`}
            hitSlop={8}
            onPress={() => onAction('menu')}
            style={{ width: 44, height: 44, justifyContent: 'center', alignItems: 'center' }}
          >
            <AppIcon name="more" size={20} color={colors.mutedText} />
          </Pressable>
        </View>
      </ReanimatedSwipeable>
    </Animated.View>
  );
}

const StyleSheetHairline = Platform.OS === 'web' ? 1 : 0.5;

export default function DiscussionsScreen() {
  useDateTimeRefresh();
  const { colors } = useTheme();
  const router = useRouter();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const isWide = width >= 768;
  const accessToken = useAuthStore((state) => state.accessToken);
  const currentUserId = useAuthStore((state) => state.user?.id);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [groupConversations, setGroupConversations] = useState<Conversation[]>([]);
  const [archivedConversations, setArchivedConversations] = useState<Conversation[]>([]);
  const [archiveLoadError, setArchiveLoadError] = useState('');
  const [groupLoadError, setGroupLoadError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [filter, setFilter] = useState<QuickFilter>('Toutes');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [localSearchIds, setLocalSearchIds] = useState<Set<string>>(new Set());
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string>();
  const [onlineUserIds, setOnlineUserIds] = useState<Set<string>>(new Set());
  const [blockedUserIds, setBlockedUserIds] = useState<Set<string>>(new Set());
  const [isOnline, setIsOnline] = useState<boolean | null>(null);
  const [toast, setToast] = useState<{ message: string; undo?: () => void }>();
  const [deleteConfirmation, setDeleteConfirmation] = useState<{
    title: string;
    description: string;
    confirmLabel: string;
    onConfirm: () => void;
  }>();
  const [muteOptions, setMuteOptions] = useState<{
    title: string;
    onChoose: (duration: '8h' | '1w' | 'always') => void;
  }>();
  const [quickActionsVisible, setQuickActionsVisible] = useState(false);
  const fabProgress = useSharedValue(0);
  const groupActionOpacity = useSharedValue(isOnline === true ? 1 : 0.4);
  const groupActionStyle = useAnimatedStyle(() => ({ opacity: groupActionOpacity.value }));
  const toastTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const muteExpiryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRequestId = useRef(0);
  const archivedRequestId = useRef(0);
  const groupRequestId = useRef(0);
  const hasLoadedLocal = useRef(false);
  const activeConversationIdRef = useRef(activeConversationId);
  const conversationsRef = useRef(conversations);
  const groupConversationsRef = useRef(groupConversations);
  const longPressedConversationId = useRef<string | undefined>(undefined);

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);
  useEffect(() => {
    groupActionOpacity.value = withTiming(isOnline === true ? 1 : 0.4, { duration: 200 });
  }, [groupActionOpacity, isOnline]);
  useEffect(() => {
    groupConversationsRef.current = groupConversations;
  }, [groupConversations]);

  const updateBlockedUser = useCallback((
    targetUserId: string,
    blocked: boolean,
    contact?: { userId: string; displayName: string; avatarUrl: string | null },
  ) => {
    setBlockedUserIds((current) => {
      const next = new Set(current);
      if (blocked) next.add(targetUserId);
      else next.delete(targetUserId);
      return next;
    });
    if (currentUserId) {
      void updateBlockedContactCache(currentUserId, targetUserId, blocked, contact).catch((error: unknown) => {
        console.error('Impossible d’enregistrer localement la liste des blocages.', error);
        setToast({ message: 'Blocage modifié sur le serveur, mais le cache local n’a pas pu être actualisé.' });
      });
    }
  }, [currentUserId]);

  useEffect(() => {
    let active = true;
    if (!accessToken || !currentUserId) return;
    void (async () => {
      const cached = await getLocalPreference(`blocked-user-ids:${currentUserId}`);
      if (active && Array.isArray(cached)) {
        setBlockedUserIds(new Set(cached.filter((id): id is string => typeof id === 'string')));
      }
      if (isOnline !== true) return;
      const blocks = await blocksApi.listAll(accessToken);
      if (!active) return;
      const ids = blocks.map((item) => item.userId);
      setBlockedUserIds(new Set(ids));
      await replaceBlockedContactsCache(currentUserId, blocks);
    })().catch((error: unknown) => {
      if (active) {
        console.warn('Impossible de synchroniser les contacts bloqués en arrière-plan.', error);
      }
    });
    return () => { active = false; };
  }, [accessToken, currentUserId, isOnline]);

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
  }, [activeConversationId]);

  const refreshConversations = useCallback(async (refresh = false) => {
    if (!accessToken || isOnline !== true) return;
    const requestId = ++listRequestId.current;
    if (refresh) setIsRefreshing(true);
    setLoadError('');
    try {
      const page = await conversationApi.listPage(accessToken, undefined, 30);
      if (requestId !== listRequestId.current) return;
      await Promise.all(page.conversations.map((conversation) => saveConversation(conversation, false)));
      setConversations(await getLocalConversations());
      setArchivedConversations(await getLocalConversations('archived'));
      setNextCursor(page.nextCursor);
      hasLoadedLocal.current = true;
    } catch (error) {
      if (requestId === listRequestId.current) {
        setLoadError(getApiErrorMessage(error, 'Impossible de charger les discussions.'));
      }
    } finally {
      if (requestId === listRequestId.current) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  }, [accessToken, isOnline]);

  const refreshGroups = useCallback(async () => {
    if (!accessToken) return;
    const requestId = ++groupRequestId.current;
    setGroupLoadError('');
    try {
      let cursor: string | undefined;
      do {
        const page = await conversationApi.listPage(accessToken, cursor, 100, '', 'groups');
        if (requestId !== groupRequestId.current) return;
        await Promise.all(page.conversations.map((conversation) => saveConversation(conversation, false)));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      if (requestId !== groupRequestId.current) return;
      setGroupConversations(await getLocalConversations('groups'));
      notifyLocalChanges();
    } catch (error) {
      if (requestId === groupRequestId.current) {
        setGroupLoadError(getApiErrorMessage(error, 'Impossible de synchroniser les groupes.'));
      }
    }
  }, [accessToken]);

  useEffect(() => {
    if (!accessToken || isOnline === false) return;
    void refreshGroups();
    return () => {
      groupRequestId.current += 1;
    };
  }, [accessToken, isOnline, refreshGroups]);

  useEffect(() => {
    if (!accessToken || isOnline === false) return;
    const requestId = ++archivedRequestId.current;
    let active = true;
    void (async () => {
      let cursor: string | undefined;
      do {
        const page = await conversationApi.listPage(accessToken, cursor, 100, '', 'archived');
        if (!active || requestId !== archivedRequestId.current) return;
        await Promise.all(page.conversations.map((conversation) => saveConversation(conversation, false)));
        setArchivedConversations(await getLocalConversations('archived'));
        cursor = page.nextCursor ?? undefined;
        notifyLocalChanges();
      } while (cursor);
      if (active) setArchiveLoadError('');
    })().catch((error: unknown) => {
      if (active) {
        setArchiveLoadError(getApiErrorMessage(error, 'Impossible de synchroniser les discussions archivées.'));
      }
    });
    return () => {
      active = false;
      if (archivedRequestId.current === requestId) archivedRequestId.current += 1;
    };
  }, [accessToken, isOnline]);

  useEffect(() => {
    let mounted = true;
    let revision = 0;
    const updateFromLocal = () => {
      const currentRevision = ++revision;
      void Promise.all([
        getLocalConversations(),
        getLocalConversations('archived'),
        getLocalConversations('groups'),
      ]).then(([items, archived, groups]) => {
        if (!mounted || currentRevision !== revision) return;
        setConversations(items);
        setArchivedConversations(archived);
        setGroupConversations(groups);
        hasLoadedLocal.current = true;
        setIsLoading(false);
      }).catch((error: unknown) => {
        console.error('Impossible de lire les discussions enregistrées sur cet appareil.', error);
        if (mounted) setLoadError('Impossible de lire les discussions enregistrées sur cet appareil.');
      });
    };
    updateFromLocal();
    const unsubscribe = subscribeLocalChanges(updateFromLocal);
    return () => {
      mounted = false;
      revision += 1;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (muteExpiryTimer.current) clearTimeout(muteExpiryTimer.current);
    muteExpiryTimer.current = null;
    const now = Math.floor(Date.now() / 1000);
    const allConversations = [...conversations, ...archivedConversations, ...groupConversations];
    const expired = allConversations.filter((conversation) =>
      conversation.isMuted
      && conversation.mutedUntil !== null
      && conversation.mutedUntil !== 0
      && conversation.mutedUntil <= now,
    );
    if (expired.length) {
      void Promise.all(expired.map((conversation) =>
        saveConversation({ ...conversation, isMuted: false }, false),
      )).then(() => notifyLocalChanges()).catch((error: unknown) => {
        console.error('Impossible de réactiver localement les discussions dont la sourdine a expiré.', error);
      });
      return;
    }
    const nextExpiry = allConversations
      .filter((conversation) =>
        conversation.isMuted
        && conversation.mutedUntil !== null
        && conversation.mutedUntil !== 0
        && conversation.mutedUntil > now,
      )
      .reduce<number | null>(
        (earliest, conversation) => earliest === null
          ? conversation.mutedUntil!
          : Math.min(earliest, conversation.mutedUntil!),
        null,
      );
    if (nextExpiry !== null) {
      muteExpiryTimer.current = setTimeout(() => {
        muteExpiryTimer.current = null;
        const currentNow = Math.floor(Date.now() / 1000);
        void Promise.all(allConversations
          .filter((conversation) =>
            conversation.isMuted
            && conversation.mutedUntil !== null
            && conversation.mutedUntil !== 0
            && conversation.mutedUntil <= currentNow,
          )
          .map((conversation) => saveConversation({ ...conversation, isMuted: false }, false)))
          .then(() => notifyLocalChanges())
          .catch((error: unknown) => {
            console.error('Impossible de réactiver localement les discussions dont la sourdine a expiré.', error);
          });
      }, Math.max(0, nextExpiry * 1000 - Date.now()) + 20);
    }
    return () => {
      if (muteExpiryTimer.current) clearTimeout(muteExpiryTimer.current);
      muteExpiryTimer.current = null;
    };
  }, [archivedConversations, conversations, groupConversations]);

  useEffect(() => {
    void refreshConversations();
  }, [refreshConversations]);

  useEffect(() => {
    let active = true;
    if (!searchText.trim()) {
      setLocalSearchIds(new Set());
      return () => { active = false; };
    }
    void searchLocalConversations(searchText).then((ids) => {
      if (active) setLocalSearchIds(ids);
    }).catch((error: unknown) => {
      console.error('Impossible de rechercher dans les discussions locales.', error);
    });
    return () => { active = false; };
  }, [searchText]);

  const loadMore = useCallback(async () => {
    if (filter === 'Groupes' || !accessToken || !nextCursor || isLoadingMore || isLoading) return;
    const requestId = listRequestId.current;
    setIsLoadingMore(true);
    try {
      const page = await conversationApi.listPage(accessToken, nextCursor, 30);
      if (requestId !== listRequestId.current) return;
      await Promise.all(page.conversations.map((conversation) => saveConversation(conversation, false)));
      setConversations(await getLocalConversations());
      setNextCursor(page.nextCursor);
    } catch (error) {
      setToast({ message: getApiErrorMessage(error, 'Impossible de charger la suite des discussions.') });
    } finally {
      setIsLoadingMore(false);
    }
  }, [accessToken, filter, isLoading, isLoadingMore, nextCursor, searchText]);

  useEffect(() => {
    let mounted = true;
    const updateNetwork = (state: Network.NetworkState) => {
      if (mounted) setIsOnline(state.isConnected === true && state.isInternetReachable !== false);
    };
    void Network.getNetworkStateAsync().then(updateNetwork).catch((error: unknown) => {
      console.warn('Impossible de vérifier l’état du réseau.', error);
    });
    const subscription = Network.addNetworkStateListener(updateNetwork);
    return () => {
      mounted = false;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (!accessToken || !currentUserId) return;
    return realtimeSocketManager.subscribeInbox(
      currentUserId,
      accessToken,
      (parsed) => {
        if (parsed.type === 'blocks_updated') {
          if (parsed.data.userId === currentUserId) {
            if (parsed.data.action === 'blocked') {
              setOnlineUserIds((ids) => {
                const updated = new Set(ids);
                updated.delete(parsed.data.blockedUserId);
                return updated;
              });
            }
            const current = conversationsRef.current.find((item) =>
              item.type === 'direct' && item.peerUserId === parsed.data.blockedUserId,
            );
            updateBlockedUser(
              parsed.data.blockedUserId,
              parsed.data.action === 'blocked',
              current
                ? { userId: parsed.data.blockedUserId, displayName: current.title, avatarUrl: current.avatarUrl }
                : undefined,
            );
          }
          return;
        }
        if (parsed.type === 'presence') {
          setOnlineUserIds((ids) => {
            const updated = new Set(ids);
            if (parsed.data.online) updated.add(parsed.data.userId);
            else updated.delete(parsed.data.userId);
            return updated;
          });
          return;
        }
        if (parsed.type === 'group_updated') {
          return;
        }
        if (parsed.type === 'receipt') {
          const throughSeq = parsed.data.status === 'read'
            ? parsed.data.readSeq ?? parsed.data.deliveredSeq
            : parsed.data.deliveredSeq;
          if (typeof throughSeq !== 'number') return;
          const status = parsed.data.status;
          const update = (conversation: Conversation): Conversation => {
            if (
              conversation.id !== parsed.data.conversationId ||
              conversation.lastMessageSenderId !== currentUserId ||
              conversation.lastMessageSeq > throughSeq
            ) return conversation;
            const rank = { sending: 0, failed: 0, sent: 1, delivered: 2, read: 3 };
            const currentStatus = conversation.lastMessageStatus ?? 'sent';
            return rank[currentStatus] >= rank[status]
              ? conversation
              : { ...conversation, lastMessageStatus: status };
          };
          setConversations((current) => current.map(update));
          setGroupConversations((current) => current.map(update));
          setArchivedConversations((current) => current.map(update));
          void getLocalConversation(parsed.data.conversationId).then((conversation) => {
            if (conversation) {
              const updated = update(conversation);
              if (updated !== conversation) return saveConversation(updated, false);
            }
          }).catch((error: unknown) => {
            console.error('Impossible d’enregistrer le statut du reçu dans la discussion.', error);
          });
          return;
        }
        if (parsed.type === 'message_ack') {
          const message = parsed.data.message;
          const messageSeq = message.seq;
          if (message.senderId !== currentUserId || typeof messageSeq !== 'number') return;
          const update = (conversation: Conversation): Conversation =>
            conversation.id === message.conversationId &&
            conversation.lastMessageSeq <= messageSeq
              ? {
                  ...conversation,
                  lastMessage: message.text,
                  lastMessageAt: message.createdAt,
                  lastMessageSenderId: currentUserId,
                  lastMessageStatus: 'sent',
                  lastMessageSeq: messageSeq,
                }
              : conversation;
          setConversations((current) => current.map(update));
          setGroupConversations((current) => current.map(update));
          setArchivedConversations((current) => current.map(update));
          void getLocalConversation(message.conversationId).then((conversation) => {
            if (conversation) {
              const updated = update(conversation);
              if (updated !== conversation) return saveConversation(updated, false);
            }
          }).catch((error: unknown) => {
            console.error('Impossible d’enregistrer le message confirmé dans la liste des discussions.', error);
          });
          return;
        }
        if (parsed.type === 'message') {
          if (
            parsed.data.senderId !== currentUserId
            && activeConversationIdRef.current === parsed.data.conversationId
            && accessToken
          ) {
            void getLocalConversations('all').then((items) => {
              const current = items.find((item) => item.id === parsed.data.conversationId);
              if (current) return saveConversation({ ...current, unreadCount: 0 });
            }).then(() => conversationApi
              .updateSettings(parsed.data.conversationId, 'read', accessToken))
              .catch((error: unknown) => console.warn('Impossible de marquer le message comme lu.', error));
          }
        }
      },
      (status) => setIsOnline(status === 'connected' ? true : status === 'offline' ? false : null),
    );
  }, [accessToken, currentUserId, refreshConversations, updateBlockedUser]);

  const unreadTotal = conversations.reduce((total, conversation) => total + conversation.unreadCount, 0);
  useEffect(() => {
    navigation.setOptions({
      tabBarBadge: unreadTotal > 0 ? (unreadTotal > 99 ? '99+' : unreadTotal) : undefined,
      tabBarBadgeStyle: {
        backgroundColor: colors.primary,
        color: colors.onPrimary,
        fontFamily: 'Inter_600SemiBold',
      },
    });
  }, [colors.onPrimary, colors.primary, navigation, unreadTotal]);

  const visibleConversations = useMemo(() => {
    const query = searchText.trim().toLocaleLowerCase('fr');
    const source = filter === 'Groupes' ? groupConversations : conversations;
    const mainIds = new Set(source.map((item) => item.id));
    const candidates = query && filter !== 'Groupes'
      ? [...source, ...archivedConversations.filter((item) => !mainIds.has(item.id))]
      : source;
    return candidates.filter((conversation) => {
      if (filter === 'Non lues' && conversation.unreadCount === 0) return false;
      return !query || localSearchIds.has(conversation.id)
        || conversation.title.toLocaleLowerCase('fr').includes(query)
        || (conversation.lastMessage ?? '').toLocaleLowerCase('fr').includes(query);
    });
  }, [archivedConversations, conversations, filter, groupConversations, localSearchIds, searchText]);
  const activeConversationList = filter === 'Groupes' ? groupConversations : conversations;
  const selectedConversations = useMemo(
    () => selectedIds.map((id) =>
      conversations.find((item) => item.id === id)
      ?? groupConversations.find((item) => item.id === id)
      ?? archivedConversations.find((item) => item.id === id),
    ).filter((item): item is Conversation => Boolean(item)),
    [archivedConversations, conversations, groupConversations, selectedIds],
  );
  const selectedAllPinned = selectedConversations.length > 0
    && selectedConversations.every((item) => item.isPinned);
  const selectedAllMuted = selectedConversations.length > 0
    && selectedConversations.every((item) => item.isMuted);
  const selectedAllArchived = selectedConversations.length > 0
    && selectedConversations.every((item) => item.isArchived);
  const selectedPinnedCount = conversations.filter((item) =>
    item.isPinned && !item.isArchived && !item.isDeleted,
  ).length;
  const selectedAlreadyPinnedCount = selectedConversations.filter((item) =>
    item.isPinned && !item.isArchived && !item.isDeleted,
  ).length;
  const canPinSelection = selectedConversations.length === selectedIds.length
    && selectedConversations.every((item) => !item.isArchived && !item.isDeleted)
    && selectedPinnedCount - selectedAlreadyPinnedCount + selectedConversations.length
      <= MAX_PINNED_CONVERSATIONS;
  const conversationStateData = useMemo(() => [...conversations, ...groupConversations].map((conversation) => ({
    id: conversation.id,
    isArchived: conversation.isArchived,
    isPinned: conversation.isPinned,
    isMuted: conversation.isMuted,
    mutedUntil: conversation.mutedUntil,
  })), [conversations, groupConversations]);
  const listExtraData = useMemo(
    () => ({ onlineUserIds, selectedIds, activeConversationId, conversationStateData }),
    [activeConversationId, conversationStateData, onlineUserIds, selectedIds],
  );
  const keyExtractor = useCallback((item: Conversation) => item.id, []);

  const archivedCount = archivedConversations.length;
  const archivedUnreadCount = archivedConversations.reduce((total, item) => total + item.unreadCount, 0);

  const showToast = useCallback((message: string, undo?: () => void) => {
    if (toastTimeout.current) clearTimeout(toastTimeout.current);
    setToast({ message, undo });
    toastTimeout.current = setTimeout(() => setToast(undefined), 5000);
  }, []);

  useEffect(() => subscribeConversationMutationFailures((_conversationId, message) => {
    showToast(message);
  }), [showToast]);

  const requestBlockChange = (current: Conversation, blocked: boolean) => {
    if (!accessToken || !current.peerUserId || current.type !== 'direct' || isOnline === false) {
      if (isOnline === false) showToast('Connecte-toi à Internet pour modifier un blocage.');
      return;
    }
    const peerUserId = current.peerUserId;
    const action = async () => {
      try {
        if (blocked) await blocksApi.block(peerUserId, accessToken);
        else await blocksApi.unblock(peerUserId, accessToken);
        updateBlockedUser(peerUserId, blocked, {
          userId: peerUserId,
          displayName: current.title,
          avatarUrl: current.avatarUrl,
        });
        showToast(blocked ? `${current.title} bloqué` : `${current.title} débloqué`);
      } catch (error) {
        showToast(getApiErrorMessage(error, blocked ? 'Impossible de bloquer ce contact.' : 'Impossible de débloquer ce contact.'));
      }
    };
    Alert.alert(
      blocked ? `Bloquer ${current.title} ?` : `Débloquer ${current.title} ?`,
      blocked
        ? 'Tu ne recevras plus ses messages. Les appels ne sont pas disponibles dans cette version.'
        : 'Cette personne pourra de nouveau t’envoyer des messages.',
      [
        { text: 'Annuler', style: 'cancel' },
        {
          text: blocked ? 'Bloquer' : 'Débloquer',
          ...(blocked ? { style: 'destructive' as const } : {}),
          onPress: () => { void action(); },
        },
      ],
    );
  };

  const clearConversation = async (id: string) => {
    if (!accessToken) return;
    const previous = conversationsRef.current.find((item) => item.id === id);
    if (previous) {
      await saveConversation({
        ...previous,
        lastMessage: null,
        lastMessageAt: null,
        lastMessageSenderId: null,
        unreadCount: 0,
      });
    }
    let serverCleared = false;
    try {
      const messages = await getLocalMessages(id);
      const queued = (await getOutbox()).filter((item) => item.conversationId === id);
      await conversationApi.clearConversation(id, accessToken);
      serverCleared = true;
      for (const messageId of new Set([...messages.map((message) => message.id), ...queued.map((item) => item.id)])) {
        cancelQueuedUpload(messageId);
      }
      await clearLocalConversationMessages(id);
      showToast('Discussion vidée.');
      wakeSync();
    } catch (error) {
      if (!serverCleared && previous) await saveConversation(previous);
      else wakeSync();
      showToast(serverCleared
        ? 'Discussion vidée sur le serveur, mais le cache local doit être actualisé.'
        : getApiErrorMessage(error, 'Impossible de vider cette discussion.'));
    }
  };

  useEffect(() => () => {
    if (toastTimeout.current) clearTimeout(toastTimeout.current);
  }, []);

  const patchConversation = (id: string, action: RowAction, deleteConfirmed = false) => {
    const current = conversationsRef.current.find((conversation) => conversation.id === id)
      ?? groupConversationsRef.current.find((conversation) => conversation.id === id);
    if (!current || !accessToken) return;
    if (action === 'menu') {
      const options: { text: string; onPress?: () => void; style?: 'destructive' | 'cancel' }[] = [
        ...(!current.isArchived || current.isPinned ? [{
          text: current.isPinned ? 'Désépingler' : 'Épingler',
          onPress: () => patchConversation(id, 'pin'),
        }] : []),
        { text: current.unreadCount ? 'Marquer comme lu' : 'Marquer comme non lu', onPress: () => patchConversation(id, current.unreadCount ? 'read' : 'unread') },
        { text: current.isMuted ? 'Réactiver le son' : 'Mettre en sourdine', onPress: () => patchConversation(id, current.isMuted ? 'unmute' : 'mute') },
        { text: current.isArchived ? 'Désarchiver' : 'Archiver', onPress: () => patchConversation(id, current.isArchived ? 'unarchive' : 'archive') },
        ...(current.type === 'direct' && current.peerUserId
          ? [{
              text: blockedUserIds.has(current.peerUserId) ? 'Débloquer ce contact' : 'Bloquer ce contact',
              ...(blockedUserIds.has(current.peerUserId) ? {} : { style: 'destructive' as const }),
              onPress: () => requestBlockChange(current, !blockedUserIds.has(current.peerUserId!)),
            }]
          : []),
        { text: 'Vider la discussion', style: 'destructive', onPress: () => Alert.alert(
          'Vider cette discussion ?',
          'Les messages seront supprimés de tes appareils. Les autres participants les conserveront.',
          [
            { text: 'Annuler', style: 'cancel' },
            { text: 'Vider', style: 'destructive', onPress: () => void clearConversation(id) },
          ],
        ) },
        { text: 'Supprimer', style: 'destructive', onPress: () => patchConversation(id, 'delete') },
        { text: 'Annuler', style: 'cancel' },
      ];
      Alert.alert(`Actions · ${current.title}`, undefined, options);
      return;
    }

    if (action === 'delete' && !deleteConfirmed) {
      setDeleteConfirmation({
        title: 'Supprimer cette discussion ?',
        description: current.type === 'group'
          ? 'L’historique sera effacé chez toi uniquement. Le groupe restera dans ta liste Groupes tant que tu en es membre.'
          : 'L’historique sera effacé chez toi uniquement. Tu pourras toujours écrire à cette personne.',
        confirmLabel: 'Supprimer',
        onConfirm: () => patchConversation(id, 'delete', true),
      });
      return;
    }

    if (action === 'mute' || action === 'unmute') {
      const applyMute = (duration: '8h' | '1w' | 'always' | 'off') => {
        const now = Math.floor(Date.now() / 1000);
        const mutedUntil = duration === 'off'
          ? null
          : duration === 'always'
            ? 0
            : now + (duration === '8h' ? 8 * 60 * 60 : 7 * 24 * 60 * 60);
        void queueConversationMutation(id, 'state', { muted_until: mutedUntil }).then(() => {
          wakeSync();
          void Haptics.selectionAsync().catch((error: unknown) => {
            console.warn('Retour haptique indisponible.', error);
          });
          const previousMutedUntil = current.isMuted ? current.mutedUntil ?? 0 : null;
          showToast(
            duration === 'off' ? 'Son réactivé.' : 'Discussion mise en sourdine.',
            () => {
              void queueConversationMutation(id, 'state', { muted_until: previousMutedUntil })
                .then(() => wakeSync())
                .catch((error: unknown) => showToast(getApiErrorMessage(error, 'Impossible d’annuler la sourdine.')));
            },
          );
        }).catch((error: unknown) => {
          showToast(getApiErrorMessage(error, 'Impossible de modifier la sourdine.'));
        });
      };
      if (current.isMuted || action === 'unmute') {
        applyMute('off');
      } else {
        setMuteOptions({
          title: `Mettre en sourdine · ${current.title}`,
          onChoose: applyMute,
        });
      }
      return;
    }

    if (action === 'read' || action === 'unread') {
      const previous = current;
      const updated = {
        ...current,
        unreadCount: action === 'read' ? 0 : Math.max(current.unreadCount, 1),
      };
      void saveConversation(updated).then(() => conversationApi.updateSettings(
        id,
        action,
        accessToken,
      )).then(() => showToast(action === 'read'
        ? 'Discussion marquée comme lue.'
        : 'Discussion marquée comme non lue.')).catch((error: unknown) => {
        void saveConversation(previous).catch((rollbackError: unknown) => {
          console.error('Impossible de rétablir le compteur de non-lus local.', rollbackError);
        });
        showToast(getApiErrorMessage(error, 'Impossible de modifier le statut de lecture.'));
      });
      return;
    }

    if (action === 'pin' && !current.isPinned) {
      if (current.isArchived) {
        showToast('Désarchive cette discussion avant de l’épingler.');
        return;
      }
      const pinnedCount = conversationsRef.current.filter((item) =>
        item.isPinned && !item.isArchived && !item.isDeleted,
      ).length;
      if (pinnedCount >= MAX_PINNED_CONVERSATIONS) {
        showToast(`Tu peux épingler ${MAX_PINNED_CONVERSATIONS} discussions maximum.`);
        return;
      }
    }

    const state = action === 'archive' || action === 'unarchive'
      ? action === 'archive'
        ? { archived: true, pinned: false }
        : { archived: false }
      : action === 'pin'
        ? { pinned: !current.isPinned }
        : action === 'unpin'
          ? { pinned: false }
          : null;
    if (action !== 'delete' && !state) return;
    void queueConversationMutation(id, action === 'delete' ? 'delete' : 'state', state ?? {})
      .then((mutation) => {
        if (action === 'delete' && activeConversationIdRef.current === id) {
          setActiveConversationId(undefined);
        }
        wakeSync();
        if (
          action === 'archive' || action === 'unarchive'
          || action === 'pin' || action === 'unpin' || action === 'delete'
        ) {
          void Haptics.selectionAsync().catch((error: unknown) => {
            console.warn('Retour haptique indisponible.', error);
          });
        }
        const inverseState = action === 'archive'
          ? { archived: false, pinned: current.isPinned }
          : action === 'pin' ? { pinned: false }
            : action === 'unpin' ? { pinned: true }
              : action === 'unarchive' ? { archived: true }
                : null;
        const undo = action === 'delete'
          ? () => {
              void undoConversationMutation(mutation).then((undone) => {
                showToast(undone
                  ? 'Suppression annulée.'
                  : 'La suppression a déjà été synchronisée et ne peut plus être annulée.');
              }).catch((error: unknown) => {
                showToast(getApiErrorMessage(error, 'Impossible d’annuler la suppression.'));
              });
            }
          : inverseState
          ? () => {
              void queueConversationMutation(id, 'state', inverseState).then(() => wakeSync()).catch((error: unknown) => {
                showToast(getApiErrorMessage(error, 'Impossible d’annuler cette action.'));
              });
            }
          : undefined;
        showToast(action === 'delete'
          ? 'Discussion supprimée.'
          : action === 'archive'
            ? 'Discussion archivée.'
            : action === 'pin' || action === 'unpin'
              ? (state?.pinned ? 'Discussion épinglée.' : 'Discussion désépinglée.')
              : 'Discussion réactivée.', undo);
      })
      .catch((error: unknown) => {
        showToast(getApiErrorMessage(error, 'Impossible de modifier cette discussion.'));
      });
  };

  const toggleSelection = (id: string) => {
    setSelectedIds((items) => items.includes(id) ? items.filter((item) => item !== id) : [...items, id]);
  };

  const performBulkAction = (action: RowAction) => {
    const ids = [...selectedIds];
    const previous = selectedConversations;
    if (!ids.length || previous.length !== ids.length) return;
    if (action === 'read') {
      setSelectedIds([]);
      for (const id of ids) patchConversation(id, 'read');
      return;
    }

    const enqueue = (kind: 'state' | 'delete', state: ConversationStatePatch, message: string) => {
      void queueBulkConversationMutation(ids, kind, state).then((mutations) => {
        setSelectedIds([]);
        wakeSync();
        void Haptics.selectionAsync().catch((error: unknown) => {
          console.warn('Retour haptique indisponible.', error);
        });
        const undo = kind === 'delete'
          ? () => {
              void Promise.all(mutations.map(undoConversationMutation)).then((results) => {
                showToast(results.every(Boolean)
                  ? 'Suppressions annulées.'
                  : 'Une ou plusieurs suppressions ont déjà été synchronisées.');
              }).catch((error: unknown) => {
                showToast(getApiErrorMessage(error, 'Impossible d’annuler les suppressions.'));
              });
            }
          : () => {
              void Promise.all(previous.map(async (conversation) => {
                const inverse: ConversationStatePatch = state.archived !== undefined
                  ? { archived: conversation.isArchived, pinned: conversation.isPinned }
                  : state.pinned !== undefined
                    ? { pinned: conversation.isPinned }
                    : { muted_until: conversation.mutedUntil };
                return queueConversationMutation(conversation.id, 'state', inverse);
              })).then(() => wakeSync()).catch((error: unknown) => {
                showToast(getApiErrorMessage(error, 'Impossible d’annuler les actions groupées.'));
              });
            };
        showToast(message, undo);
      }).catch((error: unknown) => {
        showToast(getApiErrorMessage(error, 'Impossible de modifier la sélection.'));
      });
    };

    if (action === 'delete') {
      const selectedGroups = previous.filter((conversation) => conversation.type === 'group').length;
      const selectedDirect = previous.length - selectedGroups;
      setDeleteConfirmation({
        title: 'Supprimer les discussions sélectionnées ?',
        description: selectedGroups === previous.length
          ? 'L’historique sera effacé chez toi uniquement. Les groupes resteront dans ta liste Groupes tant que tu en es membre.'
          : selectedDirect === previous.length
            ? 'L’historique sera effacé chez toi uniquement. Tu pourras toujours écrire à ces personnes.'
            : 'L’historique sera effacé chez toi uniquement. Les groupes resteront dans ta liste Groupes tant que tu en es membre.',
        confirmLabel: 'Supprimer',
        onConfirm: () => enqueue('delete', {}, 'Discussions supprimées.'),
      });
      return;
    }
    if (action === 'archive' || action === 'unarchive') {
      const archive = action === 'archive'
        ? true
        : action === 'unarchive' ? false : !selectedAllArchived;
      enqueue('state', archive ? { archived: true, pinned: false } : { archived: false },
        archive ? 'Discussions archivées.' : 'Discussions désarchivées.');
      return;
    }
    if (action === 'pin' || action === 'unpin') {
      const pin = action === 'pin'
        ? true
        : action === 'unpin' ? false : !selectedAllPinned;
      if (pin && !canPinSelection) {
        showToast(`Tu peux épingler ${MAX_PINNED_CONVERSATIONS} discussions maximum.`);
        return;
      }
      enqueue('state', { pinned: pin }, pin ? 'Discussions épinglées.' : 'Discussions désépinglées.');
      return;
    }
    if (action === 'mute' || action === 'unmute') {
      if (selectedAllMuted || action === 'unmute') {
        enqueue('state', { muted_until: null }, 'Son réactivé pour la sélection.');
        return;
      }
      const applyMute = (duration: '8h' | '1w' | 'always') => {
        const now = Math.floor(Date.now() / 1000);
        const mutedUntil = duration === 'always'
          ? 0
          : now + (duration === '8h' ? 8 * 60 * 60 : 7 * 24 * 60 * 60);
        enqueue('state', { muted_until: mutedUntil }, 'Discussions mises en sourdine.');
      };
      setMuteOptions({
        title: 'Mettre la sélection en sourdine',
        onChoose: applyMute,
      });
    }
  };

  const onScroll = useCallback((event: { nativeEvent: { contentOffset: { y: number } } }) => {
    fabProgress.value = withTiming(event.nativeEvent.contentOffset.y > 40 ? 1 : 0, { duration: 180 });
  }, [fabProgress]);
  const fabStyle = useAnimatedStyle(() => ({
    width: withTiming(fabProgress.value ? 58 : 190, { duration: 180 }),
  }));
  const fabLabelStyle = useAnimatedStyle(() => ({
    opacity: withTiming(fabProgress.value ? 0 : 1, { duration: 120 }),
  }));
  const openConversation = (conversation: Conversation) => {
    if (longPressedConversationId.current === conversation.id) {
      longPressedConversationId.current = undefined;
      return;
    }
    if (selectedIds.length) {
      toggleSelection(conversation.id);
      return;
    }
    if (isWide) setActiveConversationId(conversation.id);
    else router.push({ pathname: '/(app)/conversation/[id]', params: { id: conversation.id } });
    if (conversation.unreadCount) patchConversation(conversation.id, 'read');
  };

  const renderConversation = ({ item }: { item: Conversation }) => (
    <ConversationRow
      conversation={item}
      viewerId={currentUserId}
      online={Boolean(item.peerUserId && onlineUserIds.has(item.peerUserId))}
      selected={selectedIds.includes(item.id) || activeConversationId === item.id}
      selectionMode={selectedIds.length > 0}
      onPress={() => openConversation(item)}
      onLongPress={() => {
        longPressedConversationId.current = item.id;
        toggleSelection(item.id);
      }}
      onAction={(action) => patchConversation(item.id, action)}
    />
  );

  const selectedConversation = conversations.find((item) => item.id === activeConversationId)
    ?? groupConversations.find((item) => item.id === activeConversationId);
  const renderEmpty = () => {
    if (isLoading) return null;
    if (filter === 'Groupes' && groupLoadError && groupConversations.length === 0) {
      return (
        <View style={{ flex: 1, justifyContent: 'center', padding: spacing.lg }}>
          <EmptyState title="Groupes indisponibles" description={groupLoadError} icon="warning" />
          <Button label="Réessayer" onPress={() => void refreshGroups()} />
        </View>
      );
    }
    if (loadError && filter !== 'Groupes') {
      return (
        <View style={{ flex: 1, justifyContent: 'center', padding: spacing.lg }}>
          <EmptyState title="Discussions indisponibles" description={loadError} icon="warning" />
          <Button label="Réessayer" onPress={() => void refreshConversations()} />
        </View>
      );
    }
    if (visibleConversations.length === 0 && activeConversationList.length === 0 && filter !== 'Groupes') {
      return (
        <View style={{ flex: 1, overflow: 'hidden' }}>
          <AdinkraPattern opacity={0.08} />
          <EmptyState
            title="Ta boîte de réception est prête"
            description="Entame une conversation et retrouve ici les personnes qui comptent."
            icon="sparkles"
          />
          <View style={{ paddingHorizontal: spacing.xl, paddingBottom: spacing.xl }}>
            <Button label="Nouvelle discussion" onPress={() => router.push('/(app)/new-chat')} />
          </View>
        </View>
      );
    }
    if (filter === 'Groupes' && visibleConversations.length === 0 && groupConversations.length === 0) {
      return (
        <EmptyState
          title="Aucun groupe"
          description="Les groupes dont tu es membre apparaîtront ici."
          icon="users"
        />
      );
    }
    return (
      <EmptyState
        title="Aucun résultat"
        description="Essaie un autre nom ou change de filtre."
        icon="search"
      />
    );
  };

  return (
    <View style={{ flex: 1, flexDirection: 'row', backgroundColor: colors.background }}>
      <View
        style={{
          width: isWide ? 390 : '100%',
          maxWidth: isWide ? '44%' : undefined,
          borderRightWidth: isWide ? 1 : 0,
          borderRightColor: colors.border,
          backgroundColor: colors.surface,
        }}
      >
        <View
          style={{
            minHeight: 64,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingHorizontal: spacing.lg,
            backgroundColor: colors.surface,
          }}
        >
          {selectedIds.length ? (
            <>
              <AppIconButton name="back" label="Quitter la sélection" onPress={() => setSelectedIds([])} />
              <Text style={{ flex: 1, minWidth: 42, marginLeft: spacing.sm, color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
                {selectedIds.length} sélectionnée{selectedIds.length > 1 ? 's' : ''}
              </Text>
              {selectedAllPinned || canPinSelection || selectedConversations.some((item) => item.isPinned) ? (
                <AppIconButton
                  name="pin"
                  label={selectedAllPinned || !canPinSelection ? 'Désépingler la sélection' : 'Épingler la sélection'}
                  onPress={() => performBulkAction(selectedAllPinned || !canPinSelection ? 'unpin' : 'pin')}
                  containerStyle={{ width: 36, minWidth: 36 }}
                />
              ) : null}
              <AppIconButton
                name="mute"
                label={selectedAllMuted ? 'Réactiver le son de la sélection' : 'Mettre la sélection en sourdine'}
                onPress={() => performBulkAction(selectedAllMuted ? 'unmute' : 'mute')}
                containerStyle={{ width: 36, minWidth: 36 }}
              />
              <AppIconButton
                name="check"
                label="Marquer la sélection comme lue"
                onPress={() => performBulkAction('read')}
                containerStyle={{ width: 36, minWidth: 36 }}
              />
              <AppIconButton
                name="archive"
                label={selectedAllArchived ? 'Désarchiver la sélection' : 'Archiver la sélection'}
                onPress={() => performBulkAction(selectedAllArchived ? 'unarchive' : 'archive')}
                containerStyle={{ width: 36, minWidth: 36 }}
              />
              <AppIconButton
                name="delete"
                label="Supprimer la sélection"
                color={colors.danger}
                onPress={() => performBulkAction('delete')}
                containerStyle={{ width: 36, minWidth: 36 }}
              />
            </>
          ) : (
            <>
              <Text style={{ color: colors.primary, fontFamily: 'Inter_700Bold', fontSize: 27, letterSpacing: -0.6 }}>
                mboa
              </Text>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
                <AppIconButton
                  name={searchOpen ? 'close' : 'search'}
                  label={searchOpen ? 'Fermer la recherche' : 'Rechercher des discussions'}
                  onPress={() => {
                    if (searchOpen) void refreshConversations(true);
                    setSearchOpen((open) => !open);
                    setSearchText('');
                    Keyboard.dismiss();
                  }}
                  color={colors.text}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Plus d’options"
                  onPress={() => setQuickActionsVisible(true)}
                  hitSlop={8}
                  style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
                >
                  <AppIcon name="more" size={20} color={colors.text} />
                </Pressable>
              </View>
            </>
          )}
        </View>

        {searchOpen ? (
          <Animated.View entering={FadeInUp.duration(180)} exiting={FadeOutUp.duration(140)} style={{ paddingHorizontal: spacing.lg, paddingBottom: spacing.sm }}>
            <View style={{ height: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.md, borderRadius: radii.md, backgroundColor: colors.raised }}>
              <AppIcon name="search" size={20} color={colors.mutedText} />
              <TextInput
                autoFocus
                accessibilityLabel="Rechercher dans les discussions"
                placeholder="Rechercher"
                placeholderTextColor={colors.mutedText}
                value={searchText}
                onChangeText={setSearchText}
                style={{ flex: 1, color: colors.text, fontSize: typography.body }}
              />
              {searchText ? (
                <AppIconButton name="close" label="Effacer la recherche" onPress={() => setSearchText('')} color={colors.mutedText} />
              ) : null}
            </View>
          </Animated.View>
        ) : null}

        <SyncBanner />

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, gap: spacing.sm }}
          style={{ flexGrow: 0 }}
        >
          {filters.map((item) => {
            const active = filter === item;
            return (
              <Pressable
                key={item}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setFilter(item)}
                style={{
                  minHeight: 34,
                  justifyContent: 'center',
                  paddingHorizontal: spacing.md,
                  borderRadius: radii.pill,
                  backgroundColor: active ? colors.primary : colors.raised,
                }}
              >
                <Text style={{ color: active ? colors.onPrimary : colors.mutedText, fontFamily: 'Inter_500Medium', fontSize: typography.secondary }}>
                  {item}{item === 'Non lues' && unreadTotal > 0 ? ` · ${unreadTotal}` : ''}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        {isLoading ? (
          <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.md }}>
            {Array.from({ length: 6 }, (_, index) => (
              <View key={index} style={{ height: 72, flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
                <Skeleton width={52} height={52} circle />
                <View style={{ flex: 1 }}>
                  <Skeleton width="65%" height={15} />
                  <Skeleton width="88%" height={12} />
                </View>
              </View>
            ))}
          </View>
        ) : (
          <>
          {loadError && conversations.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Erreur : ${loadError}. Réessayer`}
              onPress={() => void refreshConversations(true)}
              style={{ paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, backgroundColor: colors.accentSoft }}
            >
              <Text style={{ color: colors.text, fontSize: typography.secondary }}>
                {loadError} · Réessayer
              </Text>
            </Pressable>
          ) : null}
          <FlashList<Conversation>
            data={visibleConversations}
            extraData={listExtraData}
            renderItem={renderConversation}
            keyExtractor={keyExtractor}
            ListHeaderComponent={
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Discussions archivées, ${archivedCount}, ${archivedUnreadCount} messages non lus`}
                onPress={() => router.push('/(app)/archived')}
                style={({ pressed }) => ({
                  minHeight: 68,
                  marginHorizontal: spacing.md,
                  marginTop: spacing.sm,
                  marginBottom: spacing.xs,
                  paddingHorizontal: spacing.md,
                  borderRadius: radii.md,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: spacing.md,
                  backgroundColor: pressed ? colors.raised : colors.surface,
                  borderWidth: 1,
                  borderColor: colors.border,
                })}
              >
                <View style={{
                  width: 42,
                  height: 42,
                  borderRadius: radii.pill,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: colors.primarySoft,
                }}>
                  <AppIcon name="archive" size={20} color={colors.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
                    Archivées
                  </Text>
                  <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
                    {archiveLoadError || `${archivedCount} discussion${archivedCount === 1 ? '' : 's'}`}
                  </Text>
                </View>
                {archivedUnreadCount > 0 ? (
                  <View
                    accessibilityLabel={`${archivedUnreadCount} messages non lus dans les discussions archivées`}
                    style={{ width: 10, height: 10, borderRadius: radii.pill, backgroundColor: colors.primary }}
                  />
                ) : null}
                <AppIcon name="chevronRight" size={18} color={colors.mutedText} />
              </Pressable>
            }
            onEndReached={() => void loadMore()}
            onEndReachedThreshold={0.35}
            onScroll={onScroll}
            scrollEventThrottle={16}
            refreshControl={
              <RefreshControl
                refreshing={isRefreshing}
                onRefresh={() => void refreshConversations(true)}
                tintColor={colors.primary}
              />
            }
            contentContainerStyle={{ paddingBottom: 108 }}
            ListEmptyComponent={renderEmpty}
            ListFooterComponent={isLoadingMore ? (
              <View style={{ padding: spacing.md }}>
                <Skeleton height={12} />
              </View>
            ) : null}
          />
          </>
        )}

        {!selectedIds.length && activeConversationList.length > 0 ? (
          <Animated.View
            style={[
              {
                position: 'absolute',
                right: spacing.lg,
                bottom: Math.max(spacing.lg, insets.bottom + spacing.sm),
                height: 56,
                borderRadius: radii.pill,
                overflow: 'hidden',
                backgroundColor: colors.primary,
                elevation: 5,
                shadowColor: '#000',
                shadowOpacity: 0.2,
                shadowRadius: 8,
                shadowOffset: { width: 0, height: 3 },
              },
              fabStyle,
            ]}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Nouvelle discussion"
              onPress={() => router.push('/(app)/new-chat')}
              style={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9, paddingHorizontal: 16 }}
            >
              <AppIcon name="compose" size={22} color={colors.onPrimary} />
              <Animated.Text style={[{ color: colors.onPrimary, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }, fabLabelStyle]}>
                Nouvelle discussion
              </Animated.Text>
            </Pressable>
          </Animated.View>
        ) : null}
      </View>

      {isWide ? (
        <View style={{ flex: 1, overflow: 'hidden', backgroundColor: colors.background }}>
          {selectedConversation ? (
            <ConversationPanel conversationId={selectedConversation.id} split />
          ) : (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
              <AdinkraPattern />
              <AppIcon name="sparkles" size={44} color={colors.primary} />
              <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
                Sélectionne une discussion
              </Text>
            </View>
          )}
        </View>
      ) : null}

      {toast ? (
        <Animated.View
          entering={FadeInUp.duration(180)}
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          style={{
            position: 'absolute',
            left: spacing.lg,
            right: spacing.lg,
            bottom: Math.max(insets.bottom + 56, 76),
            minHeight: 52,
            paddingHorizontal: spacing.lg,
            borderRadius: radii.md,
            backgroundColor: colors.text,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: spacing.md,
          }}
        >
          <Text style={{ flex: 1, color: colors.background, fontFamily: 'Inter_500Medium', fontSize: typography.secondary }}>
            {toast.message}
          </Text>
          {toast.undo ? (
            <Pressable accessibilityRole="button" accessibilityLabel="Annuler la dernière action" onPress={() => { toast.undo?.(); setToast(undefined); }}>
              <Text style={{ color: colors.primarySoft, fontFamily: 'Inter_700Bold', fontSize: typography.secondary }}>ANNULER</Text>
            </Pressable>
          ) : null}
        </Animated.View>
      ) : null}

      <BottomSheet
        visible={Boolean(deleteConfirmation)}
        title={deleteConfirmation?.title ?? ''}
        onClose={() => setDeleteConfirmation(undefined)}
      >
        <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
          {deleteConfirmation?.description}
        </Text>
        <Button
          label={deleteConfirmation?.confirmLabel ?? 'Supprimer'}
          variant="danger"
          onPress={() => {
            const confirm = deleteConfirmation?.onConfirm;
            setDeleteConfirmation(undefined);
            confirm?.();
          }}
        />
        <Button label="Annuler" variant="outline" onPress={() => setDeleteConfirmation(undefined)} />
      </BottomSheet>

      <BottomSheet
        visible={Boolean(muteOptions)}
        title={muteOptions?.title ?? ''}
        onClose={() => setMuteOptions(undefined)}
      >
        {([
          ['8 heures', '8h'],
          ['1 semaine', '1w'],
          ['Toujours', 'always'],
        ] as const).map(([label, duration]) => (
          <Button
            key={duration}
            label={label}
            variant="outline"
            onPress={() => {
              const choose = muteOptions?.onChoose;
              setMuteOptions(undefined);
              choose?.(duration);
            }}
          />
        ))}
        <Button label="Annuler" variant="text" onPress={() => setMuteOptions(undefined)} />
      </BottomSheet>

      <BottomSheet
        visible={quickActionsVisible}
        title="Nouvelle conversation"
        onClose={() => setQuickActionsVisible(false)}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Nouvelle discussion"
          onPress={() => {
            setQuickActionsVisible(false);
            router.push('/(app)/new-chat');
          }}
          style={{
            minHeight: 52,
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.md,
            paddingHorizontal: spacing.md,
            borderRadius: radii.md,
            backgroundColor: colors.primarySoft,
          }}
        >
          <AppIcon name="compose" size={20} color={colors.primary} />
          <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
            Nouvelle discussion
          </Text>
        </Pressable>
        <Animated.View style={groupActionStyle}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Créer un groupe"
            accessibilityState={{ disabled: isOnline !== true }}
            disabled={isOnline !== true}
            onPress={() => {
              setQuickActionsVisible(false);
              router.push('/(app)/new-group');
            }}
            style={{
              minHeight: 52,
              flexDirection: 'row',
              alignItems: 'center',
              gap: spacing.md,
              paddingHorizontal: spacing.md,
              borderRadius: radii.md,
              backgroundColor: colors.raised,
            }}
          >
            <AppIcon name="users" size={20} color={isOnline === true ? colors.primary : colors.mutedText} />
            <Text style={{
              color: isOnline === true ? colors.text : colors.mutedText,
              fontFamily: 'Inter_600SemiBold',
              fontSize: typography.secondary,
            }}>
              Créer un groupe
            </Text>
          </Pressable>
        </Animated.View>
        <Button label="Annuler" variant="text" onPress={() => setQuickActionsVisible(false)} />
      </BottomSheet>

    </View>
  );
}
